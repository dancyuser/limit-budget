import type { Tick, UsageStats } from '@limit-budget/core';
import type { ListedTask } from './tasks.js';
import type { LocatedTokenResponse } from './tokenUsage.js';

function cell(v: unknown): string {
  if (v === null || v === undefined) return '';
  const s = typeof v === 'number' ? String(Math.round(v * 1000) / 1000) : String(v);
  return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(header: string[], rows: unknown[][]): string {
  return [header.join(','), ...rows.map((r) => r.map(cell).join(','))].join('\r\n') + '\r\n';
}

const iso = (ms: number | null) => (ms === null ? '' : new Date(ms).toISOString());

export function snapshotsCsv(ticks: Tick[]): string {
  return toCsv(
    ['ts_utc', 'used_5h', 'resets_5h_utc', 'used_7d', 'resets_7d_utc', 'source'],
    ticks.map((t) => [iso(t.ts), t.u5h, iso(t.r5h), t.u7d, iso(t.r7d), t.source ?? null]),
  );
}

export function daysCsv(s: UsageStats): string {
  return toCsv(
    ['date', 'gain_5h', 'gain_7d', 'work_hours', 'growth_minutes', 'vacation', 'deviation_end'],
    s.days.map((d) => [d.date, d.gain5h, d.gain7d, d.workHours, d.growthMinutes, d.vacation ? 1 : 0, d.deviationEnd]),
  );
}

export function modelsCsv(s: UsageStats): string {
  return toCsv(
    ['model', 'effort', 'surface', 'task_minutes', 'task_count', 'device'],
    modelActivity(s).map((m) => [m.model, m.effort, m.surface, m.taskMinutes, m.taskCount, m.device]),
  );
}

export function modelActivity(s: UsageStats) {
  return s.models.map(({ model, effort, surface, taskMinutes, taskCount, device }) => ({ model, effort, surface, taskMinutes, taskCount, device }));
}

export function tasksCsv(tasks: ListedTask[]): string {
  return toCsv(
    ['start_utc', 'end_utc', 'surface', 'model', 'effort', 'source', 'device', 'updated_utc', 'status', 'cloud_task_key'],
    tasks.map((t) => t.source === 'cloud'
      ? [null, null, t.surface, null, null, t.source, null, iso(t.updatedAt), t.status, t.taskKey]
      : [iso(t.start), iso(t.end), t.surface, t.model, t.effort, t.source, t.device, null, null, null]),
  );
}

export function tokensCsv(rows: LocatedTokenResponse[]): string {
  return toCsv(
    ['time_utc', 'response_key', 'task_key', 'turn_key', 'thread_key', 'device', 'client', 'agent', 'model', 'effort',
      'source', 'input', 'cached_input', 'uncached_input', 'cache_write_input', 'output', 'reasoning_output', 'total'],
    rows.map((r) => [iso(r.ts), r.key, r.rootKey, r.turnKey, r.threadKey, r.device, r.client, r.agent, r.model, r.effort,
      r.source, r.input, r.cached, r.cached === null ? null : r.input - r.cached, r.cacheWrite, r.output, r.reasoning, r.input + r.output]),
  );
}

export function blocksCsv(s: UsageStats): string {
  return toCsv(
    ['date', 'block', 'start', 'end', 'available_start', 'available_end', 'deviation_start', 'deviation_end', 'gain_5h', 'gain_7d'],
    s.blocks.map((b) => [
      b.date,
      b.index === 0 ? 'morning' : 'evening',
      iso(b.start),
      iso(b.end),
      b.availableStart,
      b.availableEnd,
      b.deviationStart,
      b.deviationEnd,
      b.gain5h,
      b.gain7d,
    ]),
  );
}
