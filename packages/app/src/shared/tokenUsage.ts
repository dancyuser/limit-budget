export interface TokenCounts {
  input: number;
  cached: number | null;
  cacheWrite: number | null;
  output: number;
  reasoning: number | null;
}

export interface TokenResponse extends TokenCounts {
  key: string;
  threadKey: string;
  rootKey: string;
  turnKey: string | null;
  ts: number;
  model: string | null;
  effort: string | null;
  client: 'desktop' | 'cli' | 'unknown';
  agent: 'main' | 'subagent';
  source: 'record' | 'legacy';
}

export interface LocatedTokenResponse extends TokenResponse {
  device: string | null;
}

export interface TokenTotals extends TokenCounts {
  responses: number;
  legacy: number;
  cacheMeasuredInput: number;
  reasoningMeasuredOutput: number;
  cacheWriteMeasuredInput: number;
}

export interface TokenTaskSummary {
  key: string;
  first: number;
  last: number;
  agents: number;
  devices: string[];
  models: string[];
  totals: TokenTotals;
}

export interface TokenOverview {
  totals: TokenTotals;
  tasks: TokenTaskSummary[];
}

export const tokenKeyPattern = /^[a-f0-9]{64}$/;
export const tokenLabelPattern = /^[a-z0-9][a-z0-9._:/-]{0,79}$/i;

export function tokenTotals() : TokenTotals {
  return { input: 0, cached: null, cacheWrite: null, output: 0, reasoning: null, responses: 0, legacy: 0,
    cacheMeasuredInput: 0, reasoningMeasuredOutput: 0, cacheWriteMeasuredInput: 0 };
}

export function addTokenResponse(total: TokenTotals, row: TokenResponse): void {
  total.responses++;
  if (row.source === 'legacy') total.legacy++;
  total.input += row.input;
  total.output += row.output;
  if (row.cached !== null) {
    total.cached = (total.cached ?? 0) + row.cached;
    total.cacheMeasuredInput += row.input;
  }
  if (row.cacheWrite !== null) {
    total.cacheWrite = (total.cacheWrite ?? 0) + row.cacheWrite;
    total.cacheWriteMeasuredInput += row.input;
  }
  if (row.reasoning !== null) {
    total.reasoning = (total.reasoning ?? 0) + row.reasoning;
    total.reasoningMeasuredOutput += row.output;
  }
}

export function summarizeTokens(rows: Iterable<LocatedTokenResponse>): TokenOverview {
  const totals = tokenTotals();
  const groups = new Map<string, {
    first: number;
    last: number;
    agents: Set<string>;
    devices: Set<string>;
    models: Set<string>;
    totals: TokenTotals;
  }>();
  for (const row of rows) {
    addTokenResponse(totals, row);
    let task = groups.get(row.rootKey);
    if (!task) {
      task = { first: row.ts, last: row.ts, agents: new Set(), devices: new Set(), models: new Set(), totals: tokenTotals() };
      groups.set(row.rootKey, task);
    }
    task.first = Math.min(task.first, row.ts);
    task.last = Math.max(task.last, row.ts);
    if (row.agent === 'subagent') task.agents.add(row.threadKey);
    if (row.device) task.devices.add(row.device);
    if (row.model) task.models.add(row.model);
    addTokenResponse(task.totals, row);
  }
  const tasks = Array.from(groups, ([key, group]): TokenTaskSummary => ({
    key, first: group.first, last: group.last, totals: group.totals, agents: group.agents.size,
    devices: [...group.devices].sort(), models: [...group.models].sort(),
  })).sort((a, b) => b.last - a.last || a.key.localeCompare(b.key));
  return { totals, tasks };
}

export function isTokenResponse(value: unknown, earliest: number, latest: number): value is TokenResponse {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  const key = (x: unknown) => typeof x === 'string' && tokenKeyPattern.test(x);
  const label = (x: unknown) => x === null || (typeof x === 'string' && tokenLabelPattern.test(x));
  const count = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0 && x <= 1_000_000_000;
  return key(row.key) && key(row.threadKey) && key(row.rootKey) && (row.turnKey === null || key(row.turnKey)) &&
    typeof row.ts === 'number' && Number.isSafeInteger(row.ts) && row.ts >= earliest && row.ts <= latest &&
    label(row.model) && label(row.effort) && ['desktop', 'cli', 'unknown'].includes(row.client as string) &&
    ['main', 'subagent'].includes(row.agent as string) && ['record', 'legacy'].includes(row.source as string) &&
    count(row.input) && count(row.output) &&
    (row.cached === null || (count(row.cached) && row.cached <= row.input)) &&
    (row.cacheWrite === null || (count(row.cacheWrite) && row.cacheWrite <= row.input)) &&
    (row.reasoning === null || (count(row.reasoning) && row.reasoning <= row.output));
}
