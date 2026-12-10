import type { Api } from '../shared/ipc.js';
import { addTokenResponse, tokenTotals, type LocatedTokenResponse, type TokenCounts, type TokenTotals } from '../shared/tokenUsage.js';
import { h } from './dom.js';
import { dateTime, pct } from './format.js';

const fmt = new Intl.NumberFormat('ru-RU');
const amount = (value: number | null) => value === null ? '—' : fmt.format(value);
const columns = ['Вход', 'Из кеша', 'Без чтения кеша', 'Запись в кеш', 'Выход', 'Рассуждение'];

function measurements(row: TokenCounts | TokenTotals): Array<number | null> {
  const inputCovered = 'cacheMeasuredInput' in row ? row.cacheMeasuredInput : row.input;
  return [row.input, row.cached, row.cached === null ? null : inputCovered - row.cached, row.cacheWrite, row.output, row.reasoning];
}

function cells(row: TokenCounts): HTMLTableCellElement[] {
  return measurements(row).map((value) => h('td', { class: 'num' }, amount(value)));
}

function table(label: string, headers: string[], rows: HTMLTableRowElement[]): HTMLElement {
  const numeric = [...columns, 'Ответов', 'Субагентов'];
  return h('div', { class: 'table-scroll token-table', role: 'region', 'aria-label': label, tabIndex: 0 }, h('table', {},
    h('thead', {}, h('tr', {}, ...headers.map((name) => h('th', { scope: 'col', class: numeric.includes(name) ? 'num' : '' }, name)))),
    h('tbody', {}, ...rows)));
}

function principal(row: LocatedTokenResponse): string {
  if (row.agent === 'subagent') return 'Субагент ' + row.threadKey.slice(0, 8);
  return 'Основной';
}

function details(rows: LocatedTokenResponse[], options: Options): HTMLElement {
  const groups = new Map<string, { row: LocatedTokenResponse; totals: TokenTotals }>();
  for (const row of rows) {
    const group = groups.get(row.threadKey) ?? { row, totals: tokenTotals() };
    addTokenResponse(group.totals, row);
    groups.set(row.threadKey, group);
  }
  return h('section', { class: 'panel', id: 'token-details', tabIndex: -1, 'aria-labelledby': 'token-details-title' },
    h('div', { class: 'row-inline token-detail-head' }, h('h2', { id: 'token-details-title' }, 'Задача · ', options.selected?.slice(0, 8)),
      h('button', { onclick: options.close }, 'Закрыть детали')),
    h('h3', {}, 'Расход по агентам'),
    table('Расход по агентам', ['Агент', 'Ответов', ...columns], [...groups.values()]
      .sort((a, b) => a.row.agent.localeCompare(b.row.agent) || a.row.ts - b.row.ts)
      .map(({ row, totals }) => h('tr', {}, h('td', {}, principal(row)), h('td', { class: 'num' }, amount(totals.responses)), ...cells(totals)))),
    h('h3', {}, 'Ответы модели'),
    table('Ответы модели', ['Время', 'Агент', 'Клиент', 'ПК', 'Модель / режим', ...columns],
      rows.slice(0, options.responseLimit).map((row) => h('tr', {},
        h('td', {}, dateTime(row.ts)),
        h('td', {}, principal(row)),
        h('td', {}, row.client === 'desktop' ? 'Desktop' : row.client === 'cli' ? 'CLI' : '—'),
        h('td', {}, row.device ?? '—'),
        h('td', {}, [row.model, row.effort].filter(Boolean).join(' / ') || '—',
          row.source === 'legacy' ? h('small', { class: 'token-source' }, 'По счётчику') : null),
        ...cells(row)))),
    rows.length > options.responseLimit ? h('button', { dataset: { focus: 'more-responses' }, onclick: options.moreResponses },
      `Показать ещё ответы (${amount(options.responseLimit)} из ${amount(rows.length)})`) : null);
}

interface Options {
  selected: string | null;
  taskLimit: number;
  responseLimit: number;
  details: LocatedTokenResponse[];
  select: (key: string) => void;
  close: () => void;
  moreTasks: () => void;
  moreResponses: () => void;
}

export function tokenPanels(overview: Awaited<ReturnType<Api['getTokenOverview']>>, options: Options): Node[] {
  const { totals, tasks, status } = overview;
  if (!tasks.length) return [h('div', { class: 'empty' },
    status === 'waiting' || status === 'reading' ? 'Читаем журналы Codex…' :
      status === 'partial' ? 'Часть журналов пока недоступна. LimitBudget повторит чтение.' : 'Ответов Codex за выбранный период пока нет.')];
  const known = totals.cacheMeasuredInput;
  const covered = known < totals.input || totals.reasoningMeasuredOutput < totals.output || totals.cacheWriteMeasuredInput < totals.input;
  const info = [
    totals.cached !== null && known > 0 ? 'Из кеша прочитано ' + pct(100 * totals.cached / known, 1) + ' измеренного входа.' : '',
    covered ? 'Некоторые поля кеша и рассуждения доступны не для всех ответов. Суммы рассчитаны по имеющимся данным.' : '',
    totals.legacy ? `Ответов по старым накопительным счётчикам: ${amount(totals.legacy)}.` : '',
    status === 'partial' ? 'Часть журналов пока недоступна. Чтение будет повторено.' : '',
  ].filter(Boolean).join(' ');
  const [, hit, miss, write, , reasoning] = measurements(totals);
  const metrics: Array<[string, number | null, string?]> = [
    ['Вход', totals.input], ['Выход', totals.output], ['Всего токенов', totals.input + totals.output], ['Ответов', totals.responses],
    ['Из кеша', hit, 'cache'], ['Без чтения кеша', miss, 'cache'], ['Запись в кеш', write, 'cache'], ['Рассуждение', reasoning, 'reasoning'],
  ];
  const summary = h('section', { class: 'panel' },
    h('h2', {}, 'Токены за период'),
    h('div', { class: 'token-kpis' }, ...metrics.map(([name, value, style = '']) => h('div', { class: `kpi ${style}` },
      h('div', { class: 'l' }, name), h('div', { class: 'n' }, amount(value))))),
    h('p', { class: 'hint' }, 'Кеш входит во вход, рассуждение — в выход. Прочерк означает, что Codex не передал значение. Источник — журналы Codex, включая синхронизированные.'),
    info ? h('p', { class: 'hint' }, info) : null);
  const list = h('section', { class: 'panel' },
    h('h2', {}, 'Задачи и субагенты'),
    table('Задачи и субагенты', ['Первый ответ / задача', 'Ответов', 'Субагентов', ...columns],
      tasks.slice(0, options.taskLimit).map((task) => h('tr', {},
        h('td', {},
          h('button', { class: task.key === options.selected ? 'active' : '', 'aria-expanded': String(task.key === options.selected),
            'aria-controls': task.key === options.selected && options.details.length ? 'token-details' : undefined,
            dataset: { focus: `task-${task.key}` }, onclick: () => task.key === options.selected ? options.close() : options.select(task.key) },
            dateTime(task.first) + ' · ' + task.key.slice(0, 8)),
          h('small', { class: 'token-source' }, [...task.devices, ...task.models].join(' · '))),
        h('td', { class: 'num' }, amount(task.totals.responses)),
        h('td', { class: 'num' }, amount(task.agents)),
        ...cells(task.totals)))),
    tasks.length > options.taskLimit ? h('button', { dataset: { focus: 'more-tasks' }, onclick: options.moreTasks },
      `Показать ещё задачи (${amount(options.taskLimit)} из ${amount(tasks.length)})`) : null);
  return [summary, list, ...(options.details.length ? [details(options.details, options)] : [])];
}
