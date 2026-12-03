import { describe, expect, it } from 'vitest';
import {
  CodexProvider,
  StaticRolloutSource,
  latestRateLimits,
  parseRateLimitsLine,
  parseTasks,
} from '../src/providers/codex.js';
import { codexRolloutFixture } from '../src/providers/fixtures.js';
import { parseAccountRateLimits } from '../src/providers/codexAppServer.js';
import { AuthRequiredError, NetworkError, ShapeError } from '../src/shared/errors.js';

const NOW = Date.parse('2026-11-03T09:00:00Z');

describe('квота аккаунта через Codex App Server', () => {
  const weekly = { usedPercent: 24, windowDurationMins: 10080, resetsAt: NOW / 1000 + 86_400 };
  const short = { usedPercent: 15, windowDurationMins: 300, resetsAt: null };
  const result = {
    rateLimits: { limitId: 'premium', primary: short, secondary: null },
    rateLimitsByLimitId: { codex: { primary: weekly, secondary: short } },
  };

  it('использует основное окно и определяет его тип по длительности', () => {
    expect(parseAccountRateLimits(result)).toEqual([
      { window: '7d', bucket: 'all', usedPct: 24, resetsAt: new Date(NOW + 86_400_000) },
      { window: '5h', bucket: 'all', usedPct: 15, resetsAt: null },
    ]);
  });

  it('принимает старую форму с одним окном, отклоняет другую корзину и неподдерживаемую длительность', () => {
    expect(parseAccountRateLimits({ rateLimits: { limitId: 'codex', primary: null, secondary: weekly } })).toHaveLength(1);
    expect(() => parseAccountRateLimits({ rateLimits: result.rateLimits })).toThrow(ShapeError);
    expect(() => parseAccountRateLimits({ rateLimits: { primary: { ...short, windowDurationMins: 30 } } })).toThrow(ShapeError);
  });

  it('обновляет процент аккаунта при отсутствии новых локальных записей', async () => {
    let quota = 24;
    const provider = new CodexProvider(new StaticRolloutSource(() => []), {
      account: { read: async () => parseAccountRateLimits({ rateLimits: { primary: { ...weekly, usedPercent: quota } } }) },
      now: () => NOW,
    });
    expect(await provider.poll()).toMatchObject([{ usedPct: 24, source: 'codex-account' }]);
    quota = 29;
    expect(await provider.poll()).toMatchObject([{ usedPct: 29, source: 'codex-account' }]);
  });

  it('при сбое берёт датированный журнал, а потерю авторизации сообщает отдельно', async () => {
    const rollouts = new StaticRolloutSource(() => codexRolloutFixture(NOW));
    const remoteError = new NetworkError('offline');
    let error = remoteError as Error;
    const provider = new CodexProvider(rollouts, { account: { read: async () => { throw error; } }, now: () => NOW });
    expect(await provider.poll()).toMatchObject([{ source: 'codex-rollout', observedAt: NOW - 20 * 60_000 }, { source: 'codex-rollout' }]);
    error = new AuthRequiredError();
    await expect(provider.poll()).rejects.toBe(error);
  });
});

describe('Codex: контрактные тесты на обезличенных фикстурах rollout', () => {
  const lines = codexRolloutFixture(NOW);

  it('находит последние rate_limits и различает окна по длине', async () => {
    const p = new CodexProvider(new StaticRolloutSource(() => lines), { now: () => NOW });
    const snaps = await p.poll();
    expect(snaps.find((s) => s.window === '5h')?.usedPct).toBe(31);
    expect(snaps.find((s) => s.window === '7d')?.usedPct).toBe(29);
    expect(p.capabilities.surfaces).toEqual(['codex_local']);
  });

  it('без 5-часового окна (тариф Pro) отдаёт только недельное', async () => {
    const weeklyOnly = JSON.stringify({
      timestamp: new Date(NOW).toISOString(),
      type: 'event_msg',
      payload: { type: 'token_count', rate_limits: { secondary: { used_percent: 12, window_minutes: 10080, resets_in_seconds: 86_400 } } },
    });
    const snaps = await new CodexProvider(new StaticRolloutSource(() => [weeklyOnly]), { now: () => NOW }).poll();
    expect(snaps).toHaveLength(1);
    expect(snaps[0].window).toBe('7d');
    expect(snaps[0].resetsAt?.getTime()).toBe(NOW + 86_400_000);
  });

  it('если записей rate_limits нет, адаптер сообщает об этом', async () => {
    await expect(new CodexProvider(new StaticRolloutSource(() => ['{"type":"noise"}', 'не json']), { now: () => NOW }).poll()).rejects.toBeInstanceOf(ShapeError);
  });

  it('форма реальных логов: последняя запись с limit_id и окнами null пропускается, берётся ближайшая с окнами', async () => {
    // Обезличенная запись из отчёта шага 0 на машине пользователя (limit_id = premium, окон нет)
    const real = JSON.stringify({
      timestamp: new Date(NOW).toISOString(),
      ordinal: 27,
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: { total_token_usage: {}, last_token_usage: {}, model_context_window: 475000 },
        rate_limits: {
          limit_id: 'premium',
          limit_name: null,
          primary: null,
          secondary: null,
          credits: { has_credits: false, unlimited: false, balance: '0' },
          individual_limit: null,
          spend_control_reached: null,
          plan_type: 'plus',
          rate_limit_reached_type: null,
        },
      },
    });
    const parsed = parseRateLimitsLine(real)!;
    expect(parsed.limitId).toBe('premium');
    expect(parsed.plan).toBe('plus');
    expect(parsed.primary).toBeNull();
    const withWindows = lines.filter((l) => l.includes('used_percent'));
    const snaps = await new CodexProvider(new StaticRolloutSource(() => [...withWindows, real]), { now: () => NOW }).poll();
    expect(snaps.find((s) => s.window === '7d')?.usedPct).toBe(29);
  });

  // Образец настоящей записи (значения со спайка 2026-10-31): основная корзина codex, 5ч 50%, неделя 100%.
  const rl = (ts: number, limitId: string | null, primary: [number, number] | null, secondary: [number, number] | null) =>
    JSON.stringify({
      timestamp: new Date(ts).toISOString(),
      type: 'event_msg',
      payload: {
        type: 'token_count',
        rate_limits: {
          ...(limitId ? { limit_id: limitId } : {}),
          plan_type: 'plus',
          primary: primary && { used_percent: primary[0], window_minutes: 300, resets_at: primary[1] / 1000 },
          secondary: secondary && { used_percent: secondary[0], window_minutes: 10080, resets_at: secondary[1] / 1000 },
        },
      },
    });
  const H = 3_600_000;

  it('запись сохраняет наблюдавшееся значение и время, даже если окно уже истекло', async () => {
    // Запись сделана в 15:07, 5-часовое окно сбросилось в 17:15, спрашиваем в 19:46; недельное окно ещё идёт
    const rec = rl(NOW, 'codex', [50, NOW + 2 * H], [100, NOW + 5 * 24 * H]);
    const later = NOW + 4.6 * H;
    const snaps = await new CodexProvider(new StaticRolloutSource(() => [rec]), { now: () => later }).poll();
    const h5 = snaps.find((s) => s.window === '5h')!;
    expect(h5.usedPct).toBe(50);
    expect(h5.resetsAt?.getTime()).toBe(NOW + 2 * H);
    expect(h5.observedAt).toBe(NOW);
    const d7 = snaps.find((s) => s.window === '7d')!;
    expect(d7.usedPct).toBe(100);
    expect(d7.resetsAt?.getTime()).toBe(NOW + 5 * 24 * H);
  });

  it('после истечения недели журнал сохраняет фактический снимок', async () => {
    const rec = rl(NOW, 'codex', [10, NOW + 3 * H], [80, NOW + 24 * H]);
    const later = NOW + 24 * H + 3 * 24 * H; // через 3 суток после сброса
    const d7 = (await new CodexProvider(new StaticRolloutSource(() => [rec]), { now: () => later }).poll()).find((s) => s.window === '7d')!;
    expect(d7.usedPct).toBe(80);
    expect(d7.resetsAt?.getTime()).toBe(NOW + 24 * H);
  });

  it('до сброса значения берутся как есть', async () => {
    const rec = rl(NOW, 'codex', [50, NOW + 2 * H], [100, NOW + 5 * 24 * H]);
    const snaps = await new CodexProvider(new StaticRolloutSource(() => [rec]), { now: () => NOW + 1 * H }).poll();
    expect(snaps.find((s) => s.window === '5h')?.usedPct).toBe(50);
  });

  it('выбирается самая свежая запись основной корзины, даже если она не последняя в потоке строк', () => {
    const old = rl(NOW - 3 * H, 'codex', [20, NOW], [60, NOW + 5 * 24 * H]);
    const fresh = rl(NOW, 'codex', [50, NOW + 2 * H], [70, NOW + 5 * 24 * H]);
    // два параллельных сеанса: свежая запись лежит в более раннем файле
    expect(latestRateLimits([fresh, old])?.primary?.usedPct).toBe(50);
    expect(latestRateLimits([old, fresh])?.primary?.usedPct).toBe(50);
  });

  it('основная корзина важнее чужой: premium с окнами не подменяет codex', () => {
    const main = rl(NOW - 6 * H, 'codex', [40, NOW], [90, NOW + 5 * 24 * H]);
    const other = rl(NOW, 'premium', [5, NOW + 4 * H], [5, NOW + 6 * 24 * H]);
    expect(latestRateLimits([main, other])?.limitId).toBe('codex');
    expect(latestRateLimits([other])).toBeNull();
    // старые логи без limit_id считаются основной корзиной
    expect(latestRateLimits([rl(NOW, null, [1, NOW + H], null)])?.primary?.usedPct).toBe(1);
  });

  it('парсер строки устойчив к мусору', () => {
    expect(parseRateLimitsLine('')).toBeNull();
    expect(parseRateLimitsLine('[]')).toBeNull();
    expect(latestRateLimits(['x', '{}'])).toBeNull();
  });

  it('задачи берутся от task_started до task_complete с моделью и режимом из turn_context', () => {
    const tasks = parseTasks(lines);
    expect(tasks).toHaveLength(2);
    expect(tasks[0]).toMatchObject({ model: 'gpt-5-codex', effort: 'medium', source: 'rollout' });
    expect(tasks[1].effort).toBe('high');
    expect(tasks[0].end!.getTime()).toBeGreaterThan(tasks[0].start.getTime());
  });

  it('привязывает модель по turn_id при пересечении задач и различает CLI и Desktop', () => {
    const line = (type: string, payload: object, offset: number) => JSON.stringify({
      type, payload, timestamp: new Date(NOW + offset * 1000).toISOString(),
    });
    const turns = [
      line('event_msg', { type: 'task_started', turn_id: 'a' }, 0),
      line('turn_context', { turn_id: 'a', model: 'gpt-a' }, 0),
      line('event_msg', { type: 'task_started', turn_id: 'b' }, 1),
      line('turn_context', { turn_id: 'b', model: 'gpt-b' }, 1),
      line('event_msg', { type: 'task_complete', turn_id: 'a' }, 2),
      line('event_msg', { type: 'task_complete', turn_id: 'b' }, 3),
    ];
    expect(parseTasks([line('session_meta', { source: 'cli' }, 0), ...turns])).toMatchObject([
      { model: 'gpt-a', surface: 'codex_cli' },
      { model: 'gpt-b', surface: 'codex_cli' },
    ]);
    expect(parseTasks([line('session_meta', { originator: 'Codex Desktop' }, 0), ...turns])[0].surface).toBe('codex_desktop');
  });

  it('в фикстурах нет текстов разговоров и реальных путей', () => {
    const blob = lines.join('\n');
    expect(blob).not.toMatch(/[A-Za-z]:\\|\/Users\/|\/home\//);
    expect(blob).toContain('[текст не сохраняется]');
  });
});
