import {
  PERIOD_LABELS,
  SIGNAL_KINDS,
  SIGNAL_META,
  parseFixedOffset,
  type PeriodKind,
  type PeriodMode,
  type ProviderId,
  type Schedule,
  type SignalKind,
  type UsageStats,
} from '@limit-budget/core';
import type { StoredAnomaly, StoredNote } from '../shared/db.js';
import type { ViewState } from '../shared/service.js';
import type { AppSettings, SoundId } from '../shared/settings.js';
import type { ListedTask } from '../shared/tasks.js';
import { barChart, heatColor } from './charts.js';
import { clear, h } from './dom.js';
import { WEEKDAYS, dateTime, hours, pct, signed } from './format.js';
import { tokenPanels } from './tokenPanels.js';

const api = window.api;
const root = document.getElementById('root')!;

type Tab = 'overview' | 'models' | 'tokens' | 'heatmap' | 'journal' | 'settings';
const TABS: Array<[Tab, string]> = [
  ['overview', 'Обзор'],
  ['models', 'Задачи'],
  ['tokens', 'Токены'],
  ['heatmap', 'Карта'],
  ['journal', 'Журнал'],
  ['settings', 'Настройки'],
];

const ui = {
  tab: (location.hash.slice(1) as Tab) || ('overview' as Tab),
  provider: 'chatgpt' as ProviderId,
  kind: 'week' as PeriodKind,
  mode: 'rolling' as PeriodMode,
  heat: 'pct7dPerHour' as 'pct7dPerHour' | 'pct5hPerHour' | 'minutes',
  taskSource: 'all' as 'all' | 'local' | 'cloud',
  tokenKey: null as string | null,
  tokenTaskLimit: 20,
  tokenResponseLimit: 40,
};
if (!TABS.some(([t]) => t === ui.tab)) ui.tab = 'overview';

let view: ViewState | null = null;
let settings: AppSettings;
let schedule: Schedule;
let stats: UsageStats | null = null;
let tokenRange: Awaited<ReturnType<typeof api.getPeriod>> | null = null;
let tasks: ListedTask[] = [];
let notes: StoredNote[] = [];
let anomalies: StoredAnomaly[] = [];
let renderRevision = 0;
let refreshing: Promise<void> | null = null;
let dirty = false;
let pendingUpdate = false;
let noteDraft = '';

const main = h('main', { id: 'dashboard-content', tabIndex: -1 });
const header = h('header');
const feedback = h('div', { class: 'status', role: 'status' });
root.append(h('div', { class: 'dash' }, h('a', { href: '#dashboard-content', class: 'skip-link', onclick: (event: MouseEvent) => {
  event.preventDefault();
  main.focus();
} }, 'Перейти к содержимому'), header, main));

const tabButtons = TABS.map(([tab, label]) => h('button', { dataset: { tab }, title: tab === 'heatmap' ? 'Карта по дням и часам' : undefined,
  onclick: () => go(tab) }, label));
const modeButtons = (['work', 'vacation'] as const).map((mode) => h('button', {
  onclick: () => void api.setMode(mode).catch((error) => showFeedback(statusMessage(error), 'error')),
}, mode === 'work' ? 'Работа' : 'Отпуск'));
header.append(h('h1', {}, 'Лимиты Codex'), h('nav', { class: 'tabs', 'aria-label': 'Разделы' }, ...tabButtons), h('span', { class: 'spacer' }),
  h('div', { class: 'seg', role: 'group', 'aria-label': 'Режим работы' }, ...modeButtons));

function statusMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': (\w+Error: )?/, '');
}

function showFeedback(message: string, style = ''): void {
  feedback.className = `status ${style}`;
  feedback.textContent = message;
}

function exportButton(label: string, target: Parameters<typeof api.exportData>[1], format: 'csv' | 'json'): HTMLButtonElement {
  const button = h('button', {}, label);
  button.onclick = async () => {
    button.disabled = true;
    showFeedback('');
    try {
      const path = await api.exportData(ui.provider, target, format, ui.kind, ui.mode);
      if (path) showFeedback(`Файл сохранён: ${path.split(/[\\/]/).at(-1)}`, 'success');
    } catch (error) {
      showFeedback(`Экспорт не удался. ${statusMessage(error)}`, 'error');
    } finally {
      button.disabled = false;
      if (button.isConnected && document.activeElement === document.body) button.focus({ preventScroll: true });
    }
  };
  return button;
}

function seg<T extends string>(items: Array<[T, string]>, value: T, onPick: (v: T) => void, testid?: string): HTMLElement {
  return h(
    'div',
    { class: 'seg', role: 'group', dataset: testid ? { testid } : {} },
    ...items.map(([v, label]) => h('button', { class: v === value ? 'active' : '', 'aria-pressed': String(v === value),
      dataset: { focus: label }, onclick: () => { if (v !== value) onPick(v); } }, label)),
  );
}

function renderHeader(): void {
  const current = view?.mode ?? 'work';
  for (const button of tabButtons) {
    const active = button.dataset.tab === ui.tab;
    button.classList.toggle('active', active);
    if (active) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  modeButtons.forEach((button, i) => {
    const active = current === (i ? 'vacation' : 'work');
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  });
}

function go(t: Tab): void {
  if (t === ui.tab) return;
  ui.tab = t;
  location.hash = t;
  renderRevision++;
  showFeedback('');
  renderHeader();
  main.replaceChildren(h('p', { class: 'empty', role: 'status' }, 'Загрузка…'), feedback);
  main.scrollTop = 0;
  void refresh();
}

async function readCurrentTab(): Promise<void> {
  const { tab, kind, mode, provider } = ui;
  const stale = () => tab !== ui.tab || kind !== ui.kind || mode !== ui.mode || provider !== ui.provider;
  const [current, prefs, calendar, usage, range, savedNotes, savedAnomalies] = await Promise.all([
    view ?? api.getState(),
    tab === 'overview' || tab === 'settings' ? api.getSettings() : settings,
    tab === 'overview' || tab === 'settings' ? api.getSchedule() : schedule,
    tab === 'overview' || tab === 'models' || tab === 'heatmap' ? api.getStats(provider, kind, mode) : null,
    tab === 'tokens' ? api.getPeriod(kind, mode) : null,
    tab === 'journal' ? api.listNotes() : null,
    tab === 'journal' ? api.listAnomalies() : null,
  ]);
  if (stale()) return;
  if (tab === 'models' && usage) {
    const rows = await api.getTasks(usage.from, usage.to);
    if (stale()) return;
    tasks = rows;
  }
  view ??= current;
  settings = prefs;
  schedule = calendar;
  stats = usage;
  tokenRange = range;
  if (savedNotes) notes = savedNotes;
  if (savedAnomalies) anomalies = savedAnomalies;
  await render();
}

function refresh(): Promise<void> {
  pendingUpdate = false;
  dirty = true;
  if (refreshing) return refreshing;
  refreshing = (async () => {
    while (dirty) {
      dirty = false;
      try { await readCurrentTab(); }
      catch (error) { if (!dirty) throw error; }
    }
  })().catch(() => {
    main.replaceChildren(h('p', { class: 'empty', role: 'status' }, 'Не удалось загрузить данные.'),
      h('button', { onclick: () => void refresh() }, 'Повторить'), feedback);
  }).finally(() => { refreshing = null; });
  return refreshing;
}

async function render(): Promise<void> {
  const revision = ++renderRevision;
  const scrollTop = main.scrollTop;
  pendingUpdate = false;
  const active = document.activeElement instanceof HTMLElement && main.contains(document.activeElement) ? document.activeElement.dataset.focus : undefined;
  renderHeader();
  clear(main);
  main.append(feedback);
  if (ui.tab === 'overview') main.append(...overview());
  if (ui.tab === 'models') main.append(...models());
  if (ui.tab === 'tokens') {
    const range = tokenRange;
    if (!range) return;
    const exchange = exchangeStatus();
    if (exchange) main.append(exchange);
    main.append(h('div', { class: 'row-inline token-toolbar' },
      seg(Object.entries(PERIOD_LABELS) as Array<[PeriodKind, string]>, ui.kind, (kind) => {
        ui.kind = kind;
        ui.tokenKey = null;
        ui.tokenTaskLimit = 20;
        void refresh();
      }),
      seg([['rolling', 'Скользящее окно'], ['calendar', 'Календарный период']], ui.mode, (mode) => {
        ui.mode = mode;
        ui.tokenKey = null;
        void refresh();
      }),
      exportButton('Экспорт ответов CSV', 'tokens', 'csv')));
    const content = h('div', { class: 'token-panels', 'aria-busy': 'true' }, h('p', { class: 'empty', role: 'status' }, 'Загрузка…'));
    main.append(content);
    try {
      const [overview, details] = await Promise.all([
        api.getTokenOverview(range.from, range.to),
        ui.tokenKey ? api.getTokenTask(range.from, range.to, ui.tokenKey) : Promise.resolve([]),
      ]);
      if (revision !== renderRevision) return;
      clear(content);
      content.append(...tokenPanels(overview, {
        selected: ui.tokenKey, taskLimit: ui.tokenTaskLimit, responseLimit: ui.tokenResponseLimit, details,
        select: (key) => {
          ui.tokenKey = key;
          ui.tokenResponseLimit = 40;
          void render().then(() => {
            const panel = document.getElementById('token-details');
            panel?.scrollIntoView({ block: 'start' });
            panel?.focus({ preventScroll: true });
          });
        },
        close: () => {
          const key = ui.tokenKey;
          ui.tokenKey = null;
          void render().then(() => main.querySelector<HTMLElement>(`[data-focus="task-${CSS.escape(key ?? '')}"]`)?.focus());
        },
        moreTasks: () => { ui.tokenTaskLimit += 20; void render(); },
        moreResponses: () => { ui.tokenResponseLimit += 40; void render(); },
      }));
    } catch {
      if (revision === renderRevision) content.replaceChildren(h('p', { class: 'empty', role: 'status' }, 'Не удалось прочитать статистику токенов.'),
        h('button', { onclick: () => void refresh() }, 'Повторить'));
    } finally {
      content.setAttribute('aria-busy', 'false');
    }
  }
  if (ui.tab === 'heatmap') main.append(...heatmap());
  if (ui.tab === 'journal') main.append(...journal());
  if (ui.tab === 'settings') main.append(...settingsTab());
  for (const table of main.querySelectorAll('table')) {
    table.querySelectorAll('thead th').forEach((cell) => cell.setAttribute('scope', 'col'));
    if (table.parentElement?.classList.contains('table-scroll')) continue;
    const label = table.closest('.panel')?.querySelector('h2')?.textContent ?? 'Таблица';
    const region = h('div', { class: 'table-scroll', role: 'region', 'aria-label': label, tabIndex: 0 });
    table.replaceWith(region);
    region.append(table);
  }
  main.scrollTop = scrollTop;
  if (active && document.activeElement === document.body) {
    main.querySelector<HTMLElement>(`[data-focus="${CSS.escape(active)}"]`)?.focus({ preventScroll: true });
  }
}

// --- Обзор ---------------------------------------------------------------------------------

function kpi(label: string, value: string, cls = ''): HTMLElement {
  return h('div', { class: 'kpi' }, h('div', { class: 'l' }, label), h('div', { class: `n ${cls}` }, value));
}

function exchangeStatus(): HTMLElement | null {
  const lan = view?.lan;
  if (!lan) return null;
  const last = lan.lastSync === null ? '' : ' · последний обмен ' + dateTime(lan.lastSync);
  const synced = !lan.error && lan.lastSync !== null && view!.now - lan.lastSync <= 120_000;
  const status = lan.error ?? (lan.lastSync === null
    ? 'Ожидание второго ПК'
    : synced ? 'История синхронизирована' : 'Второй ПК давно не отвечал');
  return h('div', { class: `notice ${synced ? 'synced' : !lan.error && lan.lastSync === null ? 'neutral' : ''}` }, lan.label + ' ↔ ' + lan.peerLabel + ' · ' + status + last);
}

function overview(): Node[] {
  if (!stats || !view || !settings) return [h('div', { class: 'empty' }, 'Загрузка…')];
  const s = stats;
  // Допустимый расход за рабочий час: недельная цель, делённая на все взвешенные часы недели по расписанию.
  const weekHours = schedule.blocks.reduce((a, b) => {
    const [sh, sm] = b.start.split(':').map(Number);
    const [eh, em] = b.end.split(':').map(Number);
    return a + ((eh * 60 + em - (sh * 60 + sm)) / 60) * b.weight;
  }, 0);
  const pace = weekHours > 0 ? (100 * (1 - settings.reserve)) / weekHours : 0;
  const days = s.days.filter((d) => d.workHours > 0 || d.gain7d > 0 || d.gain5h > 0);
  const toolbar = h(
    'div',
    { class: 'toolbar' },
    seg(
      (Object.keys(PERIOD_LABELS) as PeriodKind[]).map((k) => [k, PERIOD_LABELS[k]] as [PeriodKind, string]),
      ui.kind,
      (k) => {
        ui.kind = k;
        void refresh();
      },
      'period',
    ),
    seg(
      [
        ['rolling', 'Скользящее окно'],
        ['calendar', 'Календарный период'],
      ],
      ui.mode,
      (m) => {
        ui.mode = m;
        void refresh();
      },
    ),
    h('span', { class: 'spacer' }),
    exportButton('Снимки CSV за 62 дня', 'snapshots', 'csv'),
    exportButton('Дни CSV', 'days', 'csv'),
    exportButton('Активность JSON', 'models', 'json'),
  );
  const t = s.timeLeft;
  const kpis = h(
    'div',
    { class: 'kpis' },
    kpi('Прирост недели', `${s.totals.gain7d.toFixed(1)} п.п.`),
    kpi('Прирост 5ч', `${s.totals.gain5h.toFixed(1)} п.п.`),
    kpi('Пик 5ч-окна', pct(s.totals.peak5h)),
    kpi('Окон открыто', String(s.totals.windows)),
    kpi('Время работы', hours(s.totals.workMinutes / 60)),
    kpi('Остаток времени', t.hoursLeft === null ? '—' : t.notEnough ? `${hours(t.hoursLeft)} · не хватит` : hours(t.hoursLeft), t.notEnough ? 'bad' : ''),
  );
  const note = view.mode === 'vacation' ? h('div', { class: 'notice' }, 'Сейчас режим «Отпуск»: статистика копится с пометкой, цели и сигналы выключены.') : null;

  const chart7 = h(
    'div',
    { class: 'panel' },
    h('h2', {}, 'Недельный процент по дням'),
    h('p', { class: 'hint' }, 'Оранжевая черта — допустимый расход за день: рабочие часы × недельная цель ÷ часы недели.'),
    barChart(days.map((d) => ({ label: d.date.slice(5), value: d.gain7d, marker: pace * d.workHours, muted: d.vacation })), { unit: ' п.п.' }),
  );
  const chart5 = h('div', { class: 'panel' }, h('h2', {}, '5-часовой процент по дням'), barChart(days.map((d) => ({ label: d.date.slice(5), value: d.gain5h, muted: d.vacation })), { color: '#b78cf0', unit: ' п.п.' }));
  const dev = h(
    'div',
    { class: 'panel' },
    h('h2', {}, 'Отклонение от цели T(t) на конец дня'),
    h('p', { class: 'hint' }, 'Выше нуля — расход выше траектории, ниже — есть запас.'),
    barChart(days.filter((d) => d.deviationEnd !== null).map((d) => ({ label: d.date.slice(5), value: d.deviationEnd!, muted: d.vacation })), { color: '#4ec882', negativeColor: '#4ec882', unit: ' п.п.' }),
  );

  const blocks = h(
    'div',
    { class: 'panel' },
    h('h2', {}, 'Блоки: «доступно сейчас» и отклонение'),
    s.blocks.length
      ? h(
          'table',
          {},
          h('thead', {}, h('tr', {}, ...['Дата', 'Блок', 'Доступно: начало → конец', 'Отклонение: начало → конец', 'Прирост 5ч', 'Прирост нед.'].map((x, i) => h('th', { class: i > 1 ? 'num' : '' }, x)))),
          h(
            'tbody',
            {},
            ...s.blocks.slice(-40).reverse().map((b) =>
              h(
                'tr',
                {},
                h('td', {}, b.date),
                h('td', {}, b.index === 0 ? 'утро' : 'вечер'),
                h('td', { class: 'num' }, `${pct(b.availableStart)} → ${pct(b.availableEnd)}`),
                h('td', { class: 'num' }, `${signed(b.deviationStart)} → ${signed(b.deviationEnd)}`),
                h('td', { class: 'num' }, b.gain5h.toFixed(1)),
                h('td', { class: 'num' }, b.gain7d.toFixed(2)),
              ),
            ),
          ),
        )
      : h('div', { class: 'empty' }, 'За период ещё не было блоков с данными.'),
  );

  const split = s.peakSplit;
  const regimeRow = (name: string, r: typeof split.peak) =>
    h('tr', {}, h('td', {}, name), h('td', { class: 'num' }, hours(r.hours)), h('td', { class: 'num' }, r.d5h.toFixed(1)), h('td', { class: 'num' }, r.d7d.toFixed(2)), h('td', { class: 'num' }, r.pct5hPerHour === null ? '—' : r.pct5hPerHour.toFixed(1)), h('td', { class: 'num' }, r.pct7dPerHour === null ? '—' : r.pct7dPerHour.toFixed(2)), h('td', { class: 'num' }, r.k === null ? '—' : `${r.k.toFixed(3)} (${r.samples})`));
  const peak = h(
    'div',
    { class: 'panel' },
    h('h2', {}, 'Пиковые и непиковые часы'),
    h('p', { class: 'hint' }, `Профиль пика: ${settings.peak.start}–${settings.peak.end} ${settings.peak.tz}${settings.peak.enabled ? '' : ' (выключен)'}. k — медиана отношения недельного прироста к 5-часовому, в скобках число пар.`),
    h(
      'table',
      {},
      h('thead', {}, h('tr', {}, ...['Часы', 'Работа', 'Δ 5ч', 'Δ нед.', '5ч на час', 'нед. на час', 'k'].map((x, i) => h('th', { class: i ? 'num' : '' }, x)))),
      h('tbody', {}, regimeRow('Пик', split.peak), regimeRow('Вне пика', split.offpeak)),
    ),
  );
  const exchange = exchangeStatus();
  return [...(exchange ? [exchange] : []), ...(note ? [note] : []), toolbar, kpis, chart7, chart5, dev, blocks, peak];
}

// --- Модели и режимы -----------------------------------------------------------------------

function models(): Node[] {
  if (!stats) return [h('div', { class: 'empty' }, 'Загрузка…')];
  const rows = stats.models;
  const showDevice = !!view?.lan;
  const exchange = exchangeStatus();
  const cloud = view?.cloud;
  const cloudRead = cloud?.lastRead ? dateTime(cloud.lastRead) : null;
  const cloudMessage = cloud?.failed
    ? (cloudRead ? `Codex Cloud недоступен. Показаны сохранённые задачи. Последний опрос ${cloudRead}.` : 'Codex Cloud недоступен. Проверьте вход в Codex CLI.')
    : cloud && !cloudRead ? 'Получаем задачи Codex Cloud…' : null;
  const cloudStatuses = new Map([
    ['ready', 'Готова'], ['running', 'Выполняется'], ['queued', 'В очереди'],
    ['pending', 'Ожидает'], ['failed', 'Ошибка'], ['cancelled', 'Отменена'], ['canceled', 'Отменена'],
    ['unknown', 'Неизвестен'],
  ]);
  const listed = tasks.filter((task) => ui.taskSource === 'all' ||
    (ui.taskSource === 'cloud' ? task.source === 'cloud' : task.source !== 'cloud'));
  const surfaces: Record<string, string> = {
    codex_desktop: 'ChatGPT Desktop',
    codex_cli: 'Codex CLI',
    codex_local: 'Codex · клиент неизвестен',
  };
  const toolbar = h(
    'div',
    { class: 'toolbar' },
    seg(
      (Object.keys(PERIOD_LABELS) as PeriodKind[]).map((k) => [k, PERIOD_LABELS[k]] as [PeriodKind, string]),
      ui.kind,
      (k) => {
        ui.kind = k;
        void refresh();
      },
    ),
    seg(
      [
        ['rolling', 'Скользящее окно'],
        ['calendar', 'Календарный период'],
      ],
      ui.mode,
      (m) => {
        ui.mode = m;
        void refresh();
      },
    ),
  );
  const table = rows.length
    ? h(
        'table',
        {},
        h('thead', {}, h('tr', {}, showDevice ? h('th', {}, 'Устройство') : null, ...['Клиент', 'Модель', 'Режим', 'Задач', 'Время задач'].map((x, i) => h('th', { class: i > 2 ? 'num' : '' }, x)))),
        h(
          'tbody',
          {},
          ...rows.map((r) =>
            h(
              'tr',
              {},
              showDevice ? h('td', {}, r.device ?? '—') : null,
              h('td', {}, surfaces[r.surface ?? ''] ?? '—'),
              h('td', {}, r.model === 'unknown' ? 'не определена' : r.model),
              h('td', {}, r.effort ?? '—'),
              h('td', { class: 'num' }, String(r.taskCount)),
              h('td', { class: 'num' }, hours(r.taskMinutes / 60)),
            ),
          ),
        ),
      )
    : h('div', { class: 'empty' }, 'Данных за период нет.');
  return [
    ...(exchange ? [exchange] : []),
    toolbar,
    h(
      'div',
      { class: 'panel' },
      h('h2', {}, showDevice ? 'Завершённые задачи по устройствам' : 'Завершённые задачи на этом устройстве'),
      h('p', { class: 'hint' }, 'Источник — недавние локальные журналы Codex. Размер списания в процентах доступен на уровне аккаунта.'),
      table,
    ),
    h('div', { class: 'panel' },
      h('div', { class: 'row-inline' },
        h('h2', {}, 'Последние задачи'),
        exportButton('Экспорт задач CSV', 'tasks', 'csv')),
      seg([['all', 'Все'], ['local', 'Локальные'], ['cloud', 'Облачные']], ui.taskSource, (source) => {
        ui.taskSource = source;
        void render();
      }),
      cloudMessage ? h('p', { class: 'hint' }, cloudMessage) : null,
      listed.length ? h('table', {},
        h('thead', {}, h('tr', {}, ...['Начало', 'Конец / обновление', ...(showDevice ? ['Устройство'] : []), 'Клиент', 'Модель', 'Режим / статус'].map((label) => h('th', {}, label)))),
        h('tbody', {}, ...listed.slice(-30).reverse().map((t) => {
          const isCloud = t.source === 'cloud';
          return h('tr', {},
            h('td', {}, isCloud ? '—' : dateTime(t.start)),
            h('td', {}, isCloud ? dateTime(t.updatedAt) : t.end === null ? '—' : dateTime(t.end)),
            showDevice ? h('td', {}, isCloud ? '—' : t.device ?? '—') : null,
            h('td', {}, isCloud ? 'Codex Cloud' : surfaces[t.surface ?? ''] ?? '—'),
            h('td', {}, isCloud ? '—' : t.model ?? '—'),
            h('td', {}, isCloud ? cloudStatuses.get(t.status) ?? t.status : t.effort ?? '—'));
        }))) : h('div', { class: 'empty' }, 'Задач за выбранный период нет.'),
    ),
  ];
}

// --- Карта ---------------------------------------------------------------------------------

function heatmap(): Node[] {
  if (!stats) return [h('div', { class: 'empty' }, 'Загрузка…')];
  const st = stats;
  const cells = new Map(st.heatmap.map((c) => [`${c.weekday}-${c.hour}`, c]));
  const val = (c?: (typeof st.heatmap)[number]) => (c ? (ui.heat === 'minutes' ? c.minutes : (c[ui.heat] ?? null)) : null);
  const all = st.heatmap.map((c) => val(c)).filter((v): v is number => v !== null && v > 0);
  const max = Math.max(1e-9, ...all);
  const grid = h('div', { class: 'heat' }, h('span'), ...Array.from({ length: 24 }, (_, i) => h('span', { class: 'h' }, String(i))));
  for (let wd = 1; wd <= 7; wd++) {
    grid.append(h('span', { class: 'd' }, WEEKDAYS[wd - 1]));
    for (let hr = 0; hr < 24; hr++) {
      const c = cells.get(`${wd}-${hr}`);
      const v = val(c);
      const cell = h('span', { class: 'c', style: v ? `background:${heatColor(v / max)}` : '' }, v ? (v >= 10 ? v.toFixed(0) : v.toFixed(1)) : '');
      cell.title = c ? `${WEEKDAYS[wd - 1]} ${hr}:00 — работа ${c.minutes.toFixed(0)} мин, Δ5ч ${c.d5h.toFixed(1)}, Δнед ${c.d7d.toFixed(2)}` : `${WEEKDAYS[wd - 1]} ${hr}:00 — данных нет`;
      grid.append(cell);
    }
  }
  return [
    h(
      'div',
      { class: 'toolbar' },
      seg(
        [
          ['pct7dPerHour', 'Недельный % на час'],
          ['pct5hPerHour', '5-часовой % на час'],
          ['minutes', 'Минуты работы'],
        ],
        ui.heat,
        (v) => {
          ui.heat = v;
          void render();
        },
      ),
      seg(
        (Object.keys(PERIOD_LABELS) as PeriodKind[]).map((k) => [k, PERIOD_LABELS[k]] as [PeriodKind, string]),
        ui.kind,
        (k) => {
          ui.kind = k;
          void refresh();
        },
      ),
    ),
    h(
      'div',
      { class: 'panel' },
      h('h2', {}, 'Эффективность по часам'),
      h('p', { class: 'hint' }, 'Процент на час работы в корзине «день недели × час» (часы в поясе расписания). Ячейки с работой меньше 10 минут не показываются. Тёплые цвета — тяжёлые часы.'),
      h('div', { class: 'heat-scroll', role: 'region', 'aria-label': 'Карта по дням недели и часам', tabIndex: 0 }, grid),
      h('div', { class: 'legend' }, h('span', {}, h('i', { style: `background:${heatColor(0)}` }), 'мало'), h('span', {}, h('i', { style: `background:${heatColor(0.5)}` }), 'средне'), h('span', {}, h('i', { style: `background:${heatColor(1)}` }), 'много')),
    ),
  ];
}

// --- Журнал --------------------------------------------------------------------------------

function journal(): Node[] {
  const input = h('input', { value: noteDraft, placeholder: 'Например, сменил рабочий график', class: 'note-input',
    'aria-label': 'Текст пометки', dataset: { focus: 'note' }, oninput: () => { noteDraft = input.value; submit.disabled = !noteDraft.trim(); } });
  const submit = h('button', { class: 'primary', type: 'submit', disabled: !noteDraft.trim() }, 'Добавить');
  const add = async () => {
    const text = input.value.trim();
    if (!text || submit.disabled) return;
    submit.disabled = true;
    input.readOnly = true;
    try {
      await api.addNote(text, ui.provider);
      noteDraft = '';
      input.value = '';
      if (ui.tab === 'journal') await refresh();
      showFeedback('Пометка добавлена.', 'success');
    } catch (error) {
      showFeedback(`Пометку не удалось добавить. ${statusMessage(error)}`, 'error');
    } finally {
      submit.disabled = !noteDraft.trim();
      input.readOnly = false;
    }
  };
  return [
    h(
      'div',
      { class: 'panel' },
      h('h2', {}, 'Возможные изменения лимитов'),
      h('p', { class: 'hint' }, 'Без токенов нельзя отличить тяжёлые запросы от изменения лимита, поэтому это «возможное изменение», а не подтверждённое. Ручные пометки ниже объясняют скачки, не связанные с вашим поведением.'),
      anomalies.length
        ? h(
            'div',
            {},
            ...anomalies.map((a) => h('div', { class: 'note-item' }, h('span', { class: 'when' }, dateTime(a.ts)), h('span', {}, `${a.window} · ${a.kind} · ×${a.ratio.toFixed(2)} — ${a.note ?? ''}`))),
          )
        : h('div', { class: 'empty' }, 'Пока не обнаружено.'),
    ),
    h(
      'div',
      { class: 'panel' },
      h('h2', {}, 'Пометки'),
      h('form', { class: 'row-inline', style: 'margin-bottom:8px', onsubmit: (event: SubmitEvent) => { event.preventDefault(); void add(); } }, input, submit),
      notes.length
        ? h(
            'div',
            {},
            ...notes.map((n) =>
              h(
                'div',
                { class: 'note-item' },
                h('span', { class: 'when' }, dateTime(n.ts)),
                h('span', { class: 'note-text' }, n.text),
                h('button', { title: 'Удалить пометку', 'aria-label': `Удалить пометку от ${dateTime(n.ts)}`, onclick: (event: MouseEvent) => {
                  const button = event.currentTarget as HTMLButtonElement;
                  const cancel = h('button', { onclick: () => { cancel.remove(); confirm.remove(); button.hidden = false; button.focus(); } }, 'Отмена');
                  const confirm = h('button', { class: 'danger', onclick: async () => {
                    confirm.disabled = true;
                    try {
                      await api.deleteNote(n.id);
                      if (ui.tab === 'journal') await refresh();
                      showFeedback('Пометка удалена.', 'success');
                    } catch (error) {
                      showFeedback(`Пометку не удалось удалить. ${statusMessage(error)}`, 'error');
                      confirm.disabled = false;
                    }
                  } }, 'Удалить');
                  button.hidden = true;
                  button.after(confirm, cancel);
                  cancel.focus();
                } }, '✕'),
              ),
            ),
          )
        : h('div', { class: 'empty' }, 'Пометок нет.'),
    ),
  ];
}

// --- Настройки -----------------------------------------------------------------------------

const SOUND_LABELS: Record<SoundId, string> = {
  warning: 'Предупреждение (два тона вниз)',
  exceeded: 'Превышение (резкие чередующиеся)',
  soft: 'Тихий звонок',
  tick: 'Короткий щелчок',
  change: 'Арпеджио вверх',
  none: 'Без звука',
};

function settingsTab(): Node[] {
  if (!settings) return [h('div', { class: 'empty' }, 'Загрузка…')];
  const s = structuredClone(settings);
  const sched = structuredClone(schedule);

  const num = (value: number | null, step = '1', min?: string, max?: string) => h('input', { type: 'number', value: value === null ? '' : String(value), step, min, max, style: 'width:90px' });
  const reserve = num(Number((s.reserve * 100).toFixed(6)), 'any', '0', '50');
  const dev = num(s.deviationPct, 'any', '0', '50');
  const low = num(s.lowAvailablePct, 'any', '0', '50');
  const manualK = num(s.manualK, 'any', '0');
  const poll = num(s.pollIntervalSec, '1', '15');
  const pause = num(s.pauseThresholdMin, '1', '1');
  const retention = num(s.rawRetentionDays, '1', '7');
  const check = (v: boolean) => h('input', { type: 'checkbox', checked: v });
  const peakOn = check(s.peak.enabled);
  const peakStart = h('input', { type: 'time', value: s.peak.start });
  const peakEnd = h('input', { type: 'time', value: s.peak.end, 'aria-label': 'Окончание пиковых часов' });
  const tz = h('input', { value: sched.tz, style: 'width:120px' });
  const notif = check(s.notifications);
  const autostart = check(s.startWithWindows);
  const volume = h('input', { type: 'range', min: '0', max: '1', step: '0.05', value: String(s.sounds.volume) });
  const muted = check(s.sounds.muted);
  const remind = num(s.signals.reminderMinutes, '1', '0');
  const rearm = num(s.signals.rearmMinutes, '1', '0');
  const opacity = h('input', { type: 'range', min: '0.4', max: '1', step: '0.02', value: String(s.widget.opacity) });
  const clickThrough = check(s.widget.clickThrough);

  // расписание: два блока в день
  const days = Array.from({ length: 7 }, (_, i) => {
    const wd = i + 1;
    const blocks = sched.blocks.filter((b) => b.weekday === wd).sort((a, b) => (a.start < b.start ? -1 : 1));
    const day = {
      wd,
      on: check(blocks.length > 0),
      b: [0, 1].map((k) => ({
        on: check(blocks.length === 0 || !!blocks[k]),
        start: h('input', { type: 'time', value: blocks[k]?.start ?? (k === 0 ? '10:00' : '15:00'), 'aria-label': `${WEEKDAYS[i]}: начало блока ${k + 1}` }),
        end: h('input', { type: 'time', value: blocks[k]?.end ?? (k === 0 ? '14:00' : '19:00'), 'aria-label': `${WEEKDAYS[i]}: конец блока ${k + 1}` }),
        weight: h('input', { type: 'number', step: 'any', min: '0', value: String(blocks[k]?.weight ?? 1), style: 'width:65px', 'aria-label': `${WEEKDAYS[i]}: вес блока ${k + 1}` }),
      })),
      extra: blocks.slice(2),
    };
    const sync = () => day.b.forEach((b) => {
      b.on.disabled = !day.on.checked;
      b.start.disabled = b.end.disabled = b.weight.disabled = !day.on.checked || !b.on.checked;
    });
    day.on.onchange = sync;
    day.b.forEach((b, k) => {
      b.on.setAttribute('aria-label', `${WEEKDAYS[i]}: учитывать блок ${k + 1}`);
      b.on.onchange = sync;
    });
    sync();
    return day;
  });
  const scheduleTable = h(
    'table',
    {},
    h('thead', {}, h('tr', {}, h('th', {}, 'День'), h('th', {}, 'Утро (с — по, вес)'), h('th', {}, 'Вечер (с — по, вес)'))),
    h('tbody', {}, ...days.map((d) => h('tr', {}, h('th', { scope: 'row' }, h('label', { class: 'row-inline' }, d.on, WEEKDAYS[d.wd - 1]),
      d.extra.length ? h('span', { class: 'small' }, `Ещё блоков: ${d.extra.length}`) : null),
      ...d.b.map((b) => h('td', {}, h('div', { class: 'row-inline' }, b.on, b.start, '—', b.end, b.weight)))))),
  );
  // исключения
  const exList = h('div');
  const drawEx = () => {
    clear(exList);
    sched.exceptions.sort((a, b) => (a.date < b.date ? -1 : 1));
    if (!sched.exceptions.length) exList.append(h('div', { class: 'empty' }, 'Исключений нет.'));
    sched.exceptions.forEach((e, i) =>
      exList.append(h('div', { class: 'row-inline' }, `${e.date} — ${e.type === 'off' ? 'выходной' : 'рабочий день'}`, h('button', { 'aria-label': `Удалить исключение ${e.date}`, onclick: () => (sched.exceptions.splice(i, 1), drawEx()) }, '✕'))),
    );
  };
  drawEx();
  const exDate = h('input', { type: 'date', 'aria-label': 'Дата исключения' });
  const exType = h('select', { 'aria-label': 'Тип исключения' }, h('option', { value: 'off' }, 'выходной'), h('option', { value: 'work' }, 'рабочий день'));

  // сигналы и звуки
  const sigRows = SIGNAL_KINDS.map((k: SignalKind) => {
    const on = check(s.signals.enabled[k]);
    on.setAttribute('aria-label', `Включить сигнал: ${SIGNAL_META[k].label}`);
    const sel = h('select', { 'aria-label': `Звук: ${SIGNAL_META[k].label}` }, ...(Object.keys(SOUND_LABELS) as SoundId[]).map((id) => h('option', { value: id, selected: s.sounds.perKind[k].sound === id }, SOUND_LABELS[id])));
    const file = h('span', { class: 'small' }, s.sounds.perKind[k].file ?? '');
    const state = { file: s.sounds.perKind[k].file as string | undefined };
    const pick = h('button', { onclick: async () => {
      try {
        const f = await api.pickSoundFile();
        if (f) {
          state.file = f;
          file.textContent = f;
        }
      } catch (error) { showFeedback(statusMessage(error), 'error'); }
    } }, 'Свой файл…');
    const reset = h('button', { onclick: () => ((state.file = undefined), (file.textContent = '')) }, 'Сбросить');
    const test = h('button', { 'aria-label': `Прослушать сигнал: ${SIGNAL_META[k].label}`, onclick: () => {
      void api.testSound(k, { sound: sel.value as SoundId, file: state.file }, Number(volume.value))
        .catch((error) => showFeedback(statusMessage(error), 'error'));
    } }, 'Прослушать');
    return { k, on, sel, state, row: h('tr', {}, h('td', {}, on), h('td', {}, `${SIGNAL_META[k].label}`, h('div', { class: 'small' }, { exceeded: 'превышение', warning: 'предупреждение', quiet: 'тихий', info: 'информация' }[SIGNAL_META[k].severity])), h('td', {}, sel), h('td', {}, h('div', { class: 'row-inline' }, pick, reset, test), file)) };
  });

  const save = h('button', { class: 'primary', dataset: { testid: 'save' } }, 'Сохранить настройки');
  const status = h('span', { class: 'status', role: 'status' });
  let saving = false;
  const doSave = async () => {
    for (const input of main.querySelectorAll<HTMLInputElement>('input[type=number], input[type=time]')) {
      if (input.disabled) continue;
      if (!input.reportValidity() || input !== manualK && input.value === '') {
        input.focus();
        throw new Error('Проверьте выделенное поле.');
      }
    }
    const zone = tz.value.trim();
    try {
      const fixed = parseFixedOffset(zone);
      if (fixed === null) new Intl.DateTimeFormat('ru-RU', { timeZone: zone });
      else if (Math.abs(fixed) >= 24 * 60) throw new Error();
    } catch {
      tz.focus();
      throw new Error('Укажите часовой пояс в формате UTC+3 или Europe/Moscow.');
    }
    const blocks = days.flatMap((d) => {
      if (!d.on.checked) return [];
      const blocks = d.b.filter((b) => b.on.checked).map((b) => {
        if (b.end.value <= b.start.value) {
          b.end.focus();
          throw new Error(`${WEEKDAYS[d.wd - 1]}: конец рабочего блока должен быть позже начала.`);
        }
        return { weekday: d.wd, start: b.start.value, end: b.end.value, weight: Number(b.weight.value) };
      });
      const ordered = [...blocks, ...d.extra].sort((a, b) => a.start.localeCompare(b.start));
      if (ordered.some((block, i) => i > 0 && block.start < ordered[i - 1].end)) {
        throw new Error(`${WEEKDAYS[d.wd - 1]}: рабочие блоки пересекаются.`);
      }
      return ordered;
    });
    const perKind: Record<string, { sound: SoundId; file?: string }> = {};
    const enabled: Record<string, boolean> = {};
    for (const r of sigRows) {
      perKind[r.k] = { sound: r.sel.value as SoundId, file: r.state.file };
      enabled[r.k] = r.on.checked;
    }
    const kVal = manualK.value.trim();
    settings = await api.updateSettings({
      reserve: Number(reserve.value) / 100,
      deviationPct: Number(dev.value),
      lowAvailablePct: Number(low.value),
      manualK: kVal === '' ? null : Number(kVal),
      pollIntervalSec: Number(poll.value),
      pauseThresholdMin: Number(pause.value),
      rawRetentionDays: Number(retention.value),
      peak: { enabled: peakOn.checked, start: peakStart.value, end: peakEnd.value },
      notifications: notif.checked,
      startWithWindows: autostart.checked,
      sounds: { volume: Number(volume.value), muted: muted.checked, perKind },
      signals: { enabled, reminderMinutes: Number(remind.value), rearmMinutes: Number(rearm.value) },
      widget: { opacity: Number(opacity.value), clickThrough: clickThrough.checked },
    }, { tz: zone, blocks, exceptions: sched.exceptions });
    schedule = { tz: zone, blocks, exceptions: sched.exceptions };
    status.className = 'status success';
    status.textContent = 'Настройки сохранены.';
  };
  save.addEventListener('click', () => {
    if (saving) return;
    saving = true;
    save.disabled = true;
    status.className = 'status';
    status.textContent = 'Сохраняем…';
    void doSave().catch((err) => {
      status.className = 'status error';
      status.textContent = `Настройки не сохранены. ${statusMessage(err)}`;
    }).finally(() => {
      saving = false;
      save.disabled = false;
    });
  });

  let field = 0;
  const f = (label: string, ...ctl: Array<Node | string>) => {
    const id = `settings-field-${++field}`;
    if (ctl[0] instanceof HTMLElement) ctl[0].id = id;
    return [h('label', { htmlFor: id }, label), h('div', { class: 'row-inline' }, ...ctl)];
  };
  return [
    h('div', { class: 'panel' }, h('h2', {}, 'Бюджет'), h('div', { class: 'form-grid' },
      ...f('Резерв недельного лимита, %', reserve, h('span', { class: 'small' }, 'всегда включён')),
      ...f('Порог отклонения δ, п.п.', dev),
      ...f('«Доступно сейчас» ниже, п.п.', low, h('span', { class: 'small' }, 'предупреждение')),
      ...f('k вручную (нед. на 1% окна)', manualK, h('span', { class: 'small' }, 'используется, пока не накоплены данные; пусто — только по окну')),
      ...f('Часовой пояс расписания', tz, h('span', { class: 'small' }, 'например UTC+3')),
    )),
    h('div', { class: 'panel' }, h('h2', {}, 'Расписание'), h('p', { class: 'hint' }, 'Рабочие окна, по которым строится недельная траектория; выходные не входят в бюджет. Утро и вечер по умолчанию равны по весу.'), scheduleTable,
      h('h2', { style: 'margin-top:12px' }, 'Исключения'), exList,
      h('div', { class: 'row-inline', style: 'margin-top:6px' }, exDate, exType, h('button', { onclick: () => { if (exDate.value) { sched.exceptions = sched.exceptions.filter((e) => e.date !== exDate.value); sched.exceptions.push({ date: exDate.value, type: exType.value as 'off' | 'work' }); drawEx(); } } }, 'Добавить'))),
    h('div', { class: 'panel' }, h('h2', {}, 'Пиковые часы'), h('div', { class: 'form-grid' },
      ...f('Учитывать пик', peakOn),
      ...f(`Пик в поясе ${s.peak.tz}`, peakStart, '—', peakEnd, h('span', { class: 'small' }, 'пересчёт в ваш пояс и переход на зимнее время — автоматически')),
    )),
    h('div', { class: 'panel' }, h('h2', {}, 'Сигналы и звуки'), h('p', { class: 'hint' }, 'Звуки звучат в любое время, включая обед и часы вне рабочих окон. Каждый сигнал срабатывает один раз за пересечение порога; в режиме «Отпуск» и при устаревших данных сигналов нет.'),
      h('table', { class: 'settings-table' }, h('thead', {}, h('tr', {}, h('th', {}, 'Вкл.'), h('th', {}, 'Событие'), h('th', {}, 'Звук'), h('th', {}, 'Файл'))), h('tbody', {}, ...sigRows.map((r) => r.row))),
      h('div', { class: 'form-grid', style: 'margin-top:10px' },
        ...f('Громкость', volume), ...f('Без звука', muted), ...f('Напоминание, мин (0 — нет)', remind), ...f('Повторное взведение, мин', rearm), ...f('Системные уведомления Windows', notif))),
    h('div', { class: 'panel' }, h('h2', {}, 'Данные Codex'), h('div', { class: 'form-grid' },
      ...f('Опрос, сек', poll, h('span', { class: 'small' }, 'пока процент растёт, вдвое чаще')),
      ...f('Склейка пауз, мин', pause, h('span', { class: 'small' }, 'интервалы роста процента')),
      ...f('Хранить сырую активность, дн.', retention, h('span', { class: 'small' }, 'снимки и дневные агрегаты — бессрочно')),
    )),
    h('div', { class: 'panel' }, h('h2', {}, 'Виджет'), h('div', { class: 'form-grid' },
      ...f('Прозрачность', opacity), ...f('Пропускать клики', clickThrough), ...f('Запускать вместе с Windows', autostart),
      ...f('Данные программы', h('button', { dataset: { testid: 'open-data' }, onclick: () => void api.openDataFolder().catch((error) => showFeedback(statusMessage(error), 'error')) }, 'Открыть папку данных'), h('span', { class: 'small' }, 'настройки и история')))),
    h('div', { class: 'row-inline' }, save, status),
  ];
}

// --- запуск --------------------------------------------------------------------------------

api.onState((s) => {
  view = s;
  renderHeader();
  if (ui.tab === 'settings') return;
  if (main.contains(document.activeElement) && document.activeElement !== main) pendingUpdate = true;
  else void refresh();
});
main.addEventListener('focusout', () => queueMicrotask(() => {
  if (pendingUpdate && !main.contains(document.activeElement) && ui.tab !== 'settings') {
    pendingUpdate = false;
    if (!refreshing) void refresh();
  }
}));
function navigate(target: string): void {
  const tab = target as Tab;
  if (tab !== ui.tab && TABS.some(([id]) => id === tab)) go(tab);
}
window.addEventListener('hashchange', () => navigate(location.hash.slice(1)));
api.onTab((target) => navigate(target));
void refresh();
