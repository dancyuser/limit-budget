import type { Api } from '../shared/ipc.js';
import { addTokenResponse, tokenTotals, type LocatedTokenResponse, type TokenCounts, type TokenTotals } from '../shared/tokenUsage.js';
import { h } from './dom.js';
import { dateTime, pct } from './format.js';

const fmt = new Intl.NumberFormat('ru-RU');
const amount = (value: number | null) => value === null ? '—' : fmt.format(value);
const columns = ['Вход', 'Из кеша', 'Без чтения кеша', 'Запись в кеш', 'Выход', 'Reasoning'];

function measurements(row: TokenCounts | TokenTotals): Array<number | null> {
  const inputCovered = 'cacheMeasuredInput' in row ? row.cacheMeasuredInput : row.input;
  return [row.input, row.cached, row.cached === null ? null : inputCovered - row.cached, row.cacheWrite, row.output, row.reasoning];
}

function cells(row: TokenCounts): HTMLTableCellElement[] {
  return measurements(row).map((value) => h('td', { class: 'num' }, amount(value)));
}

function table(headers: string[], rows: HTMLTableRowElement[]): HTMLElement {
  return h('div', { class: 'token-table' }, h('table', {},
    h('thead', {}, h('tr', {}, ...headers.map((name) => h('th', {}, name)))),
    h('tbody', {}, ...rows)));
}

function principal(row: LocatedTokenResponse): string {
  if (row.agent === 'subagent') return 'Субагент ' + row.threadKey.slice(0, 8);
  return 'Основной';
}

function details(rows: LocatedTokenResponse[], visible: number, more: () => void): HTMLElement {
  const groups = new Map<string, { row: LocatedTokenResponse; totals: TokenTotals }>();
  for (const row of rows) {
    const group = groups.get(row.threadKey) ?? { row, totals: tokenTotals() };
    addTokenResponse(group.totals, row);
    groups.set(row.threadKey, group);
  }
  return h('section', { class: 'panel', id: 'token-details' },
    h('h2', {}, 'Расход по агентам'),
    table(['Агент', 'Ответов', ...columns], [...groups.values()]
      .sort((a, b) => a.row.agent.localeCompare(b.row.agent) || a.row.ts - b.row.ts)
      .map(({ row, totals }) => h('tr', {}, h('td', {}, principal(row)), h('td', { class: 'num' }, amount(totals.responses)), ...cells(totals)))),
    h('h2', {}, 'Ответы модели'),
    table(['Время', 'Агент', 'Клиент', 'ПК', 'Модель / режим', ...columns],
      rows.slice(0, visible).map((row) => h('tr', {},
        h('td', {}, dateTime(row.ts)),
        h('td', {}, principal(row)),
        h('td', {}, row.client === 'desktop' ? 'Desktop' : row.client === 'cli' ? 'CLI' : '—'),
        h('td', {}, row.device ?? '—'),
        h('td', {}, [row.model, row.effort].filter(Boolean).join(' / ') || '—',
          row.source === 'legacy' ? h('small', { class: 'token-source' }, 'По счётчику') : null),
        ...cells(row)))),
    rows.length > visible ? h('button', { onclick: more }, 'Показать ещё ответы') : null);
}

interface Options {
  selected: string | null;
  taskLimit: number;
  responseLimit: number;
  details: LocatedTokenResponse[];
  select: (key: string) => void;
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
    covered ? 'Поля кеша или reasoning есть только у части ответов. Суммы показаны по доступным полям.' : '',
    totals.legacy ? `Ответов по старым накопительным счётчикам: ${amount(totals.legacy)}.` : '',
    status === 'partial' ? 'Часть журналов пока недоступна. Чтение будет повторено.' : '',
  ].filter(Boolean).join(' ');
  const metrics = [...columns, 'Всего', 'Ответов'];
  const values = [...measurements(totals), totals.input + totals.output, totals.responses];
  const summary = h('section', { class: 'panel' },
    h('h2', {}, 'Токены за период'),
    h('div', { class: 'token-kpis' }, ...metrics.map((name, i) => h('div', { class: 'kpi' },
      h('div', { class: 'l' }, name), h('div', { class: 'n' }, amount(values[i]))))),
    h('p', { class: 'hint' }, 'Кеш входит во вход, reasoning входит в выход. Источник — локальные журналы Codex.'),
    info ? h('p', { class: 'hint' }, info) : null);
  const list = h('section', { class: 'panel' },
    h('h2', {}, 'Задачи и субагенты'),
    table(['Первый ответ / задача', 'Ответов', 'Субагентов', ...columns],
      tasks.slice(0, options.taskLimit).map((task) => h('tr', {},
        h('td', {},
          h('button', { class: task.key === options.selected ? 'active' : '', onclick: () => options.select(task.key) },
            dateTime(task.first) + ' · ' + task.key.slice(0, 8)),
          h('small', { class: 'token-source' }, [...task.devices, ...task.models].join(' · '))),
        h('td', { class: 'num' }, amount(task.totals.responses)),
        h('td', { class: 'num' }, amount(task.agents)),
        ...cells(task.totals)))),
    tasks.length > options.taskLimit ? h('button', { onclick: options.moreTasks }, 'Показать ещё задачи') : null);
  return [summary, list, ...(options.details.length ? [details(options.details, options.responseLimit, options.moreResponses)] : [])];
}
