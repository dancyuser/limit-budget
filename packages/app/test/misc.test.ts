import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { main } from '../src/cli/index.js';
import { gaugePng } from '../src/main/icon.js';
import { Store } from '../src/shared/db.js';
import { defaultSettings, loadSettings, mergeSettings } from '../src/shared/settings.js';
import { toCsv } from '../src/shared/export.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('настройки', () => {
  it('слияние глубокое: частичное обновление не затирает остальные поля', () => {
    const merged = mergeSettings(defaultSettings(), { sounds: { volume: 0.2 }, widget: { bounds: { x: 1, y: 2 } } });
    expect(merged.sounds.volume).toBe(0.2);
    expect(merged.sounds.muted).toBe(false);
    expect(merged.sounds.perKind['limit-exceeded'].sound).toBe('exceeded');
    expect(merged.widget.bounds).toEqual({ x: 1, y: 2 });
    expect(merged.widget.opacity).toBe(0.96);
  });

  it('устаревшие настройки без новых сигналов достраиваются значениями по умолчанию', () => {
    const old = { signals: { enabled: { 'over-trajectory': false } }, sounds: { volume: 7 } };
    const s = loadSettings(old);
    expect(s.signals.enabled['over-trajectory']).toBe(false);
    expect(s.signals.enabled['limits-changed']).toBe(true);
    expect(s.sounds.perKind['peak-start'].sound).toBe('tick');
    expect(s.sounds.volume).toBe(1);
  });

  it('предупреждение и превышение лимита звучат разными сигналами', () => {
    const s = defaultSettings().sounds.perKind;
    expect(s['over-trajectory'].sound).not.toBe(s['limit-exceeded'].sound);
  });

  it('загружает текущие настройки из базы предыдущей версии', () => {
    const s = loadSettings({ providers: { chatgpt: { enabled: false } }, claudeOrgId: 'legacy', proxy: 'off', reserve: 0.2 });
    expect(s.reserve).toBe(0.2);
    expect(s).not.toHaveProperty('providers');
    expect(s).not.toHaveProperty('claudeOrgId');
    expect(s).not.toHaveProperty('proxy');
  });
});

describe('трей и экспорт', () => {
  it('иконка трея — корректный PNG', () => {
    const png = gaugePng(32, 0.4, [78, 200, 130]);
    expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    expect(png.length).toBeGreaterThan(100);
  });

  it('CSV экранирует кавычки и разделители', () => {
    expect(toCsv(['a', 'b'], [['x,y', 'He said "hi"'], [null, 1.23456]])).toBe('a,b\r\n"x,y","He said ""hi"""\r\n,1.235\r\n');
  });
});

describe('командная строка', () => {
  const run = async (db: string, ...argv: string[]) => {
    const lines: string[] = [];
    const code = await main([...argv, '--db', db], (s) => lines.push(s));
    return { code, text: lines.join('\n') };
  };

  it('seed-demo → status → stats → export → replay → gaps', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lb-cli-'));
    dirs.push(dir);
    const db = join(dir, 'usage.sqlite');
    const seeded = await run(db, 'seed-demo', '--days', '10');
    expect(seeded.code).toBe(0);
    expect(seeded.text).toMatch(/Добавлено \d+ снимков/);

    const status = await run(db, 'status', '--json');
    const view = JSON.parse(status.text);
    expect(view.providers[0].id).toBe('chatgpt');
    expect(view.providers[0].tick.u7d).toBeGreaterThanOrEqual(0);
    expect(view.providers[0].budget.target).not.toBeUndefined();

    const stats = await run(db, 'stats', '--period', 'week', '--json');
    expect(JSON.parse(stats.text).totals.gain7d).toBeGreaterThan(0);

    const csv = await run(db, 'export', '--what', 'days', '--period', 'week');
    expect(csv.text.split('\n')[0].trim()).toBe('date,gain_5h,gain_7d,work_hours,growth_minutes,vacation,deviation_end');

    const rep = await run(db, 'replay', '--json');
    expect(JSON.parse(rep.text).length).toBeGreaterThan(1000);

    // демо-история закончилась «сейчас», но внутри неё есть пропуск только на старте — критерий видит его
    const gaps = await run(db, 'gaps', '--days', '3', '--json');
    expect(JSON.parse(gaps.text).snapshots).toBeGreaterThan(4000);
    expect((await run(db, 'nope')).code).toBe(2);
    expect((await run(db)).code).toBe(1);
  }, 120_000);
});
