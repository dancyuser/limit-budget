import type { DatabaseSync } from 'node:sqlite';
import type { LocatedTokenResponse, TokenResponse } from './tokenUsage.js';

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
  file_key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL
) WITHOUT ROWID;
`;

type Result = Record<string, unknown>;

export interface TokenPeer {
  scope: string;
  local: string;
  peer: string;
  primary: boolean;
}

export class TokenStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(SCHEMA);
  }

  imported(file: string, fingerprint: string): boolean {
    return this.db.prepare('SELECT fingerprint FROM codex_response_file WHERE file_key=?').get(file)?.fingerprint === fingerprint;
  }

  ingest(rows: TokenResponse[], file: string, fingerprint: string): number {
    const write = this.db.prepare('INSERT OR IGNORE INTO codex_response (response_key,ts,root_key,data) VALUES (?,?,?,?)');
    this.db.exec('BEGIN');
    try {
      let n = 0;
      for (const row of rows) n += Number(write.run(row.key, row.ts, row.rootKey, JSON.stringify(row)).changes);
      this.db.prepare('INSERT OR REPLACE INTO codex_response_file VALUES (?,?)').run(file, fingerprint);
      this.db.exec('COMMIT');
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
      write.run(scope, seq, key, ts, rootKey,
        JSON.stringify({ key, threadKey, rootKey, turnKey, ts, model, effort, client, agent, source, input, cached, cacheWrite, output, reasoning }));
    }
  }

  responses(from: number, to: number, peer?: TokenPeer, root?: string): LocatedTokenResponse[] {
    const filter = 'ts>=? AND ts<=?' + (root ? ' AND root_key=?' : '');
    const args = root ? [from, to, root] : [from, to];
    const local = this.db.prepare('SELECT data FROM codex_response WHERE ' + filter + ' ORDER BY seq').all(...args);
    const remote = peer ? this.db.prepare('SELECT data FROM lan_codex_response WHERE scope=? AND ' + filter + ' ORDER BY seq')
      .all(peer.scope, ...args) : [];
    const seen = new Map<string, LocatedTokenResponse>();
    const add = (rows: Result[], device: string | null) => {
      for (const r of rows) {
        const row = JSON.parse(String(r.data)) as TokenResponse;
        if (!seen.has(row.key)) seen.set(row.key, { ...row, device });
      }
    };
    if (peer && !peer.primary) add(remote, peer.peer);
    add(local, peer?.local ?? null);
    if (peer?.primary) add(remote, peer.peer);
    return [...seen.values()].sort((a, b) => a.ts - b.ts || a.key.localeCompare(b.key));
  }
}
