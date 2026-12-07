import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { DAY, MINUTE } from '@limit-budget/core';
import { findCodex } from './codexAppServer.js';
import type { Store } from '../shared/db.js';
import { cloudStatusPattern, type CloudTask } from '../shared/tasks.js';

const run = promisify(execFile);
const PAGE_SIZE = 20;
const MAX_PAGES = 5;
const POLL_INTERVAL = 5 * MINUTE;
export const CLOUD_LAST_READ = 'codex-cloud:last-read';

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function timestamp(value: unknown): number {
  if (typeof value === 'number') return Math.trunc(value < 1e12 ? value * 1000 : value);
  return typeof value === 'string' ? Date.parse(value) : NaN;
}

export function parseCloudPage(raw: string, now: number): { tasks: CloudTask[]; cursor: string | null } {
  const page = record(JSON.parse(raw));
  if (!page || !Array.isArray(page.tasks) || page.tasks.length > PAGE_SIZE ||
      (page.cursor != null && (typeof page.cursor !== 'string' || page.cursor.length > 4096))) {
    throw new Error('Неизвестный формат списка Codex Cloud');
  }
  const tasks: CloudTask[] = [];
  for (const value of page.tasks) {
    const row = record(value);
    const updatedAt = timestamp(row?.updated_at);
    if (!row || typeof row.id !== 'string' || !row.id || row.id.length > 256 ||
        !Number.isSafeInteger(updatedAt) || updatedAt <= 0 || updatedAt > now + 5 * MINUTE) {
      throw new Error('Неизвестный формат задачи Codex Cloud');
    }
    const status = typeof row.status === 'string' ? row.status.toLowerCase() : '';
    tasks.push({
      taskKey: createHash('sha256').update('codex-cloud\0').update(row.id).digest('hex'),
      updatedAt,
      status: cloudStatusPattern.test(status) ? status : 'unknown',
    });
  }
  return { tasks, cursor: typeof page.cursor === 'string' && page.cursor ? page.cursor : null };
}

export async function readCloudTasks(now: number, signal: AbortSignal): Promise<CloudTask[]> {
  const executable = findCodex();
  if (!executable) throw new Error('Codex CLI не найден');
  const tasks: CloudTask[] = [];
  const cursors = new Set<string>();
  let cursor: string | null = null;
  for (let i = 0; i < MAX_PAGES; i++) {
    const args = ['cloud', 'list', '--limit', String(PAGE_SIZE), '--json'];
    if (cursor) args.push('--cursor', cursor);
    const { stdout } = await run(executable, args, { windowsHide: true, maxBuffer: 2 * 1024 * 1024, timeout: 10_000, signal });
    const page = parseCloudPage(stdout, now);
    tasks.push(...page.tasks.filter((task) => task.updatedAt >= now - 62 * DAY));
    cursor = page.cursor;
    if (!cursor || !page.tasks.length || cursors.has(cursor)) break;
    cursors.add(cursor);
  }
  return tasks;
}

export class CloudTaskPoller {
  private readonly abort = new AbortController();
  private timer?: ReturnType<typeof setTimeout>;
  failed = false;

  constructor(private readonly store: Store, private readonly changed: () => void) {}

  start(): void {
    void this.poll();
  }

  close(): void {
    this.abort.abort();
    clearTimeout(this.timer);
  }

  private async poll(): Promise<void> {
    try {
      const tasks = await readCloudTasks(Date.now(), this.abort.signal);
      if (this.abort.signal.aborted) return;
      this.store.upsertCloudTasks(tasks);
      this.store.setMeta(CLOUD_LAST_READ, String(Date.now()));
      this.failed = false;
    } catch {
      this.failed = true;
    }
    if (this.abort.signal.aborted) return;
    this.timer = setTimeout(() => void this.poll(), POLL_INTERVAL);
    this.changed();
  }
}
