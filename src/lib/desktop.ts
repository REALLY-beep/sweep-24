import type { DesktopUpdateState } from "../../shared/types";

/**
 * Мост, который preload.cjs настольного приложения публикует в window.sweepDesktop.
 * В обычном браузере (веб-версия пульта) его нет — тогда обновления показываются
 * только информационно, со ссылкой на GitHub.
 */
export interface DesktopUpdatesBridge {
  getState: () => Promise<DesktopUpdateState>;
  check: (refresh?: boolean) => Promise<DesktopUpdateState>;
  download: () => Promise<DesktopUpdateState>;
  cancel: () => Promise<DesktopUpdateState>;
  apply: () => Promise<DesktopUpdateState>;
  onChanged: (callback: (state: DesktopUpdateState) => void) => () => void;
}

export interface DesktopPreferences {
  /** Оставаться в трее после закрытия/сворачивания окна и продолжать опрос/уведомления (по умолчанию включено с v0.7.1). */
  background: boolean;
  /** Запускать приложение при входе в систему (только собранная версия). */
  autostart: boolean;
  autostartSupported: boolean;
  trayAvailable: boolean;
  platform: string;
}

export interface SweepDesktopBridge {
  isDesktop: true;
  updates: DesktopUpdatesBridge;
  /** Настройки фоновой работы и автозапуска (есть в настольной сборке v0.7.0+). */
  preferences?: {
    get: () => Promise<DesktopPreferences>;
    update: (patch: Partial<Pick<DesktopPreferences, "background" | "autostart">>) => Promise<DesktopPreferences>;
  };
  /** Открывает папку логов в системном проводнике (путь фиксирован в главном процессе). */
  openLogs?: () => Promise<{ ok: boolean; error?: string | null }>;
}

declare global {
  interface Window {
    sweepDesktop?: SweepDesktopBridge;
  }
}

export function getDesktopBridge(): SweepDesktopBridge | null {
  if (typeof window === "undefined") return null;
  const bridge = window.sweepDesktop;
  if (!bridge || bridge.isDesktop !== true || !bridge.updates) return null;
  return bridge;
}
