import { once } from 'node:events';
import { createServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { growthIntervals, type Snapshot } from '@limit-budget/core';
import { describe, expect, it } from 'vitest';
import { Store } from '../src/shared/db.js';
import { combineAccountSamples, LanHistory, LanSync, type LanConfig } from '../src/shared/lanSync.js';
import type { TokenResponse } from '../src/shared/tokenUsage.js';

const minute = 60_000;

function snapshot(ts: number, usedPct: number, resetsAt: number, source = 'codex-account'): Snapshot {
  return { ts, usedPct, resetsAt, window: '5h', bucket: 'all', provider: 'chatgpt', source };
}

async function freePort(): Promise<number> {
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const address = socket.address();
  if (!address || typeof address === 'string') throw new Error('test port unavailable');
  await new Promise<void>((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()));
  return address.port;
}

async function awaitExchange(sync: LanSync): Promise<void> {
  for (let i = 0; i < 80 && sync.status.lastSync === null; i++) await sleep(50);
  expect(sync.status.lastSync).not.toBeNull();
}

describe('совместная история квоты', () => {
  it('использует резервный замер в пропуске и игнорирует запоздалое окно после сброса', () => {
    const ts = Date.now() - 15 * minute;
    const reset = ts + 10 * minute;
    const next = reset + 300 * minute;
    const primary = [snapshot(ts, 10, reset), snapshot(ts + 9 * minute, 21, reset), snapshot(ts + 11 * minute, 3, next)];
    const secondary = [
      snapshot(ts + minute, 11, reset),
      snapshot(ts + 5 * minute, 18, reset),
      snapshot(ts + 14 * minute, 22, reset),
    ];
    expect(combineAccountSamples(primary, secondary).map((s) => s.usedPct)).toEqual([10, 18, 21, 3]);
  });

  it('обменивается двумя базами, учитывает задачи по устройствам и сохраняет историю при разрыве', async () => {
    const port = await freePort();
    const primary: LanConfig = {
      role: 'primary', label: 'PC-A', peerLabel: 'PC-B',
      address: '127.0.0.8', peerAddress: '127.0.0.2', peerHost: 'localhost', port, key: 'a'.repeat(64),
    };
    const secondary: LanConfig = { ...primary, role: 'secondary', label: 'PC-B', peerLabel: 'PC-A' };
    const a = new Store(':memory:');
    const b = new Store(':memory:');
    const histA = new LanHistory(a, primary);
    const histB = new LanHistory(b, secondary);
    const server = new LanSync(histA, () => {});
    let client = new LanSync(histB, () => {});
    const now = Date.now();
    const ts = now - 12 * minute;
    const reset = now + 120 * minute;
    const run = { provider: 'chatgpt' as const, source: 'rollout' as const, start: ts, end: ts + minute, model: 'test' };
    try {
      a.insertSnapshots([snapshot(ts, 10, reset), snapshot(ts + minute, 14, reset)]);
      b.insertSnapshots([snapshot(ts + minute + 3000, 14, reset), snapshot(ts + 5 * minute, 17, reset), snapshot(ts + 8 * minute, 100, reset, 'codex-rollout')]);
      a.startTask({ ...run, turnKey: 'b'.repeat(64) });
      b.startTask({ ...run, turnKey: 'b'.repeat(64) });
      b.startTask({ ...run, start: ts + 100, end: ts + minute + 100, turnKey: 'c'.repeat(64) });
      const cloud = { taskKey: 'e'.repeat(64), updatedAt: ts + 400, status: 'ready' };
      a.upsertCloudTasks([cloud]);
      b.upsertCloudTasks([{ ...cloud, updatedAt: ts, status: 'queued' },
        { taskKey: 'f'.repeat(64), updatedAt: ts + 100, status: 'running' }]);
      const response: TokenResponse = { key: '1'.repeat(64), threadKey: '2'.repeat(64),
        turnKey: '3'.repeat(64), rootKey: '3'.repeat(64), ts, model: 'gpt-test', effort: null,
        client: 'desktop', agent: 'main', source: 'record', input: 100, cached: 80, cacheWrite: 0, output: 20, reasoning: 10 };
      a.tokens.ingest([response], 'a', '1');
      b.tokens.ingest([response, { ...response, key: '4'.repeat(64), threadKey: '5'.repeat(64), agent: 'subagent' }], 'b', '1');

      server.start();
      await sleep(30);
      const bad = await fetch('http://127.0.0.1:' + port + '/limit-budget/sync/v1', { method: 'POST', body: '{}' });
      expect(bad.status).toBe(401);
      await bad.arrayBuffer();
      client.start();
      await awaitExchange(client);
      const ticks = histA.ticks(ts, now);
      expect(ticks.map((t) => t.u5h)).toEqual([10, 14, 17]);
      expect(histB.ticks(ts, now)).toEqual(ticks);
      expect(growthIntervals(ticks).reduce((sum, i) => sum + i.d5h, 0)).toBe(7);
      expect(histA.tasks(ts, now).map((t) => t.device)).toEqual(['PC-A', 'PC-B']);
      expect(histB.tasks(ts, now)).toEqual(histA.tasks(ts, now));
      expect(a.getTasks('chatgpt', ts, now)).toHaveLength(1);
      expect(b.getTasks('chatgpt', ts, now)).toHaveLength(2);
      expect(a.getCloudTasks(ts, now)).toEqual(b.getCloudTasks(ts, now));
      expect(a.getCloudTasks(ts, now)).toEqual([cloud, { taskKey: 'f'.repeat(64), updatedAt: ts + 100, status: 'running' }]);
      for (let i = 0; i < 80 && a.tokens.responses(ts, now, histA.tokenPeer()).length < 2; i++) await sleep(50);
      const tokens = a.tokens.responses(ts, now, histA.tokenPeer());
      expect(tokens).toEqual(b.tokens.responses(ts, now, histB.tokenPeer()));
      expect(tokens.map((row) => [row.agent, row.device])).toEqual([['main', 'PC-A'], ['subagent', 'PC-B']]);

      client.close();
      b.startTask({ ...run, start: ts + 200, end: ts + minute + 200, turnKey: 'd'.repeat(64) });
      const changedCloud = { ...cloud, updatedAt: ts + 500, status: 'failed' };
      b.upsertCloudTasks([changedCloud]);
      expect(histB.tasks(ts, now)).toHaveLength(3);
      client = new LanSync(histB, () => {});
      client.start();
      await awaitExchange(client);
      expect(histA.tasks(ts, now)).toEqual(histB.tasks(ts, now));
      expect(histA.tasks(ts, now)).toHaveLength(3);
      expect(histA.ticks(ts, now)).toEqual(ticks);
      expect(a.getCloudTasks(ts, now)).toEqual(b.getCloudTasks(ts, now));
      expect(a.getCloudTasks(ts, now)[0]).toEqual(changedCloud);
    } finally {
      client.close();
      server.close();
      a.close();
      b.close();
    }
  });
});
