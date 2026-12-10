import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  BrowserWindow,
  Menu,
  Notification,
  Tray,
  app,
  dialog,
  ipcMain,
  nativeImage,
  powerMonitor,
  screen,
  shell,
} from 'electron';
import {
  DAY,
  FakeProvider,
  UsageSimulator,
  defaultPeakProfile,
  defaultSchedule,
  parseHm,
  zonedToMs,
  type AppMode,
  type PeriodKind,
  type PeriodMode,
  type ProviderId,
  type Schedule,
  type SignalEvent,
  type UsageProvider,
} from '@limit-budget/core';
import { CodexProvider, parseTasks } from '../providers/codex.js';
import { CodexAppServer } from '../providers/codexAppServer.js';
import { CLOUD_LAST_READ, CloudTaskPoller } from '../providers/codexCloud.js';
import { CodexTokenCollector } from '../providers/codexTokenCollector.js';
import { CodexRolloutSource } from '../providers/codexFiles.js';
import { codexRolloutFixture } from '../providers/fixtures.js';
import { Store } from '../shared/db.js';
import { daysCsv, modelActivity, modelsCsv, snapshotsCsv, tasksCsv, tokensCsv } from '../shared/export.js';
import { tokenKeyPattern } from '../shared/tokenUsage.js';
import { NetworkError } from '../shared/errors.js';
import type { SignalPayload } from '../shared/ipc.js';
import type { SoundChoice } from '../shared/settings.js';
import { UsageService, type ViewState } from '../shared/service.js';
import { LanHistory, LanSync, loadLanConfig, type LanStatus } from '../shared/lanSync.js';
import { gaugePng } from './icon.js';

const argv = process.argv;
const DEMO = argv.includes('--demo');
const SMOKE = argv.includes('--smoke');
const smokeDir = (() => {
  const i = argv.indexOf('--smoke-dir');
  return i >= 0 ? argv[i + 1] : join(process.cwd(), 'smoke');
})();
const demoSpeed = (() => {
  const i = argv.indexOf('--demo-speed');
  return i >= 0 ? Number(argv[i + 1]) : 60;
})();

app.setName('LimitBudget');
// Статичный виджет и таблицы не требуют аппаратного ускорения.
app.disableHardwareAcceleration();
app.setPath('userData', SMOKE && DEMO ? join(smokeDir, 'profile') : join(app.getPath('appData'), DEMO ? 'LimitBudget-demo' : 'LimitBudget'));
const gotLock = DEMO || app.requestSingleInstanceLock();
if (!gotLock) app.quit();

const WIDGET_W = 372;
const COMPACT_H = 36;
const preloadPath = join(__dirname, 'preload.js');
const rendererDir = join(__dirname, 'renderer');

let store: Store;
let service: UsageService;
let lan: LanSync | undefined;
let cloud: CloudTaskPoller | undefined;
let tokenCollector: CodexTokenCollector | undefined;
let widget: BrowserWindow | null = null;
let dashboard: BrowserWindow | null = null;
let tray: Tray | null = null;
let trayImageKey = '';
let trayTooltip = '';
/** Только для проверки: демо-источник отвечает «нет связи» (--smoke-offline). */
let demoOffline = false;
let logFile = '';

function log(msg: string): void {
  const line = `${new Date().toISOString()} ${msg}`;
  console.log(line);
  try {
    if (logFile) appendFileSync(logFile, line + '\n');
  } catch {
    /* журнал необязателен */
  }
}

/** Автозапуск: из установленного приложения — как есть, из исходников — через electron.exe с путём к приложению. */
function applyAutostart(openAtLogin: boolean): void {
  if (DEMO) return;
  if (app.isPackaged) app.setLoginItemSettings({ openAtLogin });
  else app.setLoginItemSettings({ openAtLogin, path: process.execPath, args: [app.getAppPath()] });
}

// --- провайдеры ----------------------------------------------------------------------------

/** Виртуальные часы демо-режима: время идёт быстрее, чтобы сигналы и графики было видно за минуту. */
function makeClock(): () => number {
  if (!DEMO) return Date.now;
  // Фиксированный будний день в рабочем блоке, чтобы демо выглядело одинаково в любой день.
  const base = zonedToMs('2026-11-03', parseHm('10:29'), 'UTC+3');
  const t0 = Date.now();
  return () => base + (Date.now() - t0) * demoSpeed;
}

function buildProviders(clock: () => number): UsageProvider[] {
  if (!DEMO) return [new CodexProvider(new CodexRolloutSource(), { account: new CodexAppServer(), now: clock })];
  const start = clock() - 14 * DAY;
  const sim = new UsageSimulator({
    start,
    weekResetsAt: zonedToMs('2026-10-26', parseHm('10:00'), 'UTC+3'),
    schedule: defaultSchedule(),
    peak: defaultPeakProfile(),
    seed: 7,
    ratePerActiveMinute: 0.4,
  });
  // История за две недели одним куском; дальше симулятор продолжает идти за виртуальными часами.
  const history = sim.advance(clock());
  const rows = history.flatMap((t) => [
    { ts: t.ts, provider: 'chatgpt' as const, window: '5h' as const, bucket: 'all' as const, usedPct: t.u5h ?? 0, resetsAt: t.r5h, source: 'demo' },
    { ts: t.ts, provider: 'chatgpt' as const, window: '7d' as const, bucket: 'all' as const, usedPct: t.u7d ?? 0, resetsAt: t.r7d, source: 'demo' },
  ]);
  for (let i = 0; i < rows.length; i += 20000) store.insertSnapshots(rows.slice(i, i + 20000));
  const demoTasks = parseTasks(codexRolloutFixture(clock()));
  demoTasks.forEach((task, i) => store.startTask({
    provider: 'chatgpt',
    surface: i === 0 ? 'codex_desktop' : 'codex_cli',
    start: task.start.getTime(),
    end: task.end?.getTime(),
    source: 'rollout',
    model: task.model,
    effort: task.effort,
  }));
  const codex = FakeProvider.simulated(sim, clock);
  const poll = codex.poll.bind(codex);
  codex.poll = async () => {
    if (demoOffline) throw new NetworkError('Codex App Server недоступен');
    return (await poll()).map((snapshot) => ({ ...snapshot, source: 'demo' }));
  };
  return [codex];
}

// --- окна ----------------------------------------------------------------------------------

function broadcast(channel: string, payload: unknown): void {
  for (const w of [widget, dashboard]) if (w && !w.isDestroyed()) w.webContents.send(channel, payload);
}

function visibleBounds(x: number, y: number, w: number, h: number): boolean {
  return screen.getAllDisplays().some((d) => {
    const a = d.workArea;
    return x + 40 >= a.x && y >= a.y && x + 40 <= a.x + a.width && y + 20 <= a.y + a.height && w > 0 && h > 0;
  });
}

function defaultWidgetPosition(w: number): { x: number; y: number } {
  const a = screen.getPrimaryDisplay().workArea;
  return { x: a.x + a.width - w - 16, y: a.y + 16 };
}

function saveWidgetBounds(): void {
  if (!widget || widget.isDestroyed()) return;
  const b = widget.getBounds();
  const displayId = screen.getDisplayMatching(b).id;
  service.updateSettings({ widget: { bounds: { x: b.x, y: b.y, displayId } } });
}

/** После смены монитора или высоты карточки возвращает виджет в видимую область. */
function keepOnScreen(): void {
  if (!widget || widget.isDestroyed()) return;
  const b = widget.getBounds();
  const a = screen.getDisplayMatching(b).workArea;
  if (!visibleBounds(b.x, b.y, b.width, b.height)) {
    const p = defaultWidgetPosition(b.width);
    widget.setPosition(p.x, p.y);
    return;
  }
  const y = Math.min(Math.max(b.y, a.y), a.y + a.height - b.height);
  if (y !== b.y) widget.setPosition(b.x, y);
}

function createWidget(): void {
  const s = service.settings.widget;
  const saved = s.bounds;
  const pos = saved && visibleBounds(saved.x, saved.y, WIDGET_W, COMPACT_H) ? { x: saved.x, y: saved.y } : defaultWidgetPosition(WIDGET_W);
  widget = new BrowserWindow({
    width: WIDGET_W,
    height: COMPACT_H,
    x: pos.x,
    y: pos.y,
    frame: false,
    transparent: true,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: s.alwaysOnTop,
    show: false,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      sandbox: true,
      autoplayPolicy: 'no-user-gesture-required',
      additionalArguments: DEMO ? ['--demo'] : [],
    },
  });
  lockDown(widget);
  if (s.alwaysOnTop) widget.setAlwaysOnTop(true, 'screen-saver');
  widget.setOpacity(s.opacity);
  if (s.clickThrough) widget.setIgnoreMouseEvents(true, { forward: true });
  void widget.loadFile(join(rendererDir, 'widget.html'));
  widget.once('ready-to-show', () => widget?.showInactive());
  widget.on('closed', () => (widget = null));
  widget.webContents.on('console-message', (e) => {
    if (e.level === 'error' || e.level === 'warning') log(`[widget:${e.level}] ${e.message}`);
  });
}

function openDashboard(tab?: string): void {
  if (dashboard && !dashboard.isDestroyed()) {
    dashboard.show();
    dashboard.focus();
    if (tab) dashboard.webContents.send('dashboard:tab', tab);
    return;
  }
  dashboard = new BrowserWindow({
    width: 1080,
    height: 760,
    minWidth: 530,
    minHeight: 420,
    title: 'Лимиты Codex',
    autoHideMenuBar: true,
    backgroundColor: '#14161b',
    webPreferences: { preload: preloadPath, contextIsolation: true, sandbox: true, additionalArguments: DEMO ? ['--demo'] : [] },
  });
  lockDown(dashboard);
  void dashboard.loadFile(join(rendererDir, 'dashboard.html'), { hash: tab ?? '' });
  dashboard.on('closed', () => (dashboard = null));
  dashboard.webContents.on('console-message', (e) => {
    if (e.level === 'error' || e.level === 'warning') log(`[dashboard:${e.level}] ${e.message}`);
  });
}

/** Окна виджета и дашборда показывают только свои файлы: любые переходы и новые окна запрещены. */
function lockDown(win: BrowserWindow): void {
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('file://')) e.preventDefault();
  });
}

// --- сигналы -------------------------------------------------------------------------------

function payloadFor(provider: ProviderId, event: SignalEvent): SignalPayload {
  const sounds = service.settings.sounds;
  return { provider, event, sound: sounds.perKind[event.kind], volume: sounds.volume, muted: sounds.muted };
}

function onSignal(provider: ProviderId, event: SignalEvent): void {
  log(`сигнал ${event.kind}: ${event.message}`);
  // Звук играет окно виджета; он звучит в любое время, включая обед и часы вне рабочих окон.
  widget?.webContents.send('signal', payloadFor(provider, event));
  if (service.settings.notifications && Notification.isSupported()) {
    new Notification({
      title: event.severity === 'exceeded' ? 'Лимит превышен' : event.severity === 'warning' ? 'Внимание: лимит' : 'Виджет лимитов',
      body: event.message,
      silent: true, // звук уже проигран виджетом
    }).show();
  }
}

// --- трей ----------------------------------------------------------------------------------

function trayColor(view: ViewState): [number, number, number] {
  const p = view.providers.find((x) => x.id === 'chatgpt');
  const b = p?.budget;
  if (!b || p?.status !== 'ok') return [140, 146, 160];
  if (b.exceeded) return [232, 80, 80];
  if (b.status === 'above') return [240, 168, 60];
  return [78, 200, 130];
}

function updateTray(view: ViewState): void {
  if (!tray) return;
  const p = view.providers.find((x) => x.id === 'chatgpt');
  const b = p?.budget;
  const week = b?.stale ? p?.tick?.u7d : b?.usedWeek ?? p?.tick?.u7d;
  const color = trayColor(view);
  const imageKey = JSON.stringify([week ?? 0, ...color]);
  if (imageKey !== trayImageKey) {
    trayImageKey = imageKey;
    tray.setImage(nativeImage.createFromBuffer(gaugePng(32, (week ?? 0) / 100, color)));
  }
  const fmt = (v: number | null | undefined) => (v === null || v === undefined ? '—' : `${Math.round(v)}%`);
  const tip =
    p?.tick
      ? `Codex · 5ч ${fmt(b?.stale ? p.tick.u5h : b?.u5hEffective ?? p.tick.u5h)} · нед ${fmt(week)}${b?.stale ? ' · последний снимок' : ` / ${fmt(b?.target)} · доступно ${fmt(b?.available)}`}${view.mode === 'vacation' ? ' · отпуск' : ''}`
      : 'Виджет лимитов';
  if (tip !== trayTooltip) {
    trayTooltip = tip;
    tray.setToolTip(tip);
  }
}

function buildTrayMenu(): Menu {
  const s = service.settings;
  return Menu.buildFromTemplate([
    { label: 'Показать / скрыть виджет', click: () => (widget?.isVisible() ? widget.hide() : widget?.showInactive()) },
    { label: 'Открыть дашборд', click: () => openDashboard() },
    { label: 'Обновить сейчас', click: () => void service.pollNow() },
    { type: 'separator' },
    {
      label: service.mode === 'vacation' ? 'Режим: Отпуск (вернуться к работе)' : 'Режим: Работа (включить отпуск)',
      click: () => {
        service.setMode(service.mode === 'vacation' ? 'work' : 'vacation');
        tray?.setContextMenu(buildTrayMenu());
      },
    },
    {
      label: 'Звуки включены',
      type: 'checkbox',
      checked: !s.sounds.muted,
      click: (i) => {
        service.updateSettings({ sounds: { muted: !i.checked } });
      },
    },
    {
      label: 'Пропускать клики через виджет',
      type: 'checkbox',
      checked: s.widget.clickThrough,
      click: (i) => {
        service.updateSettings({ widget: { clickThrough: i.checked } });
        widget?.setIgnoreMouseEvents(i.checked, { forward: true });
      },
    },
    {
      label: 'Запускать вместе с Windows',
      type: 'checkbox',
      checked: s.startWithWindows,
      click: (i) => {
        service.updateSettings({ startWithWindows: i.checked });
        applyAutostart(i.checked);
      },
    },
    { type: 'separator' },
    { label: 'Выход', click: () => app.quit() },
  ]);
}

// --- IPC -----------------------------------------------------------------------------------

function registerIpc(): void {
  ipcMain.handle('state:get', () => service.getViewState());
  ipcMain.handle('poll:refresh', () => service.pollNow());
  ipcMain.handle('settings:get', () => service.settings);
  ipcMain.handle('settings:update', (_e, patch, schedule?: Schedule) => {
    const next = service.updateSettings(patch, schedule);
    widget?.setOpacity(next.widget.opacity);
    widget?.setAlwaysOnTop(next.widget.alwaysOnTop, 'screen-saver');
    widget?.setIgnoreMouseEvents(next.widget.clickThrough, { forward: true });
    applyAutostart(next.startWithWindows);
    tray?.setContextMenu(buildTrayMenu());
    return next;
  });
  ipcMain.handle('schedule:get', () => service.schedule);
  ipcMain.handle('schedule:set', (_e, s: Schedule) => service.setSchedule(s));
  ipcMain.handle('mode:set', (_e, m: AppMode) => {
    service.setMode(m);
    tray?.setContextMenu(buildTrayMenu());
  });
  ipcMain.handle('stats:get', (_e, p: ProviderId, k: PeriodKind, m: PeriodMode) => service.getStats(p, k, m));
  ipcMain.handle('stats:period', (_e, k: PeriodKind, m: PeriodMode) => service.period(k, m));
  ipcMain.handle('tasks:get', (_e, from: number, to: number) => service.listedTasks(from, to));
  ipcMain.handle('tokens:overview', (_e, from: number, to: number) => ({
    ...service.tokenOverview(from, to), status: tokenCollector?.status ?? 'ok',
  }));
  ipcMain.handle('tokens:task', (_e, from: number, to: number, key: string) =>
    typeof key === 'string' && tokenKeyPattern.test(key) ? service.tokenResponses(from, to, key) : []);
  ipcMain.handle('notes:list', () => service.notes());
  ipcMain.handle('notes:add', (_e, text: string, p: ProviderId | null) => service.addNote(text, p));
  ipcMain.handle('notes:delete', (_e, id: number) => store.deleteNote(id));
  ipcMain.handle('anomalies:list', () => service.anomalies());
  ipcMain.handle('dashboard:open', (_e, tab?: string) => openDashboard(tab));
  ipcMain.handle('data:open', async () => {
    const error = await shell.openPath(app.getPath('userData'));
    if (error) throw new Error(error);
  });
  ipcMain.handle('sound:test', (_e, kind: string, sound: SoundChoice, volume: number) => {
    const event: SignalEvent = {
      kind: kind as SignalEvent['kind'],
      severity: kind === 'limit-exceeded' ? 'exceeded' : kind === 'over-trajectory' || kind === 'window-ends-early' || kind === 'low-available' ? 'warning' : 'quiet',
      ts: Date.now(),
      message: 'Проверка звука',
      reminder: false,
    };
    if (!widget) throw new Error('Окно виджета недоступно.');
    widget.webContents.send('signal', { provider: 'chatgpt', event, sound, volume, muted: false } satisfies SignalPayload);
  });
  ipcMain.handle('sound:pick', async () => {
    const options = { title: 'Звуковой файл', filters: [{ name: 'Звук', extensions: ['wav', 'mp3', 'ogg'] }], properties: ['openFile' as const] };
    const r = dashboard ? await dialog.showOpenDialog(dashboard, options) : await dialog.showOpenDialog(options);
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle('export:data', async (_e, p: ProviderId, what: 'snapshots' | 'days' | 'models' | 'tasks' | 'tokens', format: 'csv' | 'json', period: PeriodKind, mode: PeriodMode) => {
    const options = { title: 'Экспорт', defaultPath: `limits-codex-${what}.${format}`, filters: [{ name: format.toUpperCase(), extensions: [format] }] };
    const r = dashboard ? await dialog.showSaveDialog(dashboard, options) : await dialog.showSaveDialog(options);
    if (r.canceled || !r.filePath) return null;
    const now = Date.now();
    let text: string;
    if (what === 'snapshots') {
      const ticks = service.historyTicks(p, now - 62 * DAY, now);
      text = format === 'json' ? JSON.stringify(ticks, null, 2) : snapshotsCsv(ticks);
    } else {
      if (what === 'tokens') {
        const range = service.period(period, mode);
        const rows = service.tokenResponses(range.from, range.to);
        text = format === 'json' ? JSON.stringify(rows, null, 2) : tokensCsv(rows);
      } else if (what === 'tasks') {
        const range = service.period(period, mode);
        const tasks = service.listedTasks(range.from, range.to);
        text = format === 'json' ? JSON.stringify(tasks, null, 2) : tasksCsv(tasks);
      } else {
        const stats = service.getStats(p, period, mode);
        const data = what === 'days' ? stats.days : modelActivity(stats);
        text = format === 'json' ? JSON.stringify(data, null, 2) : what === 'days' ? daysCsv(stats) : modelsCsv(stats);
      }
    }
    writeFileSync(r.filePath, format === 'csv' ? '\uFEFF' + text : text, 'utf8');
    return r.filePath;
  });

  // Перетаскивание виджета: позицию считает main, чтобы не было дрожания при движении окна.
  let dragOrigin: { x: number; y: number } | null = null;
  ipcMain.on('widget:drag-start', () => {
    if (widget) {
      const [x, y] = widget.getPosition();
      dragOrigin = { x, y };
    }
  });
  ipcMain.on('widget:drag-move', (_e, dx: number, dy: number) => {
    if (widget && dragOrigin) widget.setPosition(Math.round(dragOrigin.x + dx), Math.round(dragOrigin.y + dy));
  });
  ipcMain.on('widget:drag-end', () => {
    dragOrigin = null;
    keepOnScreen();
    saveWidgetBounds();
  });
  ipcMain.on('widget:set-size', (_e, w: number, h: number) => {
    if (!widget) return;
    widget.setContentSize(Math.round(w), Math.max(COMPACT_H, Math.round(h)));
    keepOnScreen();
  });
  ipcMain.handle('widget:set-expanded', (_e, expanded: boolean) => {
    service.updateSettings({ widget: { expanded } });
  });
  ipcMain.on('widget:hide', () => widget?.hide());
}

// --- демо-проверка (smoke): скриншоты и ошибки консоли -------------------------------------

async function runSmoke(): Promise<void> {
  mkdirSync(smokeDir, { recursive: true });
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const report: Record<string, unknown> = { startedAt: new Date().toISOString(), steps: [] as string[] };
  const step = (s: string) => (report.steps as string[]).push(s);
  const shot = async (win: BrowserWindow | null, name: string) => {
    if (!win || win.isDestroyed()) return step(`нет окна для ${name}`);
    // Первый кадр иногда ещё не нарисован: повторяем несколько раз.
    for (let attempt = 1; attempt <= 4; attempt++) {
      try {
        // У Electron первый захват после смены вкладки может вернуть предыдущий кадр.
        await win.webContents.capturePage();
        await wait(250);
        const img = await win.webContents.capturePage();
        writeFileSync(join(smokeDir, `${name}.png`), img.toPNG());
        return step(`снимок ${name}`);
      } catch (e) {
        if (attempt === 4) return step(`снимок ${name} не удался: ${(e as Error).message}`);
        await wait(700);
      }
    }
  };
  const exec = (win: BrowserWindow | null, js: string) => win?.webContents.executeJavaScript(js) ?? Promise.resolve(null);
  const waitFor = async (win: BrowserWindow | null, selector: string, ms = 15000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (await exec(win, `!!document.querySelector(${JSON.stringify(selector)})`)) return true;
      await wait(250);
    }
    step(`не дождались ${selector}`);
    return false;
  };
  try {
    await waitFor(widget, '[data-testid=compact]');
    await wait(3500);
    await shot(widget, '01-widget-compact');
    await exec(widget, `document.querySelector('[data-testid=compact]').click()`);
    await wait(1200);
    await shot(widget, '02-widget-expanded');
    report.widgetBounds = widget?.getBounds();
    report.widgetText = await exec(widget, `document.body.innerText`);
    report.trayMenu = buildTrayMenu().items.map((i) => (i.type === 'separator' ? '—' : i.label));
    // --smoke-offline: связь пропала (как после гибернации) → виджет показывает ошибку и кнопку «Обновить»;
    // связь вернулась → нажатие кнопки снова приносит данные, ошибка и кнопка уходят.
    if (argv.includes('--smoke-offline')) {
      const snap = async () => {
        const text = String((await exec(widget, `document.body.innerText`)) ?? '');
        return { text, hasError: /не удался|Ошибка:/.test(text), refreshButtons: await exec(widget, `document.querySelectorAll('[data-testid=refresh]').length`) };
      };
      demoOffline = true;
      await service.pollOnce();
      await wait(800);
      await shot(widget, '07-offline');
      const offline = await snap();
      if (!offline.hasError || !offline.refreshButtons) throw new Error('Виджет не показал сбой опроса');
      report.offline = offline;
      demoOffline = false;
      await exec(widget, `document.querySelector('.notice [data-testid=refresh]').click()`);
      for (let i = 0; i < 20 && (await snap()).hasError; i++) await wait(300);
      await wait(500);
      await shot(widget, '08-after-refresh');
      const recovered = await snap();
      if (recovered.hasError) throw new Error('Данные не обновились после восстановления связи');
      report.afterRefresh = recovered;
    }
    const tokenTime = service.getViewState().now - 60_000;
    const baseResponse = { rootKey: 'a'.repeat(64), turnKey: null, model: 'codex-demo', effort: 'high', source: 'record' as const,
      input: 250_000_000, cached: 220_000_000, cacheWrite: 0, output: 300_000, reasoning: 120_000, ts: tokenTime };
    store.tokens.ingest([
      { ...baseResponse, key: 'b'.repeat(64), threadKey: 'c'.repeat(64), client: 'desktop', agent: 'main' },
      { ...baseResponse, key: 'd'.repeat(64), threadKey: 'e'.repeat(64), client: 'cli', agent: 'subagent', cacheWrite: null },
      ...Array.from({ length: 45 }, (_, i) => ({ ...baseResponse, key: i.toString(16).padStart(64, 'f'),
        threadKey: 'c'.repeat(64), client: 'desktop' as const, agent: 'main' as const, input: 1_000_000, cached: 800_000 })),
    ], 'smoke', 'smoke-v1');
    openDashboard();
    for (const tab of ['overview', 'models', 'tokens', 'heatmap', 'journal', 'settings']) {
      if (!(await waitFor(dashboard, `[data-tab=${tab}]`))) throw new Error(`Не открылась вкладка ${tab}`);
      await exec(dashboard, `document.querySelector('[data-tab=${tab}]').click()`);
      if (!(await waitFor(dashboard, `[data-tab=${tab}].active`))) throw new Error(`Не выбрана вкладка ${tab}`);
      const ready = tab === 'tokens' ? 'main .token-panels > :is(.panel, div.empty)' : 'main .panel';
      if (!(await waitFor(dashboard, ready))) throw new Error(`Не загрузились данные вкладки ${tab}`);
      if (tab === 'models') {
        const tasks = String(await exec(dashboard, 'document.querySelector("main").innerText'));
        if (!tasks.includes('ChatGPT Desktop') || !tasks.includes('Codex CLI')) throw new Error('В таблице не видны оба клиента Codex');
      }
      if (tab === 'tokens') {
        const task = 'main button[data-focus^="task-"]';
        if (!(await waitFor(dashboard, task))) throw new Error('В сводке нет тестовой задачи');
        await exec(dashboard, `document.querySelector(${JSON.stringify(task)}).click()`);
        if (!(await waitFor(dashboard, '#token-details:focus')) ||
          !(await exec(dashboard, 'document.querySelector("#token-details").innerText.includes("Субагент")'))) {
          throw new Error('Детали задачи или фокус недоступны');
        }
        if (!(await exec(dashboard, `(() => {
          const area = document.querySelector('main').getBoundingClientRect();
          const close = document.querySelector('#token-details button').getBoundingClientRect();
          return close.top >= area.top && close.bottom <= area.bottom;
        })()`))) throw new Error('Кнопка закрытия длинных деталей вне видимой области');
        await exec(dashboard, 'document.querySelector("#token-details button").click()');
        if (!(await waitFor(dashboard, `${task}:focus[aria-expanded=false]`))) throw new Error('Фокус не вернулся к закрытой задаче');
        step('детали задачи, субагент и возврат фокуса');
      }
      if (tab === 'journal') {
        await exec(dashboard, `(() => { const field = document.querySelector('.note-input'); field.focus(); field.value = 'QA draft'; field.dispatchEvent(new Event('input')); })()`);
        service.refresh();
        await wait(250);
        if (!(await exec(dashboard, `document.querySelector('.note-input:focus')?.value === 'QA draft'`))) throw new Error('Обновление сбросило черновик');
        await exec(dashboard, 'document.querySelector("main form").requestSubmit()');
        if (!(await waitFor(dashboard, '.note-item .note-text'))) throw new Error('Пометка не добавилась');
        await exec(dashboard, 'document.querySelector(".note-item button").click()');
        if (!(await waitFor(dashboard, '.note-item button.danger'))) throw new Error('Удаление не требует подтверждения');
        await exec(dashboard, 'document.querySelector(".note-item button.danger").click()');
        if (!(await waitFor(dashboard, 'main .status.success')) || service.notes().length) throw new Error('Пометка не удалилась');
        step('черновик журнала, добавление и подтверждение удаления');
      }
      await shot(dashboard, `03-dashboard-${tab}`);
    }
    dashboard?.setContentSize(854, 620);
    await exec(dashboard, 'document.querySelector("[data-tab=tokens]").click()');
    if (!(await waitFor(dashboard, 'main .token-table')) ||
      !(await exec(dashboard, `(() => {
        const region = document.querySelector('main .token-table');
        return region.scrollWidth <= region.clientWidth + 1;
      })()`))) throw new Error('Таблица задач не помещается в среднем окне');
    await shot(dashboard, '04-medium-tokens');
    const before = service.settings;
    await exec(dashboard, 'document.querySelector("[data-tab=settings]").click()');
    if (!(await waitFor(dashboard, 'main .settings-table'))) throw new Error('Настройки не загрузились');
    await exec(dashboard, `(() => { const sound = document.querySelector('.settings-table select'); sound.value = 'tick'; sound.closest('tr').querySelector('[aria-label^="Прослушать"]').click(); })()`);
    await wait(200);
    if (service.settings !== before) throw new Error('Предпрослушивание изменило настройки');
    await exec(dashboard, 'document.querySelector("#settings-field-5").value = "invalid/tz"; document.querySelector("[data-testid=save]").click()');
    if (!(await waitFor(dashboard, 'main .status.error')) || service.settings !== before) throw new Error('Неверный пояс записал настройки');
    await exec(dashboard, 'document.querySelector("#settings-field-5").value = "UTC+3"; document.querySelector("[data-testid=save]").click()');
    if (!(await waitFor(dashboard, 'main .status.success'))) throw new Error('Успешное сохранение не подтверждено');
    step('проверка звука без записи, проверка и сохранение настроек');
    dashboard?.setContentSize(530, 620);
    for (const tab of ['overview', 'models', 'tokens', 'heatmap', 'journal', 'settings']) {
      await exec(dashboard, `document.querySelector('[data-tab=${tab}]').click()`);
      const ready = tab === 'tokens' ? 'main .token-panels > .panel' : 'main .panel';
      if (!(await waitFor(dashboard, ready))) throw new Error(`Не загрузилась узкая вкладка ${tab}`);
      if (!(await exec(dashboard, 'document.documentElement.scrollWidth <= innerWidth && document.querySelector("main").scrollWidth <= document.querySelector("main").clientWidth + 1'))) {
        throw new Error(`Вкладка ${tab} прокручивает всё окно по горизонтали`);
      }
      if (tab === 'tokens') await shot(dashboard, '04-narrow-tokens');
    }
    step('шесть вкладок в узком окне');
    // Сигнал: звук играет в окне виджета; проверяем, что весь путь проходит без исключений.
    onSignal('chatgpt', { kind: 'limit-exceeded', severity: 'exceeded', ts: Date.now(), message: 'Проверка (smoke)', reminder: false });
    await wait(800);
    report.audio = await exec(widget, `window.__lastSound || null`);
    report.state = service.getViewState().providers.map((p) => ({ id: p.id, status: p.status, tick: p.tick, available: p.budget?.available, target: p.budget?.target }));
    report.ok = true;
  } catch (e) {
    report.ok = false;
    report.error = (e as Error).message;
  }
  writeFileSync(join(smokeDir, 'report.json'), JSON.stringify(report, null, 2));
  app.exit(report.ok ? 0 : 1);
}

// --- запуск --------------------------------------------------------------------------------

app.on('second-instance', () => widget?.showInactive());

app.on('window-all-closed', () => {
  /* живём в трее */
});

void app.whenReady().then(async () => {
  if (!gotLock) return;
  const dataDir = app.getPath('userData');
  mkdirSync(dataDir, { recursive: true });
  logFile = join(dataDir, 'widget.log');
  const dbPath = join(dataDir, DEMO ? 'demo.sqlite' : 'usage.sqlite');
  if (DEMO) for (const f of [dbPath, dbPath + '-wal', dbPath + '-shm']) if (existsSync(f)) rmSync(f);
  store = new Store(dbPath);
  const clock = makeClock();
  let history: LanHistory | undefined;
  let lanError: LanStatus | undefined;
  if (!DEMO) {
    cloud = new CloudTaskPoller(store, () => service.refresh());
    tokenCollector = new CodexTokenCollector(store.tokens, () => service.refresh());
    try {
      const config = loadLanConfig(dataDir);
      if (config) {
        history = new LanHistory(store, config);
        lan = new LanSync(history, () => service.refresh());
      }
    } catch (e) {
      const error = (e as Error).message;
      log(error);
      lanError = { label: 'Этот ПК', peerLabel: 'Второй ПК', lastSync: null, error };
    }
  }
  service = new UsageService({
    store,
    providers: buildProviders(clock),
    clock,
    history,
    lanStatus: () => lan?.status ?? lanError,
    cloudStatus: () => cloud && { lastRead: Number(store.getMeta(CLOUD_LAST_READ)) || null, failed: cloud.failed },
  });
  if (DEMO) service.updateSettings({ signals: { reminderMinutes: 0 } });

  service.on('state', (view) => {
    broadcast('state', view);
    updateTray(view);
  });
  service.on('signal', ({ provider, event }) => onSignal(provider, event));
  service.on('log', log);
  service.on('anomaly', (a) => log(`возможное изменение лимитов: ${a.note}`));

  registerIpc();
  createWidget();
  screen.on('display-removed', keepOnScreen);
  screen.on('display-metrics-changed', keepOnScreen);

  tray = new Tray(nativeImage.createFromBuffer(gaugePng(32, 0, [140, 146, 160])));
  tray.setContextMenu(buildTrayMenu());
  tray.on('click', () => (widget?.isVisible() ? widget.hide() : widget?.showInactive()));
  updateTray(service.getViewState());

  if (DEMO) {
    // В демо опрос идёт раз в секунду реального времени = минута виртуального.
    setInterval(() => void service.pollOnce(), 1000);
    if (SMOKE) void runSmoke();
    return;
  }

  applyAutostart(service.settings.startWithWindows);
  powerMonitor.on('resume', () => {
    log('компьютер проснулся: обновляю данные Codex');
    // Сеть поднимается не мгновенно: если за 3 секунды её нет, дальше работают повторы сервиса.
    setTimeout(() => void service.pollNow(), 3000);
  });
  powerMonitor.on('unlock-screen', () => {
    const p = service.getViewState().providers.find((x) => x.id === 'chatgpt');
    if (p?.enabled && p.status !== 'ok') void service.pollNow();
  });
  service.start();
  lan?.start();
  cloud?.start();
  tokenCollector?.start();
});

app.on('before-quit', () => {
  tokenCollector?.close();
  cloud?.close();
  lan?.close();
  service?.stop();
  try {
    store?.close();
  } catch {
    /* уже закрыта */
  }
});

