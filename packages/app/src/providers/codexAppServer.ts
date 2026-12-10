import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import type { WindowName, WindowSnapshot } from '@limit-budget/core';
import { AuthRequiredError, NetworkError, PollTimeoutError, ShapeError } from '../shared/errors.js';

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function readQuotaWindow(usedPct: unknown, minutes: unknown, resetsAtSeconds: unknown): WindowSnapshot | null {
  if (typeof usedPct !== 'number' || !Number.isFinite(usedPct) || usedPct < 0 || usedPct > 100) return null;
  let name: WindowName;
  if (minutes === 300) name = '5h';
  else if (minutes === 10080) name = '7d';
  else return null;

  const reset = typeof resetsAtSeconds === 'number' && resetsAtSeconds > 0
    ? new Date(resetsAtSeconds * 1000)
    : null;
  return { window: name, bucket: 'all', usedPct, resetsAt: reset && Number.isFinite(reset.getTime()) ? reset : null };
}

export function parseAccountRateLimits(result: unknown): WindowSnapshot[] {
  if (!isObject(result)) throw new ShapeError('Codex App Server вернул неизвестный формат лимитов');
  const map = result.rateLimitsByLimitId;
  const legacy = result.rateLimits;
  const bucket = isObject(map)
    ? map.codex
    : isObject(legacy) && (legacy.limitId == null || legacy.limitId === 'codex') ? legacy : null;
  if (!isObject(bucket)) throw new ShapeError('Codex App Server не вернул основную корзину Codex');

  const snapshots = new Map<WindowName, WindowSnapshot>();
  for (const window of [bucket.primary, bucket.secondary]) {
    if (!isObject(window)) continue;
    const parsed = readQuotaWindow(window.usedPercent, window.windowDurationMins, window.resetsAt);
    if (parsed) snapshots.set(parsed.window, parsed);
  }
  if (!snapshots.size) throw new ShapeError('В ответе Codex нет поддерживаемых окон 5ч и 7д');
  return [...snapshots.values()];
}

/** Use the native binary, including from the Windows npm package, without invoking a shell or a .cmd shim. */
export function findCodex(): string | undefined {
  const override = process.env.LIMIT_BUDGET_CODEX_BIN;
  if (override) return isAbsolute(override) && existsSync(override) ? override : undefined;
  const path = (process.env.PATH ?? '').split(delimiter).map((part) => part.replace(/^"(.*)"$/, '$1')).filter(isAbsolute);
  if (process.platform !== 'win32') return path.map((dir) => join(dir, 'codex')).find(existsSync);
  const target = process.arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc';
  const vendor = join('@openai', 'codex-win32-' + process.arch, 'vendor', target, 'bin', 'codex.exe');
  return path.flatMap((dir) => [
    join(dir, 'codex.exe'),
    join(dir, 'node_modules', vendor),
    join(dir, 'node_modules', '@openai', 'codex', 'node_modules', vendor),
  ]).find(existsSync);
}

function rpcError(error: unknown): Error {
  const message = isObject(error) && typeof error.message === 'string' ? error.message : '';
  if (/not (logged in|authenticated)|sign[ -]in|signed[ -]in|login required|authentication required|chatgpt auth|chatgpt account|(?:^|\D)401(?:$|\D)/i.test(message)) {
    return new AuthRequiredError();
  }
  if (isObject(error) && error.code === -32601) return new ShapeError('Установленная версия Codex не поддерживает чтение лимитов');
  return new NetworkError('Codex App Server не смог получить лимиты аккаунта');
}

export class CodexAppServer {
  constructor(private readonly executable?: string, private readonly timeoutMs = 12_000) {}

  async read(): Promise<WindowSnapshot[]> {
    const executable = this.executable ?? findCodex();
    if (!executable) {
      throw new ShapeError('Codex CLI не найден. Добавьте его в PATH или задайте LIMIT_BUDGET_CODEX_BIN');
    }
    const result = await this.request(executable);
    return parseAccountRateLimits(result);
  }

  private request(executable: string): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const child = spawn(executable, ['app-server', '--listen', 'stdio://'], {
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
      });
      const lines = createInterface({ input: child.stdout });
      const stop = () => {
        clearTimeout(timer);
        lines.close();
        child.stdin.destroy();
        if (child.exitCode === null && child.signalCode === null) child.kill();
      };
      const fail = (error: Error) => {
        reject(error);
        stop();
      };
      const timer = setTimeout(() => fail(new PollTimeoutError('Codex App Server не ответил вовремя')), this.timeoutMs);
      child.on('error', () => fail(new ShapeError('Не удалось запустить Codex App Server')));
      child.on('close', () => fail(new NetworkError('Codex App Server завершился до получения лимитов')));
      child.stdin.on('error', () => fail(new NetworkError('Соединение с Codex App Server закрыто')));
      const send = (message: object) => child.stdin.write(JSON.stringify(message) + '\n');
      lines.on('line', (line) => {
        let reply: unknown;
        try {
          reply = JSON.parse(line);
        } catch {
          return;
        }
        if (!isObject(reply) || (reply.id !== 1 && reply.id !== 2)) return;
        if ('error' in reply) {
          fail(rpcError(reply.error));
        } else if (reply.id === 1) {
          send({ method: 'initialized' });
          send({ id: 2, method: 'account/rateLimits/read' });
        } else {
          resolve(reply.result);
          stop();
        }
      });
      send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'limit-budget', version: '0.5.1' } } });
    });
  }
}
