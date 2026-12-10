import { createHash } from 'node:crypto';
import { isTokenResponse, tokenLabelPattern, type TokenCounts, type TokenResponse } from '../shared/tokenUsage.js';

type Json = Record<string, unknown>;
const object = (value: unknown): Json | undefined => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined;
const id = (value: unknown) => typeof value === 'string' && value.length <= 256 && value ? value : null;
const slug = (value: unknown) => typeof value === 'string' && tokenLabelPattern.test(value) ? value : null;
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
const hash = (domain: string, value: string) => createHash('sha256').update(domain).update('\0').update(value).digest('hex');
const turnKey = (value: string | null) => value ? hash('limit-budget turn', value) : null;
const labels = ['input', 'cached', 'cacheWrite', 'output', 'reasoning'] as const;

function counts(value: unknown): TokenCounts | null {
  const v = object(value);
  if (!v) return null;
  const input = count(v.input_tokens);
  const output = count(v.output_tokens);
  if (input === null || output === null) return null;
  return { input, output, cached: count(v.cached_input_tokens), cacheWrite: count(v.cache_write_input_tokens),
    reasoning: count(v.reasoning_output_tokens) };
}

function difference(total: TokenCounts, previous: TokenCounts): TokenCounts | null {
  const values = labels.map((key) => {
    const a = total[key], b = previous[key];
    return a === null || b === null ? null : a - b;
  });
  const [input, cached, cacheWrite, output, reasoning] = values;
  if (input === null || output === null || values.some((n) => n !== null && n < 0)) return null;
  if (input === 0 && output === 0) return null;
  return { input, cached, cacheWrite, output, reasoning };
}

export interface TokenParserCheckpoint {
  thread: string | null;
  turn: string | null;
  root: string | null;
  client: TokenResponse['client'];
  agent: TokenResponse['agent'];
  model: string | null;
  effort: string | null;
  precise: boolean;
  inherited: boolean;
  previous: TokenCounts | null;
}

/** The parser reads only numerical usage rows and allow-listed session/turn metadata. */
export class CodexTokenParser {
  readonly responses: TokenResponse[] = [];
  private thread: string | null = null;
  private turn: string | null = null;
  private root: string | null = null;
  private client: TokenResponse['client'] = 'unknown';
  private agent: TokenResponse['agent'] = 'main';
  private model: string | null = null;
  private effort: string | null = null;
  private precise = false;
  private inherited = false;
  private previous: TokenCounts | null = null;

  constructor(checkpoint?: TokenParserCheckpoint) {
    if (!checkpoint) return;
    this.thread = checkpoint.thread;
    this.turn = checkpoint.turn;
    this.root = checkpoint.root;
    this.client = checkpoint.client;
    this.agent = checkpoint.agent;
    this.model = checkpoint.model;
    this.effort = checkpoint.effort;
    this.precise = checkpoint.precise;
    this.inherited = checkpoint.inherited;
    this.previous = checkpoint.previous;
  }

  checkpoint(): TokenParserCheckpoint {
    return { thread: this.thread, turn: this.turn, root: this.root, client: this.client, agent: this.agent,
      model: this.model, effort: this.effort, precise: this.precise, inherited: this.inherited, previous: this.previous };
  }

  push(line: string): void {
    const type = /^\{"timestamp":"[^"]{1,80}","type":"([a-z_]{1,32})"/.exec(line)?.[1];
    if (type && type !== 'event_msg') {
      if (type !== 'token_usage_record' && type !== 'session_meta' && type !== 'turn_context') return;
    } else if (!/token_usage_record|token_count|session_meta|turn_context|task_started|thread_settings_applied/.test(line)) return;
    let entry: Json | undefined;
    try { entry = object(JSON.parse(line)); } catch { return; }
    const p = object(entry?.payload);
    if (!entry || !p) return;
    if (entry.type === 'session_meta') {
      this.thread = id(p.thread_id) ?? id(p.id) ?? this.thread;
      this.model = slug(p.model) ?? this.model;
      this.effort = slug(p.reasoning_effort) ?? this.effort;
      this.inherited ||= Boolean(p.forked_from_id ?? p.history_base);
      this.agent = object(p.source)?.subagent !== undefined ? 'subagent' : 'main';
      if (p.originator === 'Codex Desktop') this.client = 'desktop';
      else if (p.source === 'cli' || p.source === 'exec' || p.originator === 'codex_cli_rs' || p.originator === 'codex_exec') this.client = 'cli';
      return;
    }
    if (entry.type === 'turn_context' || (entry.type === 'event_msg' && p.type === 'task_started')) {
      const next = id(p.turn_id);
      if (next && next !== this.turn) this.root = null;
      this.turn = next ?? this.turn;
      this.root = id(p.root_turn_id) ?? this.root;
      this.model = slug(p.model) ?? this.model;
      this.effort = slug(p.effort ?? p.reasoning_effort) ?? this.effort;
      return;
    }
    if (entry.type === 'event_msg' && p.type === 'thread_settings_applied') {
      const settings = object(p.thread_settings);
      this.model = slug(settings?.model) ?? this.model;
      this.effort = slug(settings?.reasoning_effort ?? settings?.effort) ?? this.effort;
      return;
    }
    const ts = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : NaN;
    if (!Number.isFinite(ts)) return;
    if (entry.type === 'token_usage_record' || (entry.type === 'event_msg' && p.type === 'token_usage_record')) {
      const u = counts(p.usage);
      const response = id(p.response_id);
      const thread = id(p.thread_id) ?? this.thread;
      const turn = id(p.turn_id) ?? this.turn;
      const root = id(p.root_turn_id) ?? turn;
      if (!u || !response || !thread) return;
      this.precise = true;
      // Normal server response IDs are global. Short local placeholders need a scoped identity.
      const identity = response.startsWith('resp_') ? response : JSON.stringify([thread, turn, response, ts]);
      this.add(hash('codex response', identity), thread, turn, root, ts, slug(p.model) ?? this.model, 'record', u);
      return;
    }
    if (entry.type !== 'event_msg' || p.type !== 'token_count' || this.precise || this.inherited || !this.thread) return;
    const info = object(p.info);
    const total = counts(info?.total_token_usage);
    if (!total) return;
    const previous = this.previous;
    this.previous = total;
    const u = previous ? difference(total, previous) : counts(info?.last_token_usage);
    if (!u || (u.input === 0 && u.output === 0)) return;
    const key = hash('codex legacy response', JSON.stringify([this.thread, this.turn, ts, total]));
    this.add(key, this.thread, this.turn, this.root ?? this.turn, ts, this.model, 'legacy', u);
  }

  private add(key: string, thread: string, turn: string | null, root: string | null, ts: number, model: string | null,
    source: TokenResponse['source'], usage: TokenCounts): void {
    const threadKey = hash('codex thread', thread);
    const row: TokenResponse = { key, threadKey, rootKey: turnKey(root) ?? threadKey, turnKey: turnKey(turn), ts, model,
      effort: this.effort, client: this.client, agent: this.agent === 'subagent' || (root && turn && root !== turn) ? 'subagent' : 'main',
      source, ...usage };
    if (isTokenResponse(row, 1, 8.64e15)) this.responses.push(row);
  }
}
