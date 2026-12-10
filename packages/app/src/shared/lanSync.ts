import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { lookup } from 'node:dns/promises';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { isIPv4 } from 'node:net';
import { join } from 'node:path';
import { DAY, MINUTE, groupTicks, type Snapshot, type TaskRecord, type Tick } from '@limit-budget/core';
import type { Store } from './db.js';
import { cloudStatusPattern, type CloudTask } from './tasks.js';
import { isTokenResponse } from './tokenUsage.js';
import type { TokenPeer, WireTokenResponse } from './tokenStore.js';

const ENDPOINT = '/limit-budget/sync/v1';
const HISTORY = 62 * DAY;
const PAGE = 384;
const TOKEN_PAGE = 192;
const MAX_BODY = 768 * 1024;
const MATCHING_SAMPLE = 2 * MINUTE;
const EMPTY_CURSOR = { snapshot: 0, task: 0 };
const PROVIDER = 'chatgpt' as const;

export interface LanConfig {
  role: 'primary' | 'secondary';
  label: string;
  peerLabel: string;
  address: string;
  peerAddress: string;
  peerHost?: string;
  port: number;
  key: string;
}

export interface LanStatus {
  label: string;
  peerLabel: string;
  lastSync: number | null;
  error: string | null;
}

type Cursor = typeof EMPTY_CURSOR & { tokens?: number };
interface Sample { ts: number; window: Snapshot['window']; usedPct: number; resetsAt: number | null }
interface Task {
  id: number;
  start: number;
  end: number;
  surface: string | null;
  model: string | null;
  effort: string | null;
  turnKey: string | null;
}
interface Page { snapshots: Sample[]; tasks: Task[]; cloud?: CloudTask[]; tokens?: WireTokenResponse[] }
type Json = Record<string, unknown>;
const isObject = (x: unknown): x is Json => typeof x === 'object' && x !== null && !Array.isArray(x);
const number = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const integer = (x: unknown): x is number => number(x) && Number.isSafeInteger(x) && x >= 0;
const textOrNull = (x: unknown): x is string | null => x === null || (typeof x === 'string' && x.length <= 120);
const label = (x: unknown): x is string => typeof x === 'string' && x.trim().length > 0 && x.length <= 50;
const lanAddress = (x: unknown): x is string => typeof x === 'string' && isIPv4(x) &&
  /^(?:127[.]|10[.]|192[.]168[.]|172[.](?:1[6-9]|2[0-9]|3[01])[.])/.test(x);
const lanHost = (x: unknown): x is string => typeof x === 'string' && x.length <= 253 &&
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(x);

async function peerIPv4(config: LanConfig): Promise<string> {
  if (!config.peerHost) return config.peerAddress;
  const resolved = await lookup(config.peerHost, { family: 4, all: true });
  const addresses = resolved.map((value) => value.address).filter(lanAddress);
  const prefix = config.peerAddress.slice(0, config.peerAddress.lastIndexOf('.') + 1);
  const address = addresses.find((value) => value.startsWith(prefix)) ?? addresses[0];
  if (!address || (address.startsWith('127.') && !config.peerAddress.startsWith('127.'))) {
    throw new Error('Имя второго ПК не разрешается в локальный IPv4');
  }
  return address;
}

function routeIPv4(peer: string, port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = createSocket('udp4');
    socket.once('error', (error) => {
      socket.close();
      reject(error);
    });
    // UDP connect reports the source interface selected by Windows without sending a datagram.
    socket.connect(port, peer, () => {
      const { address } = socket.address();
      socket.close();
      if (lanAddress(address)) resolve(address);
      else reject(new Error('Маршрут до второго ПК не использует локальный IPv4'));
    });
  });
}

export function loadLanConfig(dataDirectory: string): LanConfig | null {
  let raw: string;
  try {
    raw = readFileSync(join(dataDirectory, 'lan-sync.json'), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error('Не удалось прочитать lan-sync.json');
  }
  let x: unknown;
  try {
    x = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('Некорректный JSON в lan-sync.json');
  }
  if (!isObject(x) || !['primary', 'secondary'].includes(String(x.role)) ||
      !label(x.label) || !label(x.peerLabel) || x.label === x.peerLabel ||
      !lanAddress(x.address) || !lanAddress(x.peerAddress) || !integer(x.port) ||
      (x.peerHost !== undefined && !lanHost(x.peerHost)) ||
      x.port < 1024 || x.port > 65535 || typeof x.key !== 'string' || !/^[a-f0-9]{64}$/i.test(x.key)) {
    throw new Error('Проверьте роль, названия ПК, локальные IPv4, peerHost, порт и 32-байтный ключ в lan-sync.json');
  }
  return x as unknown as LanConfig;
}

function readCursor(x: unknown): Cursor {
  if (!isObject(x) || !integer(x.snapshot) || !integer(x.task) ||
      (x.tokens !== undefined && !integer(x.tokens))) throw new Error('Некорректный курсор обмена');
  return { snapshot: x.snapshot, task: x.task, tokens: x.tokens as number | undefined };
}

function readPage(x: unknown, now: number): Page {
  if (!isObject(x) || !Array.isArray(x.snapshots) || !Array.isArray(x.tasks) ||
      x.snapshots.length > PAGE * 2 || x.tasks.length > PAGE) throw new Error('Некорректная страница обмена');
  const earliest = now - HISTORY - 5 * MINUTE;
  const latest = now + 5 * MINUTE;
  for (const s of x.snapshots) {
    if (!isObject(s) || !integer(s.ts) || s.ts < earliest || s.ts > latest ||
        (s.window !== '5h' && s.window !== '7d') || !number(s.usedPct) || s.usedPct < 0 || s.usedPct > 100 ||
        (s.resetsAt !== null && (!integer(s.resetsAt) || s.resetsAt > now + 8 * DAY))) {
      throw new Error('Некорректный снимок квоты');
    }
  }
  for (const t of x.tasks) {
    if (!isObject(t) || !integer(t.id) || !integer(t.start) || !integer(t.end) ||
        t.end < earliest || t.end < t.start || t.end > latest ||
        !textOrNull(t.surface) || !textOrNull(t.model) || !textOrNull(t.effort) ||
        (t.turnKey !== null && (typeof t.turnKey !== 'string' || !/^[a-f0-9]{64}$/.test(t.turnKey)))) {
      throw new Error('Некорректная задача');
    }
  }
  if (x.cloud !== undefined) {
    if (!Array.isArray(x.cloud) || x.cloud.length > PAGE) throw new Error('Некорректная страница Codex Cloud');
    for (const task of x.cloud) {
      if (!isObject(task) || typeof task.taskKey !== 'string' || !/^[a-f0-9]{64}$/.test(task.taskKey) ||
          !integer(task.updatedAt) || task.updatedAt < earliest || task.updatedAt > latest ||
          typeof task.status !== 'string' || !cloudStatusPattern.test(task.status)) {
        throw new Error('Некорректная задача Codex Cloud');
      }
    }
  }
  if (x.tokens !== undefined) {
    if (!Array.isArray(x.tokens) || x.tokens.length > TOKEN_PAGE) throw new Error('Некорректная страница токенов Codex');
    let last = 0;
    for (const token of x.tokens) {
      if (!isObject(token) || !integer(token.seq) || token.seq <= last || !isTokenResponse(token.row, earliest, latest)) {
        throw new Error('Некорректный расход ответа Codex');
      }
      last = token.seq;
    }
  }
  return x as unknown as Page;
}

const toSample = (x: Record<string, unknown>): Sample => ({
  ts: Number(x.ts),
  window: x.window as Sample['window'],
  usedPct: Number(x.usedPct),
  resetsAt: x.resetsAt == null ? null : Number(x.resetsAt),
});

const toTask = (x: Record<string, unknown>): Task => ({
  id: Number(x.id),
  start: Number(x.start),
  end: Number(x.end),
  surface: (x.surface as Task['surface']) ?? null,
  model: (x.model as Task['model']) ?? null,
  effort: (x.effort as Task['effort']) ?? null,
  turnKey: (x.turnKey as Task['turnKey']) ?? null,
});

const localSampleSql = "SELECT ts,window,used_pct AS usedPct,resets_at AS resetsAt FROM limit_snapshot";
const peerSampleSql = "SELECT ts,window,used_pct AS usedPct,resets_at AS resetsAt FROM lan_snapshot";
const taskColumns = 'id,start,"end",surface,model,effort,turn_key AS turnKey';

class Replica {
  readonly scope: string;
  private acknowledgeKey: string;

  constructor(private store: Store, config: LanConfig) {
    this.scope = createHash('sha256').update(config.key).update('\0' + config.peerLabel).digest('hex');
    this.acknowledgeKey = 'lan-ack:' + this.scope;
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS lan_snapshot (
        scope TEXT NOT NULL, ts INTEGER NOT NULL, window TEXT NOT NULL, used_pct REAL NOT NULL, resets_at INTEGER,
        PRIMARY KEY (scope,ts,window)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS lan_task (
        scope TEXT NOT NULL, id INTEGER NOT NULL, start INTEGER NOT NULL, "end" INTEGER NOT NULL, surface TEXT,
        model TEXT, effort TEXT, turn_key TEXT, PRIMARY KEY (scope,id)
      ) WITHOUT ROWID;
    `);
  }

  remoteCursor(): Cursor {
    const row = this.store.db.prepare(`SELECT
      (SELECT COALESCE(MAX(ts),0) FROM lan_snapshot WHERE scope=?) AS snapshot,
      (SELECT COALESCE(MAX(id),0) FROM lan_task WHERE scope=?) AS task`).get(this.scope, this.scope)!;
    return { snapshot: Number(row.snapshot), task: Number(row.task), tokens: this.store.tokens.peerCursor(this.scope) };
  }

  acknowledged(): Cursor {
    const cached = this.store.getMeta(this.acknowledgeKey);
    return cached ? readCursor(JSON.parse(cached)) : EMPTY_CURSOR;
  }

  remember(cursor: Cursor): void {
    this.store.setMeta(this.acknowledgeKey, JSON.stringify(cursor));
  }

  localPage(after: Cursor, now: number): Page {
    const db = this.store.db;
    const minTs = Math.max(after.snapshot, now - HISTORY);
    const snapshots = db.prepare(localSampleSql + `
      WHERE provider='chatgpt' AND source='codex-account' AND bucket='all' AND ts IN (
        SELECT DISTINCT ts FROM limit_snapshot
        WHERE provider='chatgpt' AND source='codex-account' AND ts>? AND ts<=? ORDER BY ts LIMIT ?
      ) ORDER BY ts,window`).all(minTs, now, PAGE).map(toSample);
    const tasks = db.prepare('SELECT ' + taskColumns + ` FROM task_run
      WHERE provider='chatgpt' AND source='rollout' AND id>? AND "end">=? AND "end"<=?
      ORDER BY id LIMIT ?`).all(after.task, now - HISTORY, now, PAGE).map(toTask);
    const cloud = this.store.getCloudTasks(now - HISTORY, now, PAGE);
    const tokens = after.tokens === undefined ? undefined : this.store.tokens.localPage(after.tokens, now - HISTORY, now + 5 * MINUTE, TOKEN_PAGE);
    return { snapshots, tasks, cloud, tokens };
  }

  accept(page: Page, basedOn: Cursor = EMPTY_CURSOR): Cursor {
    const db = this.store.db;
    const before = this.remoteCursor();
    const s = db.prepare('INSERT OR IGNORE INTO lan_snapshot VALUES (?,?,?,?,?)');
    const t = db.prepare('INSERT OR IGNORE INTO lan_task VALUES (?,?,?,?,?,?,?,?)');
    db.exec('BEGIN');
    try {
      if (basedOn.snapshot <= before.snapshot) {
        for (const x of page.snapshots) s.run(this.scope, x.ts, x.window, x.usedPct, x.resetsAt);
      }
      if (basedOn.task <= before.task) {
        for (const x of page.tasks) t.run(this.scope, x.id, x.start, x.end, x.surface, x.model, x.effort, x.turnKey);
      }
      if (page.tokens?.length && (basedOn.tokens ?? 0) <= (before.tokens ?? 0)) this.store.tokens.accept(this.scope, page.tokens);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    if (page.cloud?.length) this.store.upsertCloudTasks(page.cloud);
    return this.remoteCursor();
  }

  snapshots(from: number, to: number): Sample[] {
    return this.store.db.prepare(peerSampleSql + ' WHERE scope=? AND ts>=? AND ts<=? ORDER BY ts,window')
      .all(this.scope, from, to).map(toSample);
  }

  tasks(from: number, to: number): Task[] {
    return this.store.db.prepare('SELECT ' + taskColumns + ' FROM lan_task WHERE scope=? AND start<=? AND "end">=? ORDER BY start')
      .all(this.scope, to, from).map(toTask);
  }
}

/** Первичное устройство задаёт шкалу времени. Второе добавляет серверные замеры только в разрывах этой шкалы. */
export function combineAccountSamples(primary: Sample[], secondary: Sample[]): Sample[] {
  const closeToPrimary = (ts: number, index: number) => [primary[index - 1], primary[index]]
    .some((s) => s && Math.abs(s.ts - ts) <= MATCHING_SAMPLE);
  let index = 0;
  const fromGaps = secondary.filter((s) => {
    while (index < primary.length && primary[index].ts < s.ts) index++;
    return !closeToPrimary(s.ts, index);
  });
  const result = [...primary, ...fromGaps].sort((a, b) => a.ts - b.ts);
  const knownResets = new Map<Sample['window'], number>();
  return result.filter((sample) => {
    if (sample.resetsAt === null) return true;
    const previous = knownResets.get(sample.window);
    if (previous !== undefined && sample.resetsAt < previous) return false;
    knownResets.set(sample.window, sample.resetsAt);
    return true;
  });
}

function taskRecord(t: Task, device: string): TaskRecord {
  return {
    provider: PROVIDER, source: 'rollout', device,
    start: t.start, end: t.end, surface: t.surface, model: t.model, effort: t.effort,
    ...(t.turnKey ? { turnKey: t.turnKey } : {}),
  };
}

export class LanHistory {
  readonly replica: Replica;

  constructor(private store: Store, readonly config: LanConfig) {
    this.replica = new Replica(store, config);
  }

  tokenPeer(): TokenPeer {
    return { scope: this.replica.scope, local: this.config.label, peer: this.config.peerLabel, primary: this.config.role === 'primary' };
  }

  ticks(from: number, to: number): Tick[] {
    const ours = this.store.getSnapshots(PROVIDER, from, to);
    const server = ours.filter((s) => s.source === 'codex-account');
    const remote = this.replica.snapshots(from, to);
    // Вне периода обмена сохраняется локальная история.
    if (!remote.length) return groupTicks(ours);
    const [main, alternate] = this.config.role === 'primary' ? [server, remote] : [remote, server];
    const account = combineAccountSamples(main, alternate);
    return groupTicks(account.map((s): Snapshot => ({ ...s, provider: PROVIDER, bucket: 'all', source: 'codex-account' })));
  }

  tasks(from: number, to: number): TaskRecord[] {
    const ours = this.store.getTasks(PROVIDER, from, to).map((t) => ({ ...t, device: this.config.label }));
    const peer = this.replica.tasks(from, to).map((t) => taskRecord(t, this.config.peerLabel));
    const ordered = this.config.role === 'primary' ? [...ours, ...peer] : [...peer, ...ours];
    const seenTurns = new Set<string>();
    const seenTimes = new Set<string>();
    const legacyTimes = new Set<string>();
    return ordered.filter((t) => {
      if (t.source !== 'rollout') return true;
      const timeKey = JSON.stringify([t.start, t.end, t.model, t.effort]);
      if (t.turnKey) {
        if (seenTurns.has(t.turnKey) || legacyTimes.has(timeKey)) return false;
        seenTurns.add(t.turnKey);
      } else {
        if (seenTimes.has(timeKey)) return false;
        legacyTimes.add(timeKey);
      }
      seenTimes.add(timeKey);
      return true;
    }).sort((a, b) => a.start - b.start);
  }
}

async function bodyOf(stream: AsyncIterable<Uint8Array | string>): Promise<string> {
  const parts: Buffer[] = [];
  let length = 0;
  for await (const chunk of stream) {
    const part = Buffer.from(chunk as Uint8Array);
    length += part.length;
    if (length > MAX_BODY) throw new Error('Слишком большой пакет обмена');
    parts.push(part);
  }
  return Buffer.concat(parts).toString('utf8');
}

export class LanSync {
  private server: Server | null = null;
  private listeningAddress: string | null = null;
  private acceptedPeer: string;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  readonly status: LanStatus;

  constructor(private history: LanHistory, private changed: () => void) {
    const c = history.config;
    this.acceptedPeer = c.peerAddress;
    this.status = { label: c.label, peerLabel: c.peerLabel, lastSync: null, error: null };
  }

  start(): void {
    const c = this.history.config;
    if (c.role === 'secondary') {
      void this.exchange();
      return;
    }
    void this.listen();
  }

  private async listen(): Promise<void> {
    const c = this.history.config;
    try {
      const peer = await peerIPv4(c);
      const address = c.peerHost ? await routeIPv4(peer, c.port) : c.address;
      if (this.closed) return;
      this.acceptedPeer = peer;
      if (!this.server || this.listeningAddress !== address) {
        this.server?.close();
        this.server?.closeAllConnections();
        const server = createServer({ requestTimeout: 10_000 }, (req, res) => void this.receive(req, res));
        this.server = server;
        this.listeningAddress = address;
        server.once('error', () => {
          if (this.closed || this.server !== server) return;
          this.server = null;
          this.update('Не удалось открыть локальный порт обмена. Повтор через 15 секунд.');
          this.retryListen(15_000);
        });
        server.listen(c.port, address);
      }
      if (c.peerHost) this.retryListen(30_000);
    } catch {
      if (this.closed) return;
      this.update('Маршрут до второго ПК недоступен. Повтор через 15 секунд.');
      this.retryListen(15_000);
    }
  }

  private retryListen(delay: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.listen(), delay);
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.server?.close();
    this.server?.closeAllConnections();
  }

  private sign(domain: string, value: string): Buffer {
    return createHmac('sha256', Buffer.from(this.history.config.key, 'hex')).update(domain).update('\0').update(value).digest();
  }

  private signed(domain: string, value: string, signature: unknown): boolean {
    return typeof signature === 'string' && /^[a-f0-9]{64}$/.test(signature) &&
      timingSafeEqual(this.sign(domain, value), Buffer.from(signature, 'hex'));
  }

  private update(error: string | null): void {
    if (this.closed) return;
    this.status.error = error;
    if (error === null) this.status.lastSync = Date.now();
    this.changed();
  }

  private async receive(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'POST' || req.url !== ENDPOINT || req.socket.remoteAddress !== this.acceptedPeer) {
      res.writeHead(404).end();
      return;
    }
    try {
      const body = await bodyOf(req);
      if (!this.signed('request', body, req.headers['x-limit-budget-signature'])) {
        res.writeHead(401).end();
        return;
      }
      const x: unknown = JSON.parse(body);
      const now = Date.now();
      if (!isObject(x) || !integer(x.at) || Math.abs(now - x.at) > 5 * MINUTE ||
          typeof x.nonce !== 'string' || !/^[a-f0-9]{32}$/.test(x.nonce)) {
        res.writeHead(400).end();
        return;
      }
      const replica = this.history.replica;
      const after = readCursor(x.want);
      const page = readPage(x.send, now);
      const ack = replica.accept(page, readCursor(x.base));
      const response = JSON.stringify({ send: replica.localPage(after, now), ack });
      res.writeHead(200, {
        'content-type': 'application/json',
        'x-limit-budget-signature': this.sign('response/' + x.nonce, response).toString('hex'),
      }).end(response);
      this.update(null);
    } catch {
      res.writeHead(400).end();
    }
  }

  private async exchange(): Promise<void> {
    const c = this.history.config;
    const replica = this.history.replica;
    let delay = 30_000;
    try {
      const now = Date.now();
      const nonce = randomBytes(16).toString('hex');
      const base = replica.acknowledged();
      const send = replica.localPage(base, now);
      const body = JSON.stringify({ at: now, nonce, base, want: replica.remoteCursor(), send });
      const peer = await peerIPv4(c);
      const url = 'http://' + peer + ':' + c.port + ENDPOINT;
      const res = await fetch(url, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
        headers: { 'content-type': 'application/json', 'x-limit-budget-signature': this.sign('request', body).toString('hex') },
        body,
      });
      if (!res.ok) {
        await res.body?.cancel();
        throw new Error('Ответ обмена HTTP ' + res.status);
      }
      if (!res.body) throw new Error('Пустой ответ обмена');
      const payload = await bodyOf(res.body as unknown as AsyncIterable<Uint8Array>);
      if (!this.signed('response/' + nonce, payload, res.headers.get('x-limit-budget-signature'))) {
        throw new Error('Неверная подпись ответа');
      }
      if (this.closed) return;
      const result: unknown = JSON.parse(payload);
      if (!isObject(result)) throw new Error('Некорректный ответ обмена');
      const ack = readCursor(result.ack);
      const received = readPage(result.send, now);
      replica.accept(received);
      replica.remember(ack);
      if ((base.tokens === undefined && ack.tokens !== undefined) ||
          [send, received].some((page) => page.snapshots.length >= PAGE || page.tasks.length === PAGE ||
            page.tokens?.length === TOKEN_PAGE)) delay = 1000;
      this.update(null);
    } catch {
      this.update('Обмен недоступен. Локальная запись продолжается.');
    } finally {
      if (!this.closed) this.timer = setTimeout(() => void this.exchange(), delay);
    }
  }
}
