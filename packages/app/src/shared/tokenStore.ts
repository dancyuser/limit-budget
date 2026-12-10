import type { DatabaseSync } from 'node:sqlite';
import { summarizeTokens, type LocatedTokenResponse, type TokenOverview, type TokenResponse } from './tokenUsage.js';

export interface WireTokenResponse {
  seq: number;
  row: TokenResponse;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS codex_response (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, response_key TEXT NOT NULL UNIQUE,
  ts INTEGER NOT NULL, root_key TEXT NOT NULL, data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_codex_response_ts ON codex_response(ts);
CREATE INDEX IF NOT EXISTS ix_codex_response_root ON codex_response(root_key, ts);
CREATE TABLE IF NOT EXISTS lan_codex_response (
  scope TEXT NOT NULL, seq INTEGER NOT NULL, response_key TEXT NOT NULL,
  ts INTEGER NOT NULL, root_key TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(scope, seq)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS ix_lan_codex_response_ts ON lan_codex_response(scope, ts);
CREATE INDEX IF NOT EXISTS ix_lan_codex_response_root ON lan_codex_response(scope, root_key, ts);
CREATE TABLE IF NOT EXISTS codex_response_file (
  file_key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, checkpoint TEXT
) WITHOUT ROWID;
`;

const READ_PAGE = 256;

export interface TokenPeer {
  scope: string;
  local: string;
  peer: string;
  primary: boolean;
}

export class TokenStore {
  private lastOverview?: { from: number; to: number; peer: string; dataVersion: number; value: TokenOverview };

  constructor(private readonly db: DatabaseSync) {
    db.exec(SCHEMA);
    if (!db.prepare('PRAGMA table_info(codex_response_file)').all().some((column) => column.name === 'checkpoint')) {
      db.exec('ALTER TABLE codex_response_file ADD COLUMN checkpoint TEXT');
    }
  }

  fileProgress(file: string): { fingerprint: string; checkpoint: string | null } | undefined {
    return this.db.prepare('SELECT fingerprint,checkpoint FROM codex_response_file WHERE file_key=?').get(file) as
      { fingerprint: string; checkpoint: string | null } | undefined;
  }

  ingest(rows: TokenResponse[], file: string, fingerprint: string, checkpoint: string | null = null): number {
    const write = this.db.prepare('INSERT OR IGNORE INTO codex_response (response_key,ts,root_key,data) VALUES (?,?,?,?)');
    this.db.exec('BEGIN');
    try {
      let n = 0;
      for (const row of rows) n += Number(write.run(row.key, row.ts, row.rootKey, JSON.stringify(row)).changes);
      this.db.prepare('INSERT OR REPLACE INTO codex_response_file VALUES (?,?,?)').run(file, fingerprint, checkpoint);
      this.db.exec('COMMIT');
      if (n) this.lastOverview = undefined;
      return n;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  localPage(after: number, from: number, to: number, limit: number): WireTokenResponse[] {
    return this.db.prepare('SELECT seq,data FROM codex_response WHERE seq>? AND ts>=? AND ts<=? ORDER BY seq LIMIT ?')
      .all(after, from, to, limit).map((r) => ({ seq: Number(r.seq), row: JSON.parse(String(r.data)) as TokenResponse }));
  }

  peerCursor(scope: string): number {
    return Number(this.db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM lan_codex_response WHERE scope=?').get(scope)?.n ?? 0);
  }

  /** Called inside Replica's transaction. Project allowed fields before writing remote data. */
  accept(scope: string, rows: WireTokenResponse[]): void {
    const write = this.db.prepare('INSERT OR IGNORE INTO lan_codex_response VALUES (?,?,?,?,?,?)');
    for (const { seq, row } of rows) {
      const { key, threadKey, rootKey, turnKey, ts, model, effort, client, agent, source, input, cached, cacheWrite, output, reasoning } = row;
      const result = write.run(scope, seq, key, ts, rootKey,
        JSON.stringify({ key, threadKey, rootKey, turnKey, ts, model, effort, client, agent, source, input, cached, cacheWrite, output, reasoning }));
      if (result.changes) this.lastOverview = undefined;
    }
  }

  responses(from: number, to: number, peer?: TokenPeer, root?: string): LocatedTokenResponse[] {
    return [...this.readResponses(from, to, peer, root)].sort((a, b) => a.ts - b.ts || a.key.localeCompare(b.key));
  }

  overview(from: number, to: number, peer?: TokenPeer): TokenOverview {
    const identity = JSON.stringify(peer ?? null);
    const version = Number(this.db.prepare('PRAGMA data_version').get()?.data_version);
    const previous = this.lastOverview;
    const reusable = previous && previous.peer === identity && previous.dataVersion === version &&
      !this.hasResponses(Math.min(previous.from, from), Math.max(previous.from, from) - 1, peer) &&
      !this.hasResponses(Math.min(previous.to, to) + 1, Math.max(previous.to, to), peer);
    const value = reusable ? previous.value : summarizeTokens(this.readResponses(from, to, peer));
    this.lastOverview = { from, to, peer: identity, dataVersion: version, value };
    return value;
  }

  private hasResponses(from: number, to: number, peer?: TokenPeer): boolean {
    if (from > to) return false;
    return Boolean(this.db.prepare('SELECT 1 FROM codex_response WHERE ts BETWEEN ? AND ? LIMIT 1').get(from, to) ||
      (peer && this.db.prepare('SELECT 1 FROM lan_codex_response WHERE scope=? AND ts BETWEEN ? AND ? LIMIT 1').get(peer.scope, from, to)));
  }

  private *readResponses(from: number, to: number, peer?: TokenPeer, root?: string): IterableIterator<LocatedTokenResponse> {
    const filter = 'ts>=? AND ts<=?' + (root ? ' AND root_key=?' : '');
    const args = root ? [from, to, root] : [from, to];
    const db = this.db;
    const seen = peer ? new Set<string>() : undefined;
    function* read(where: string, parameters: Array<string | number>, device: string | null): IterableIterator<LocatedTokenResponse> {
      const select = db.prepare('SELECT seq,data FROM ' + where + ' AND seq>? ORDER BY seq LIMIT ?');
      let after = 0;
      for (;;) {
        const page = select.all(...parameters, after, READ_PAGE);
        for (const r of page) {
          after = Number(r.seq);
          const row = JSON.parse(String(r.data)) as LocatedTokenResponse;
          if (seen?.has(row.key)) continue;
          seen?.add(row.key);
          row.device = device;
          yield row;
        }
        if (page.length < READ_PAGE) return;
      }
    }
    const remote = 'lan_codex_response WHERE scope=? AND ' + filter;
    if (peer && !peer.primary) yield* read(remote, [peer.scope, ...args], peer.peer);
    // Full reports page by the primary key. The timestamp index otherwise re-sorts the whole range for each page.
    const local = root ? 'codex_response' : 'codex_response NOT INDEXED';
    yield* read(local + ' WHERE ' + filter, args, peer?.local ?? null);
    if (peer?.primary) yield* read(remote, [peer.scope, ...args], peer.peer);
  }
}
