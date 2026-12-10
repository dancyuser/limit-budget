import type {
  AppMode,
  PeriodKind,
  PeriodMode,
  ProviderId,
  Schedule,
  SignalEvent,
  UsageStats,
} from '@limit-budget/core';
import type { StoredAnomaly, StoredNote } from './db.js';
import type { ViewState } from './service.js';
import type { AppSettings, SoundChoice } from './settings.js';
import type { ListedTask } from './tasks.js';
import type { LocatedTokenResponse, TokenOverview } from './tokenUsage.js';
import type { TokenCollectorStatus } from '../providers/codexTokenCollector.js';

export interface SignalPayload {
  provider: ProviderId;
  event: SignalEvent;
  sound: SoundChoice;
  volume: number;
  muted: boolean;
}

/** Интерфейс, который preload отдаёт страницам виджета и дашборда. */
export interface Api {
  getState(): Promise<ViewState>;
  /** Опросить Codex сейчас. */
  refresh(): Promise<void>;
  onState(cb: (s: ViewState) => void): () => void;
  onSignal(cb: (s: SignalPayload) => void): () => void;
  /** Главное окно просит открыть вкладку, например `settings`. */
  onTab(cb: (target: string) => void): () => void;
  getSettings(): Promise<AppSettings>;
  updateSettings(patch: unknown, schedule?: Schedule): Promise<AppSettings>;
  getSchedule(): Promise<Schedule>;
  setSchedule(s: Schedule): Promise<void>;
  setMode(mode: AppMode): Promise<void>;
  getStats(provider: ProviderId, kind: PeriodKind, mode: PeriodMode): Promise<UsageStats>;
  getPeriod(kind: PeriodKind, mode: PeriodMode): Promise<{ from: number; to: number }>;
  getTasks(from: number, to: number): Promise<ListedTask[]>;
  getTokenOverview(from: number, to: number): Promise<TokenOverview & { status: TokenCollectorStatus }>;
  getTokenTask(from: number, to: number, task: string): Promise<LocatedTokenResponse[]>;
  listNotes(): Promise<StoredNote[]>;
  addNote(text: string, provider: ProviderId | null): Promise<void>;
  deleteNote(id: number): Promise<void>;
  listAnomalies(): Promise<StoredAnomaly[]>;
  openDashboard(tab?: string): Promise<void>;
  /** Открыть в проводнике папку с настройками и базой. */
  openDataFolder(): Promise<void>;
  testSound(kind: string, sound: SoundChoice, volume: number): Promise<void>;
  exportData(provider: ProviderId, what: 'snapshots' | 'days' | 'models' | 'tasks' | 'tokens', format: 'csv' | 'json', period: PeriodKind, mode: PeriodMode): Promise<string | null>;
  pickSoundFile(): Promise<string | null>;
  widget: {
    dragStart(): void;
    dragMove(dx: number, dy: number): void;
    dragEnd(): void;
    setSize(width: number, height: number): void;
    setExpanded(expanded: boolean): Promise<void>;
    hide(): void;
  };
  isDemo: boolean;
}

declare global {
  interface Window {
    api: Api;
  }
}
