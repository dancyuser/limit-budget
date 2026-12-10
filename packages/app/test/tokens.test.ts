import { appendFile, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CodexTokenCollector } from '../src/providers/codexTokenCollector.js';
import { CodexTokenParser } from '../src/providers/codexTokens.js';
import { Store } from '../src/shared/db.js';
import { tokensCsv } from '../src/shared/export.js';
import { summarizeTokens } from '../src/shared/tokenUsage.js';

const start = Date.now() - 10_000;
const line = (type: string, payload: unknown, ms = 0) => JSON.stringify({ type, timestamp: new Date(start + ms).toISOString(), payload });
const main = line('session_meta', { id: 'main-thread', originator: 'Codex Desktop' });
const counts = { input_tokens: 100, cached_input_tokens: 70, cache_write_input_tokens: 10, output_tokens: 30, reasoning_output_tokens: 20 };

const response = (responseId: string, thread: string, turn: string, offset: number) =>
  line('token_usage_record', { response_id: responseId, thread_id: thread, turn_id: turn, root_turn_id: 'root-turn',
    model: 'gpt-6-luna', usage: counts, thread_token_usage: { ...counts, input_tokens: 4_000 }, private_text: 'not telemetry' }, offset);

function archive(data: string): Buffer {
  // A Zstandard single-segment frame with one final raw block.
  const body = Buffer.from(data);
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0xfd2fb528, 0);
  header[4] = 0xa0;
  header.writeUInt32LE(body.length, 5);
  header.writeUIntLE(body.length * 8 + 1, 9, 3);
  return Buffer.concat([header, body]);
}

describe('учёт токенов по ответам', () => {
  it('связывает основной ход с субагентом и сохраняет разбиение без повторного подсчёта', () => {
    const parser = new CodexTokenParser();
    [main, line('turn_context', { turn_id: 'root-turn', effort: 'high' }),
      response('resp_first', 'main-thread', 'root-turn', 100),
      line('event_msg', { type: 'token_count', info: { total_token_usage: counts, last_token_usage: counts } }, 120),
      response('resp_second', 'child-thread', 'child-turn', 200)].forEach((event) => parser.push(event));
    expect(parser.responses).toHaveLength(2);
    expect(parser.responses[0]).toMatchObject({ client: 'desktop', agent: 'main', input: 100, cached: 70, reasoning: 20, effort: 'high' });
    expect(parser.responses[1]).toMatchObject({ agent: 'subagent', rootKey: parser.responses[0].rootKey });
    expect(parser.responses[1].turnKey).not.toBe(parser.responses[0].turnKey);
    const db = new Store(':memory:');
    try {
      db.tokens.ingest(parser.responses, 'first', 'v1');
      db.tokens.ingest(parser.responses, 'copy', 'v1');
      const rows = db.tokens.responses(start, start + 1000);
      expect(summarizeTokens(rows)).toMatchObject({
        totals: { responses: 2, input: 200, cached: 140, cacheWrite: 20, output: 60, reasoning: 40 },
        tasks: [{ agents: 1, totals: { responses: 2 } }],
      });
      expect(tokensCsv(rows)).toContain(',100,70,30,10,30,20,130');
      expect(JSON.stringify(rows)).not.toContain('not telemetry');
    } finally {
      db.close();
    }
  });

  it('игнорирует повтор старого снимка и оставляет недоступные поля пустыми', () => {
    const parser = new CodexTokenParser();
    const snapshot = (input: number, output: number, ms: number) => line('event_msg', { type: 'token_count', info: {
      total_token_usage: { input_tokens: input, output_tokens: output },
      last_token_usage: { input_tokens: 10, output_tokens: 5 },
    } }, ms);
    [main, snapshot(10, 5, 100), snapshot(10, 5, 200), snapshot(40, 12, 300)].forEach((event) => parser.push(event));
    expect(parser.responses.map(({ input, output, cached, source }) => [input, output, cached, source]))
      .toEqual([[10, 5, null, 'legacy'], [30, 7, null, 'legacy']]);
  });

  it('дочитывает изменённый файл и устраняет перекрытие обычной и архивной копии', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'limit-budget-tokens-'));
    const db = new Store(':memory:');
    const active = join(dir, 'sessions');
    const archives = join(dir, 'archived_sessions');
    const file = join(active, 'rollout-example.jsonl');
    const data = [main, response('resp_first', 'main-thread', 'root-turn', 100)].join('\n') + '\n';
    const collector = new CodexTokenCollector(db.tokens, () => {}, active);
    try {
      await mkdir(active);
      await mkdir(archives);
      await writeFile(file, data);
      await writeFile(join(archives, 'rollout-example.jsonl.zst'), archive(data));
      expect(await collector.scan()).toEqual({ imported: 1, failed: 0 });
      expect(await collector.scan()).toEqual({ imported: 0, failed: 0 });
      await writeFile(file, data + response('resp_second', 'main-thread', 'root-turn', 200) + '\n');
      expect(await collector.scan()).toEqual({ imported: 1, failed: 0 });
      expect(db.tokens.responses(start, start + 1000)).toHaveLength(2);
    } finally {
      collector.close();
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('возобновляет запись с сохранённой границы после перезапуска и перечитывает заменённый файл', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'limit-budget-token-resume-'));
    const db = new Store(':memory:');
    const file = join(dir, 'rollout-example.jsonl');
    const initial = new CodexTokenCollector(db.tokens, () => {}, dir);
    const second = new CodexTokenCollector(db.tokens, () => {}, dir);
    try {
      const old = response('resp_first', 'main-thread', 'root-turn', 50);
      const next = response('resp_next', 'main-thread', 'root-turn', 70);
      await writeFile(file, main + '\n' + old + '\n');
      expect((await initial.scan()).imported).toBe(1);
      initial.close();
      const cut = next.length - 30;
      await appendFile(file, next.slice(0, cut));
      expect((await second.scan()).imported).toBe(0);
      await appendFile(file, next.slice(cut) + '\n');
      expect((await second.scan()).imported).toBe(1);
      const newMeta = line('session_meta', { id: 'other-thread', source: 'cli' });
      await writeFile(file, newMeta + '\n' + response('resp_replaced', 'other-thread', 'root-turn', 90) + '\n');
      expect((await second.scan()).imported).toBe(1);
      expect(db.tokens.responses(start, start + 500).map((row) => row.client)).toEqual(['desktop', 'desktop', 'cli']);
    } finally {
      initial.close();
      second.close();
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('переиспользует сводку при пустом сдвиге периода и обновляет на границе или при импорте', () => {
    const db = new Store(':memory:');
    try {
      const parser = new CodexTokenParser();
      [main, response('resp_a', 'main-thread', 'root-turn', 10), response('resp_b', 'main-thread', 'root-turn', 30)]
        .forEach((event) => parser.push(event));
      db.tokens.ingest(parser.responses, 'file', 'v1');
      const first = db.tokens.overview(start, start + 25);
      expect(first.totals.responses).toBe(1);
      expect(db.tokens.overview(start + 1, start + 26)).toBe(first);
      expect(db.tokens.overview(start + 1, start + 30).totals.responses).toBe(2);
      expect(db.tokens.overview(start + 11, start + 31).totals.responses).toBe(1);
      db.tokens.ingest([{ ...parser.responses[0], key: 'f'.repeat(64), ts: start + 31 }], 'file', 'v2');
      expect(db.tokens.overview(start + 11, start + 31).totals.responses).toBe(2);
    } finally {
      db.close();
    }
  });
});
