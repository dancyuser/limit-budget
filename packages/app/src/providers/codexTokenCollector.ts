import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, readdir, stat, type FileHandle } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { Transform } from 'node:stream';
import { createZstdDecompress } from 'node:zlib';
import { DAY, MINUTE } from '@limit-budget/core';
import { Decompress } from 'fzstd';
import type { TokenStore } from '../shared/tokenStore.js';
import { defaultCodexDir } from './codexFiles.js';
import { CodexTokenParser, type TokenParserCheckpoint } from './codexTokens.js';

const ROLLOUT = /^rollout-.*\.jsonl(?:\.zst)?$/;

function decompressZstd(): Transform {
  if (typeof createZstdDecompress === 'function') return createZstdDecompress();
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

interface PlainCheckpoint {
  identity: string;
  observedSize: number;
  offset: number;
  anchor: string;
  parser: TokenParserCheckpoint;
}

function loadCheckpoint(raw: string | null | undefined): PlainCheckpoint | undefined {
  if (!raw) return undefined;
  try {
    const state = JSON.parse(raw) as PlainCheckpoint;
    if (!state || !Number.isSafeInteger(state.offset) || state.offset < 0 ||
        !Number.isSafeInteger(state.observedSize) || state.observedSize < state.offset || !state.parser) return undefined;
    return state;
  } catch {
    return undefined;
  }
}

async function readAt(file: FileHandle, start: number, length: number): Promise<Buffer> {
  if (length === 0) return Buffer.alloc(0);
  const buffer = Buffer.allocUnsafe(length);
  const { bytesRead } = await file.read(buffer, 0, length, start);
  if (bytesRead !== length) throw new Error('Rollout changed during scan');
  return buffer;
}

async function anchor(file: FileHandle, offset: number): Promise<string> {
  const length = Math.min(offset, 64);
  const head = await readAt(file, 0, length);
  const tail = offset > length ? await readAt(file, offset - length, length) : Buffer.alloc(0);
  return createHash('sha256').update(head).update(tail).digest('hex');
}

async function lastCompleteOffset(file: FileHandle, end: number, floor: number): Promise<number> {
  while (end > floor) {
    const start = Math.max(floor, end - 16 * 1024);
    const data = await readAt(file, start, end - start);
    const separator = data.lastIndexOf(10);
    if (separator !== -1) return start + separator + 1;
    end = start;
  }
  return floor;
}

async function readLines(input: NodeJS.ReadableStream, parser: CodexTokenParser, signal: AbortSignal): Promise<void> {
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (signal.aborted) break;
      parser.push(line);
    }
  } finally {
    lines.close();
  }
}

async function readPlainLines(file: FileHandle, from: number, until: number, parser: CodexTokenParser, signal: AbortSignal): Promise<void> {
  const buffer = Buffer.allocUnsafe(Math.min(128 * 1024, until - from));
  let fragments: Buffer[] = [];
  for (let position = from; position < until && !signal.aborted;) {
    const size = Math.min(buffer.length, until - position);
    const { bytesRead } = await file.read(buffer, 0, size, position);
    if (bytesRead !== size) throw new Error('Rollout changed during scan');
    position += size;
    const data = buffer.subarray(0, bytesRead);
    let start = 0;
    for (let separator = data.indexOf(10, start); separator !== -1; separator = data.indexOf(10, start)) {
      const line = data.subarray(start, separator);
      parser.push((fragments.length ? Buffer.concat([...fragments, line]) : line).toString('utf8'));
      fragments = [];
      start = separator + 1;
    }
    if (start < data.length) fragments.push(Buffer.from(data.subarray(start)));
  }
}

async function readPlain(path: string, saved: PlainCheckpoint | undefined, signal: AbortSignal) {
  const file = await open(path, 'r');
  try {
    const info = await file.stat();
    const identity = JSON.stringify([info.dev, info.ino, info.birthtimeMs]);
    const resumed = saved?.identity === identity && info.size > saved.observedSize &&
      saved.anchor === await anchor(file, saved.offset) ? saved : undefined;
    const start = resumed?.offset ?? 0;
    const offset = await lastCompleteOffset(file, info.size, start);
    const parser = new CodexTokenParser(resumed?.parser);
    if (offset > start) await readPlainLines(file, start, offset, parser, signal);
    const next: PlainCheckpoint = { identity, observedSize: info.size, offset, anchor: await anchor(file, offset), parser: parser.checkpoint() };
    const tailSize = info.size - offset;
    if (tailSize > 0 && tailSize <= 16 * 1024) parser.push((await readAt(file, offset, tailSize)).toString('utf8'));
    return { parser, checkpoint: JSON.stringify(next), fingerprint: fileFingerprint(info) };
  } finally {
    await file.close();
  }
}

const fileFingerprint = (info: { size: number; mtimeMs: number; ctimeMs: number }) =>
  JSON.stringify([1, info.size, info.mtimeMs, info.ctimeMs]);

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
        const fingerprint = fileFingerprint(info);
        const saved = this.store.fileProgress(key);
        if (saved?.fingerprint === fingerprint) continue;
        try {
          let parsed: { parser: CodexTokenParser; checkpoint: string | null; fingerprint: string };
          if (basename(path).endsWith('.zst')) {
            const parser = new CodexTokenParser();
            const stream = createReadStream(path, { end: info.size - 1, signal });
            const compressed = decompressZstd();
            stream.once('error', (error) => compressed.destroy(error));
            stream.pipe(compressed);
            try { await readLines(compressed, parser, signal); } finally {
              stream.destroy();
              compressed.destroy();
            }
            parsed = { parser, checkpoint: null, fingerprint };
          } else {
            parsed = await readPlain(path, loadCheckpoint(saved?.checkpoint), signal);
          }
          if (signal.aborted) return { imported, failed };
          imported += this.store.ingest(parsed.parser.responses.filter((row) => row.ts >= from && row.ts <= to),
            key, parsed.fingerprint, parsed.checkpoint);
        } catch {
          failed++;
        }
      }
    }
    return { imported, failed };
  }

  private async loop(): Promise<void> {
    const previous = this.status;
    this.status = 'reading';
    let updates = false;
    try {
      const result = await this.scan();
      this.status = result.failed ? 'partial' : 'ok';
      updates = result.imported > 0;
    } catch {
      this.status = 'partial';
    }
    if (this.abort.signal.aborted) return;
    if (updates || this.status !== previous) this.changed();
    this.timer = setTimeout(() => void this.loop(), MINUTE);
  }
}
