import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { Transform } from 'node:stream';
import { DAY, MINUTE } from '@limit-budget/core';
import { Decompress } from 'fzstd';
import type { TokenStore } from '../shared/tokenStore.js';
import { defaultCodexDir } from './codexFiles.js';
import { CodexTokenParser } from './codexTokens.js';

const ROLLOUT = /^rollout-.*\.jsonl(?:\.zst)?$/;

function decompressZstd(): Transform {
  let decoder: Decompress;
  return new Transform({
    construct(done) {
      decoder = new Decompress((chunk) => { this.push(chunk); });
      done();
    },
    transform(chunk: Buffer, _encoding, done) {
      try { decoder.push(chunk); done(); } catch (error) { done(error as Error); }
    },
    flush(done) {
      try { decoder.push(new Uint8Array(), true); done(); } catch (error) { done(error as Error); }
    },
  });
}

async function* rollouts(directory: string, remainingDepth: number): AsyncGenerator<string> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isFile() && ROLLOUT.test(entry.name)) yield path;
    if (remainingDepth > 0 && entry.isDirectory() && /^\d+$/.test(entry.name)) yield* rollouts(path, remainingDepth - 1);
  }
}

export type TokenCollectorStatus = 'waiting' | 'reading' | 'ok' | 'partial';

export class CodexTokenCollector {
  private abort = new AbortController();
  private timer?: ReturnType<typeof setTimeout>;
  status: TokenCollectorStatus = 'waiting';

  constructor(private readonly store: TokenStore, private readonly changed: () => void,
    private readonly directory = defaultCodexDir(), private readonly now = Date.now) {}

  start(): void {
    void this.loop();
  }

  close(): void {
    this.abort.abort();
    clearTimeout(this.timer);
  }

  async scan(): Promise<{ imported: number; failed: number }> {
    const signal = this.abort.signal;
    const from = this.now() - 62 * DAY;
    const to = this.now() + 5 * MINUTE;
    const sources = [rollouts(this.directory, 3), rollouts(join(dirname(this.directory), 'archived_sessions'), 0)];
    let imported = 0;
    let failed = 0;
    for (const source of sources) {
      for await (const path of source) {
        if (signal.aborted) return { imported, failed };
        const info = await stat(path).catch(() => null);
        if (!info?.size || info.mtimeMs < from) continue;
        const key = createHash('sha256').update(path).digest('hex');
        const fingerprint = JSON.stringify([1, info.size, info.mtimeMs, info.ctimeMs]);
        if (this.store.imported(key, fingerprint)) continue;
        try {
          const parser = new CodexTokenParser();
          const stream = createReadStream(path, { end: info.size - 1, signal });
          const compressed = basename(path).endsWith('.zst') ? decompressZstd() : null;
          if (compressed) {
            stream.once('error', (error) => compressed.destroy(error));
            stream.pipe(compressed);
          }
          const lines = createInterface({ input: compressed ?? stream, crlfDelay: Infinity });
          try {
            for await (const line of lines) {
              if (signal.aborted) break;
              parser.push(line);
            }
          } finally {
            lines.close();
            stream.destroy();
            compressed?.destroy();
          }
          if (signal.aborted) return { imported, failed };
          imported += this.store.ingest(parser.responses.filter((row) => row.ts >= from && row.ts <= to), key, fingerprint);
        } catch {
          failed++;
        }
      }
    }
    return { imported, failed };
  }

  private async loop(): Promise<void> {
    this.status = 'reading';
    try {
      this.status = (await this.scan()).failed ? 'partial' : 'ok';
    } catch {
      this.status = 'partial';
    }
    if (this.abort.signal.aborted) return;
    this.changed();
    this.timer = setTimeout(() => void this.loop(), MINUTE);
  }
}
