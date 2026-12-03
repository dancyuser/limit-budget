import type { ProviderCapabilities, TaskRun, UsageProvider, WindowSnapshot } from '@limit-budget/core';
import { readQuotaWindow } from './codexAppServer.js';
import { AuthRequiredError, ShapeError } from '../shared/errors.js';

export const CODEX_CAPABILITIES: ProviderCapabilities = {
  windows: ['5h', '7d'],
  surfaces: ['codex_local'],
  modelBreakdown: true,
  effort: true,
};

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Источник строк rollout. Фикстуры отдаёт StaticRolloutSource, настоящий каталог сессий читает CodexRolloutSource. */
export interface RolloutSource {
  /** Строки JSONL всех файлов: файлы от старых к новым, внутри файла в порядке записи. */
  readLines(): Promise<string[]>;
  /** Строки по файлам (старые файлы первыми): задачи и модель нельзя разбирать по склеенному потоку, иначе модель одного сеанса перейдёт в другой. */
  readFiles?(): Promise<string[][]>;
}

export class StaticRolloutSource implements RolloutSource {
  constructor(private lines: () => string[]) {}
  async readLines(): Promise<string[]> {
    return this.lines();
  }
}

export interface ParsedRateLimits {
  ts: number | null;
  plan: string | null;
  /** Идентификатор корзины лимитов из лога (на реальных логах встречается, например, `premium`); окон у части записей нет. */
  limitId: string | null;
  primary: { usedPct: number; windowMinutes: number | null; resetsAt: number | null } | null;
  secondary: { usedPct: number; windowMinutes: number | null; resetsAt: number | null } | null;
}

function readWindow(o: unknown, tsMs: number | null) {
  if (!isObj(o)) return null;
  const pct = o.used_percent ?? o.usedPercent;
  if (typeof pct !== 'number' || !Number.isFinite(pct) || pct < 0 || pct > 100) return null;
  const winMin = typeof o.window_minutes === 'number' ? o.window_minutes : typeof o.windowMinutes === 'number' ? o.windowMinutes : null;
  let resetsAt: number | null = null;
  if (typeof o.resets_at === 'number') resetsAt = o.resets_at < 1e12 ? o.resets_at * 1000 : o.resets_at;
  else if (typeof o.resets_in_seconds === 'number' && tsMs !== null) resetsAt = tsMs + o.resets_in_seconds * 1000;
  return { usedPct: pct, windowMinutes: winMin, resetsAt };
}

/** Одна строка rollout → лимиты, если в ней есть rate_limits. */
export function parseRateLimitsLine(line: string): ParsedRateLimits | null {
  let j: unknown;
  try {
    j = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isObj(j)) return null;
  const payload = isObj(j.payload) ? j.payload : j;
  const rl = payload.rate_limits ?? payload.rateLimits;
  if (!isObj(rl)) return null;
  const ts = typeof j.timestamp === 'string' ? Date.parse(j.timestamp) : null;
  const tsMs = ts !== null && Number.isFinite(ts) ? ts : null;
  return {
    ts: tsMs,
    plan: typeof rl.plan_type === 'string' ? rl.plan_type : null,
    limitId: typeof rl.limit_id === 'string' ? rl.limit_id : null,
    primary: readWindow(rl.primary, tsMs),
    secondary: readWindow(rl.secondary, tsMs),
  };
}

/** Основная корзина лимитов Codex: `codex`; в старых логах `limit_id` может не быть. Корзина `premium` и другие — отдельные, окон у них обычно нет. */
const isMainBucket = (r: ParsedRateLimits) => r.limitId === null || r.limitId === 'codex';

/**
 * Последние известные лимиты из набора строк. Берётся самая свежая по времени записи запись с окнами, причём запись
 * основной корзины важнее записи другой корзины: параллельные сеансы пишут в разные файлы, и последняя строка набора не всегда самая новая.
 */
export function latestRateLimits(lines: string[]): ParsedRateLimits | null {
  let best: ParsedRateLimits | null = null;
  for (const line of lines) {
    // Строк без rate_limits в логе подавляющее большинство; JSON разбираем только для нужных.
    if (!line.includes('rate_limits') && !line.includes('rateLimits')) continue;
    const r = parseRateLimitsLine(line);
    if (!r || !isMainBucket(r) || ![r.primary, r.secondary].some((w) => w?.windowMinutes === 300 || w?.windowMinutes === 10080)) continue;
    if (best === null || (r.ts ?? -Infinity) >= (best.ts ?? -Infinity)) best = r;
  }
  return best;
}

// Завершённые локальные запросы из Desktop и CLI, без текстов и путей.
export function parseTasks(lines: string[]): TaskRun[] {
  const out: TaskRun[] = [];
  type Context = { model?: string; effort?: string };
  const contexts = new Map<string, Context>();
  const starts = new Map<string, number>();
  let context: Context = {};
  let surface = 'codex_local';

  for (const line of lines) {
    if (!line.includes('task_started') && !line.includes('task_complete') &&
        !line.includes('turn_context') && !line.includes('session_meta')) continue;
    let j: unknown;
    try {
      j = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObj(j) || !isObj(j.payload)) continue;
    const payload = j.payload;
    if (j.type === 'session_meta') {
      if (payload.originator === 'Codex Desktop') surface = 'codex_desktop';
      else if (payload.source === 'cli' || payload.source === 'exec' ||
               payload.originator === 'codex_cli_rs' || payload.originator === 'codex_exec') surface = 'codex_cli';
      continue;
    }
    const id = typeof payload.turn_id === 'string' ? payload.turn_id : '';
    if (j.type === 'turn_context') {
      const effort = payload.effort ?? payload.reasoning_effort;
      context = {
        model: typeof payload.model === 'string' ? payload.model : undefined,
        effort: typeof effort === 'string' ? effort : undefined,
      };
      if (id) contexts.set(id, context);
    }
    const ts = typeof j.timestamp === 'string' ? Date.parse(j.timestamp) : NaN;
    if (!Number.isFinite(ts)) continue;
    if (payload.type === 'task_started') starts.set(id, ts);
    if (payload.type !== 'task_complete') continue;
    const opened = starts.get(id);
    // В хвосте журнала может быть только завершение. Новые события содержат время начала.
    const loggedStart = typeof payload.started_at === 'number' ? payload.started_at * 1000 : NaN;
    const start = opened ?? loggedStart;
    if (Number.isFinite(start) && start <= ts) {
      out.push({
        start: new Date(start),
        end: new Date(ts),
        surface,
        ...(id ? contexts.get(id) : context),
        ...(id ? { turnKey: createHash('sha256').update('limit-budget turn\0').update(id).digest('hex') } : {}),
        source: 'rollout',
      });
    }
    starts.delete(id);
    contexts.delete(id);
  }
  return out;
}

interface AccountSource {
  read(): Promise<WindowSnapshot[]>;
}

export class CodexProvider implements UsageProvider {
  // Ключ сохранён для совместимости с SQLite из 0.2.x.
  readonly id = 'chatgpt' as const;
  readonly source: string;
  readonly capabilities = CODEX_CAPABILITIES;

  constructor(
    private readonly rollouts: RolloutSource,
    private readonly opts: { source?: string; now?: () => number; account?: AccountSource } = {},
  ) {
    this.source = opts.source ?? 'codex-rollout';
  }

  async poll(): Promise<WindowSnapshot[]> {
    if (!this.opts.account) return this.readRollout();
    try {
      const snapshots = await this.opts.account.read();
      return snapshots.map((s) => ({ ...s, source: 'codex-account' }));
    } catch (error) {
      if (error instanceof AuthRequiredError) throw error;
      return this.readRollout().catch(() => { throw error; });
    }
  }

  private async readRollout(): Promise<WindowSnapshot[]> {
    const r = latestRateLimits(await this.rollouts.readLines());
    const now = (this.opts.now ?? Date.now)();
    if (!r || r.ts === null || r.ts > now) throw new ShapeError('В журналах Codex нет снимка лимитов с корректным временем');
    const observedAt = this.source === 'codex-fixture' ? now : r.ts;
    const out = new Map<WindowSnapshot['window'], WindowSnapshot>();
    for (const w of [r.primary, r.secondary]) {
      if (!w) continue;
      const snapshot = readQuotaWindow(w.usedPct, w.windowMinutes, w.resetsAt === null ? null : w.resetsAt / 1000);
      if (snapshot) out.set(snapshot.window, { ...snapshot, observedAt, source: this.source });
    }
    if (!out.size) throw new ShapeError('В журналах Codex нет поддерживаемых окон 5ч и 7д');
    return [...out.values()];
  }

  async tasks(since?: Date): Promise<TaskRun[]> {
    const files = this.rollouts.readFiles ? await this.rollouts.readFiles() : [await this.rollouts.readLines()];
    const from = since?.getTime() ?? -Infinity;
    return files.flatMap((lines) => parseTasks(lines)).filter((t) => (t.end?.getTime() ?? 0) >= from);
  }
}
import { createHash } from 'node:crypto';
