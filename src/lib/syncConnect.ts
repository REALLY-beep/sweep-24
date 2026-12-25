import {
  DEVICE_NAME_MAX,
  defaultDeviceName,
  normalizeDevicePlatform,
  type DevicePlatform
} from "../../shared/devices";
import type { SyncLocalStatusDTO } from "../../shared/sync";
import { api } from "./api";

export interface SyncNote {
  type: "ok" | "err";
  text: string;
}

export type SyncBusy = "start" | "pair" | "unlink" | "run" | null;

export interface SyncConnectState {
  status: SyncLocalStatusDTO | null;
  loading: boolean;
  loaded: boolean;
  busy: SyncBusy;
  note: SyncNote | null;
  /** Deep-link из последней созданной заявки; живёт только в памяти вкладки. */
  linkUrl: string | null;
  urlDraft: string | null;
  nameDraft: string | null;
  /** Черновик поля «Код из бота» (код ABCD-EFGH или ссылка подключения). */
  codeDraft: string | null;
}

export interface SyncConnectControllerOptions {
  openUrl?: (url: string) => void;
  platform?: DevicePlatform;
  pollIntervalMs?: number;
  schedule?: (fn: () => void, ms: number) => unknown;
  cancelSchedule?: (handle: unknown) => void;
  onSynced?: () => void;
}

export interface SyncConnectController {
  readonly platform: DevicePlatform;
  getState(): SyncConnectState;
  subscribe(listener: () => void): () => void;
  start(): void;
  dispose(): void;
  refresh(): void;
  setUrl(value: string): void;
  setDeviceName(value: string): void;
  setCode(value: string): void;
  pair(): Promise<void>;
  startLink(): Promise<void>;
  pollLink(): Promise<void>;
  unlink(): Promise<void>;
  runSync(): Promise<void>;
}

/** Определяет платформу браузера/Electron для имени устройства по умолчанию. */
export function currentDevicePlatform(): DevicePlatform {
  if (typeof navigator === "undefined") return "other";
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const raw = nav.userAgentData?.platform || nav.platform || "";
  const ua = nav.userAgent || "";
  if (/android/i.test(ua)) return "android";
  if (/iphone|ipad|ipod/i.test(ua)) return "ios";
  const fromRaw = normalizeDevicePlatform(raw);
  if (fromRaw !== "other") return fromRaw;
  if (/windows/i.test(ua)) return "windows";
  if (/mac os|macintosh/i.test(ua)) return "macos";
  if (/linux/i.test(ua)) return "linux";
  return "other";
}

function errorText(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  return fallback;
}

export function createSyncConnectController(options: SyncConnectControllerOptions = {}): SyncConnectController {
  const platform = options.platform ?? "other";
  const pollIntervalMs = Number.isFinite(options.pollIntervalMs) && (options.pollIntervalMs ?? 0) > 0
    ? Math.max(50, Math.trunc(options.pollIntervalMs as number))
    : 2000;
  const schedule = options.schedule ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const cancelSchedule = options.cancelSchedule ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));

  let state: SyncConnectState = {
    status: null,
    loading: false,
    loaded: false,
    busy: null,
    note: null,
    linkUrl: null,
    urlDraft: null,
    nameDraft: null,
    codeDraft: null
  };
  const listeners = new Set<() => void>();
  let started = false;
  let disposed = false;
  let pollTimer: unknown = null;
  let pollInFlight = false;

  const getState = () => state;
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const update = (patch: Partial<SyncConnectState>) => {
    state = { ...state, ...patch };
    for (const listener of [...listeners]) listener();
  };

  const clearPollTimer = () => {
    if (pollTimer !== null) {
      cancelSchedule(pollTimer);
      pollTimer = null;
    }
  };

  const schedulePoll = () => {
    if (disposed || pollInFlight || pollTimer !== null) return;
    if (!state.status?.pending || state.status.linked) return;
    pollTimer = schedule(() => {
      pollTimer = null;
      void pollLink();
    }, pollIntervalMs);
  };

  const loadStatus = async (initial: boolean): Promise<void> => {
    if (disposed) return;
    if (initial || !state.loaded) update({ loading: true });
    try {
      const status = await api.syncStatus();
      if (disposed) return;
      const clearError = !state.status && state.note?.type === "err";
      update({
        status,
        loading: false,
        loaded: true,
        linkUrl: status.linked || !status.pending ? null : state.linkUrl,
        ...(clearError ? { note: null } : {})
      });
      if (status.pending && !status.linked) schedulePoll();
      else clearPollTimer();
    } catch (err) {
      if (disposed) return;
      update({
        loading: false,
        loaded: true,
        note: { type: "err", text: errorText(err, "Не удалось получить состояние синхронизации") }
      });
    }
  };

  const refresh = (): void => {
    void loadStatus(true);
  };

  const setUrl = (value: string): void => {
    update({ urlDraft: value, note: null });
  };

  const setDeviceName = (value: string): void => {
    update({ nameDraft: value, note: null });
  };

  const setCode = (value: string): void => {
    update({ codeDraft: value, note: null });
  };

  const pollLink = async (): Promise<void> => {
    if (disposed || pollInFlight) return;
    const status = state.status;
    if (!status?.pending || status.linked) return;
    if (state.busy === "start" || state.busy === "unlink") {
      schedulePoll();
      return;
    }
    pollInFlight = true;
    try {
      const res = await api.pollSyncLink();
      if (disposed) return;
      update({
        status: res.local,
        ...(res.status === "pending" && state.note?.type === "err" ? { note: null } : {})
      });
      switch (res.status) {
        case "pending":
          break;
        case "linked":
          clearPollTimer();
          update({
            linkUrl: null,
            note: { type: "ok", text: "Устройство привязано. Синхронизируем данные…" }
          });
          void runSync();
          break;
        case "expired":
          clearPollTimer();
          update({
            status: res.local.pending ? { ...res.local, pending: null } : res.local,
            linkUrl: null,
            note: { type: "err", text: "Срок действия ссылки истёк. Создайте новую ссылку." }
          });
          break;
        case "denied":
          clearPollTimer();
          update({
            status: res.local.pending ? { ...res.local, pending: null } : res.local,
            linkUrl: null,
            note: { type: "err", text: "Привязка отклонена в Telegram. Если это ошибка, создайте новую ссылку." }
          });
          break;
      }
    } catch (err) {
      if (disposed) return;
      // Сетевые ошибки не теряют заявку: показываем ошибку и продолжаем опрос,
      // а при отказе сервера (4xx) уточняем статус — заявка могла быть уже снята.
      update({ note: { type: "err", text: errorText(err, "Не удалось проверить привязку устройства") } });
      try {
        const fresh = await api.syncStatus();
        if (disposed) return;
        update({ status: fresh, linkUrl: fresh.linked || !fresh.pending ? null : state.linkUrl });
      } catch {
        // Локальный API недоступен — повторим опрос позже.
      }
    } finally {
      pollInFlight = false;
      if (!disposed && state.status?.pending && !state.status.linked) schedulePoll();
    }
  };

  const pair = async (): Promise<void> => {
    if (state.busy) return;
    const status = state.status;
    if (status?.linked) {
      update({ note: { type: "err", text: "Устройство уже привязано. Сначала отвяжите его." } });
      return;
    }
    const rawCode = (state.codeDraft ?? "").trim();
    if (!rawCode) {
      update({ note: { type: "err", text: "Введите код из бота, например ABCD-EFGH." } });
      return;
    }
    const isLink = /^https?:\/\//i.test(rawCode);
    const rawUrl = isLink ? "" : (state.urlDraft ?? status?.serverUrl ?? "").trim();
    if (!isLink && !rawUrl) {
      update({
        note: { type: "err", text: "Укажите адрес сервера синхронизации — HTTPS-адрес пульта на телефоне." }
      });
      return;
    }
    const rawName = (state.nameDraft ?? status?.deviceName ?? defaultDeviceName(platform)).trim();
    if (!rawName) {
      update({ note: { type: "err", text: "Укажите название устройства." } });
      return;
    }
    if (rawName.length > DEVICE_NAME_MAX) {
      update({ note: { type: "err", text: `Название устройства длиннее ${DEVICE_NAME_MAX} символов.` } });
      return;
    }
    update({ busy: "pair", note: null });
    try {
      const res = await api.pairSync({
        code: rawCode,
        ...(rawUrl ? { url: rawUrl } : {}),
        deviceName: rawName,
        platform
      });
      if (disposed) return;
      clearPollTimer();
      update({
        status: res.local,
        busy: null,
        linkUrl: null,
        codeDraft: null,
        urlDraft: null,
        nameDraft: null,
        note: { type: "ok", text: "Устройство привязано. Синхронизируем данные…" }
      });
      void runSync();
    } catch (err) {
      if (disposed) return;
      update({ busy: null, note: { type: "err", text: errorText(err, "Не удалось подключить устройство по коду") } });
      try {
        const fresh = await api.syncStatus();
        if (!disposed) update({ status: fresh });
      } catch {
        // Черновики остаются, чтобы можно было исправить код и повторить.
      }
    }
  };

  const startLink = async (): Promise<void> => {
    if (state.busy) return;
    const status = state.status;
    if (status?.linked) return;
    const rawUrl = (state.urlDraft ?? status?.serverUrl ?? "").trim();
    if (!rawUrl) {
      update({ note: { type: "err", text: "Укажите адрес сервера синхронизации." } });
      return;
    }
    const rawName = (state.nameDraft ?? status?.deviceName ?? defaultDeviceName(platform)).trim();
    if (!rawName) {
      update({ note: { type: "err", text: "Укажите название устройства." } });
      return;
    }
    if (rawName.length > DEVICE_NAME_MAX) {
      update({ note: { type: "err", text: `Название устройства длиннее ${DEVICE_NAME_MAX} символов.` } });
      return;
    }
    update({ busy: "start", note: null });
    try {
      const saved = await api.saveSyncServer(rawUrl);
      if (disposed) return;
      update({ status: saved.local, urlDraft: null });
      const started = await api.startSyncLink({ deviceName: rawName, platform });
      if (disposed) return;
      const pendingStatus: SyncLocalStatusDTO = {
        ...saved.local,
        deviceName: rawName,
        platform,
        pending: { url: saved.local.serverUrl ?? rawUrl, expiresAt: started.expiresAt },
        lastError: null
      };
      update({
        status: pendingStatus,
        busy: null,
        nameDraft: null,
        linkUrl: started.url,
        note: { type: "ok", text: "Ссылка создана. Откройте Telegram и подтвердите привязку в боте." }
      });
      try {
        options.openUrl?.(started.url);
      } catch {
        // Ссылка останется в интерфейсе кнопкой «Открыть Telegram».
      }
      clearPollTimer();
      schedulePoll();
    } catch (err) {
      if (disposed) return;
      update({ busy: null, note: { type: "err", text: errorText(err, "Не удалось создать ссылку привязки") } });
      try {
        const fresh = await api.syncStatus();
        if (!disposed) update({ status: fresh });
      } catch {
        // Сохраняем введённые значения, чтобы можно было повторить.
      }
    }
  };

  const unlink = async (): Promise<void> => {
    if (state.busy) return;
    update({ busy: "unlink", note: null });
    try {
      const res = await api.unlinkSync();
      if (disposed) return;
      clearPollTimer();
      update({
        status: res.local,
        busy: null,
        linkUrl: null,
        nameDraft: null,
        note: { type: "ok", text: "Устройство отвязано. Адрес сервера сохранён." }
      });
    } catch (err) {
      if (disposed) return;
      update({ busy: null, note: { type: "err", text: errorText(err, "Не удалось отвязать устройство") } });
    }
  };

  const runSync = async (): Promise<void> => {
    if (state.busy) return;
    if (!state.status?.linked) {
      update({ note: { type: "err", text: "Сначала привяжите устройство к Telegram-аккаунту." } });
      return;
    }
    update({ busy: "run", note: null });
    try {
      const res = await api.runSync();
      if (disposed) return;
      let fresh: SyncLocalStatusDTO | null = null;
      try {
        fresh = await api.syncStatus();
      } catch {
        fresh = null;
      }
      if (disposed) return;
      const report = res.report;
      const note: SyncNote = {
        type: "ok",
        text: `Синхронизировано: поисков ${report.watchlistCount}, отметок ${report.listingStateCount}, ревизия ${report.revision}.`
      };
      if (fresh) {
        update({ status: fresh, busy: null, note, linkUrl: fresh.linked ? state.linkUrl : null });
      } else if (state.status) {
        update({
          busy: null,
          note,
          status: {
            ...state.status,
            lastSyncAt: report.syncedAt,
            lastAttemptAt: report.syncedAt,
            revision: report.revision,
            lastError: null
          }
        });
      } else {
        update({ busy: null, note });
      }
      options.onSynced?.();
    } catch (err) {
      if (disposed) return;
      const text = errorText(err, "Не удалось синхронизировать данные");
      let fresh: SyncLocalStatusDTO | null = null;
      try {
        fresh = await api.syncStatus();
      } catch {
        fresh = null;
      }
      if (disposed) return;
      if (fresh) {
        update({ status: fresh, busy: null, note: { type: "err", text }, linkUrl: fresh.linked ? state.linkUrl : null });
      } else {
        update({ busy: null, note: { type: "err", text } });
      }
    }
  };

  return {
    platform,
    getState,
    subscribe,
    start() {
      if (!disposed && started) return;
      const resuming = disposed;
      disposed = false;
      if (started) {
        // Повторный запуск после dispose (например, StrictMode в dev): возобновляем опрос.
        if (resuming) {
          if (state.status?.pending && !state.status.linked) schedulePoll();
          else if (!state.loaded && !state.loading) void loadStatus(true);
        }
        return;
      }
      started = true;
      void loadStatus(true);
    },
    dispose() {
      disposed = true;
      clearPollTimer();
      // Прерванная загрузка не должна оставлять вечный «Загружаю…» после повторного запуска.
      if (state.loading) update({ loading: false });
    },
    refresh,
    setUrl,
    setDeviceName,
    setCode,
    pair,
    startLink,
    pollLink,
    unlink,
    runSync
  };
}
