import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SyncLocalStatusDTO, SyncRunResponseDTO } from "../../shared/sync";
import { formatDateTime } from "../lib/format";
import {
  createSyncConnectController,
  currentDevicePlatform,
  type SyncConnectState
} from "../lib/syncConnect";
import { isTelegramMiniApp, openExternalUrl } from "../lib/telegram";
import { SyncConnect, SyncConnectView, isLocalSyncConsole, type SyncConnectViewProps } from "./SyncConnect";
import { api } from "../lib/api";

vi.mock("../lib/api", () => ({
  api: {
    syncStatus: vi.fn(),
    saveSyncServer: vi.fn(),
    startSyncLink: vi.fn(),
    pollSyncLink: vi.fn(),
    pairSync: vi.fn(),
    unlinkSync: vi.fn(),
    runSync: vi.fn()
  }
}));

vi.mock("../lib/telegram", () => ({
  isTelegramMiniApp: vi.fn(() => false),
  openExternalUrl: vi.fn()
}));

const NOW = 1_800_000_000_000;
const SERVER_URL = "https://sync.example.kz";
const LINK_URL = `https://t.me/sweep24_kz_bot?start=dl_${"A".repeat(32)}`;
const DEVICE_ID = `dev_${"B".repeat(22)}`;

const UNLINKED: SyncLocalStatusDTO = {
  serverUrl: null,
  linked: false,
  deviceId: null,
  deviceName: null,
  platform: null,
  accountName: null,
  accountUsername: null,
  linkedAt: null,
  lastSyncAt: null,
  lastAttemptAt: null,
  lastError: null,
  revision: 0,
  pending: null
};

const PENDING: SyncLocalStatusDTO = {
  ...UNLINKED,
  serverUrl: SERVER_URL,
  deviceName: "Рабочий ПК",
  platform: "windows",
  pending: { url: SERVER_URL, expiresAt: NOW + 600_000 }
};

const LINKED: SyncLocalStatusDTO = {
  ...UNLINKED,
  serverUrl: SERVER_URL,
  linked: true,
  deviceId: DEVICE_ID,
  deviceName: "Рабочий ПК",
  platform: "windows",
  accountName: "Алиса",
  accountUsername: "alice_kz",
  linkedAt: NOW,
  lastSyncAt: NOW + 500,
  lastAttemptAt: NOW + 500,
  revision: 3
};

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(isTelegramMiniApp).mockReturnValue(false);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("createSyncConnectController", () => {
  it("загружает статус, опрашивает заявку и после linked запускает синхронизацию", async () => {
    const schedule = vi.fn((_fn: () => void, _ms: number) => 1);
    const cancelSchedule = vi.fn();
    const openUrl = vi.fn();
    const onSynced = vi.fn();
    vi.mocked(api.syncStatus).mockResolvedValue(PENDING);

    const controller = createSyncConnectController({
      platform: "windows",
      pollIntervalMs: 50,
      schedule,
      cancelSchedule,
      openUrl,
      onSynced
    });
    expect(controller.platform).toBe("windows");
    controller.start();
    expect(controller.getState().loading).toBe(true);
    await settle();

    expect(api.syncStatus).toHaveBeenCalledTimes(1);
    expect(controller.getState()).toMatchObject({
      status: PENDING,
      loading: false,
      loaded: true,
      busy: null,
      note: null
    });
    expect(schedule).toHaveBeenCalledTimes(1);
    const [firstPoll, delay] = schedule.mock.calls[0];
    expect(delay).toBe(50);

    // pending: опрос продолжается и планирует следующий.
    vi.mocked(api.pollSyncLink).mockResolvedValueOnce({ status: "pending", local: PENDING });
    firstPoll();
    await settle();
    expect(api.pollSyncLink).toHaveBeenCalledTimes(1);
    expect(controller.getState().status).toEqual(PENDING);
    expect(schedule).toHaveBeenCalledTimes(2);

    // linked: показываем успех, очищаем ссылку и запускаем синк.
    const linkedPending: SyncLocalStatusDTO = { ...LINKED, revision: 0, lastSyncAt: null, lastAttemptAt: null };
    const finalStatus: SyncLocalStatusDTO = { ...LINKED, lastSyncAt: NOW + 600, lastAttemptAt: NOW + 600, revision: 4 };
    vi.mocked(api.pollSyncLink).mockResolvedValueOnce({ status: "linked", local: linkedPending });
    vi.mocked(api.runSync).mockResolvedValueOnce({
      status: "ok",
      report: { revision: 4, watchlistCount: 1, listingStateCount: 2, syncedAt: NOW + 600 }
    });
    vi.mocked(api.syncStatus).mockResolvedValueOnce(finalStatus);
    const [secondPoll] = schedule.mock.calls[1];
    secondPoll();
    await settle();

    expect(api.runSync).toHaveBeenCalledTimes(1);
    expect(onSynced).toHaveBeenCalledTimes(1);
    expect(controller.getState()).toMatchObject({
      status: finalStatus,
      busy: null,
      linkUrl: null,
      note: { type: "ok", text: "Синхронизировано: поисков 1, отметок 2, ревизия 4." }
    });
    // После linked новых опросов нет.
    expect(schedule).toHaveBeenCalledTimes(2);
  });

  it("при denied/expired показывает ошибку и прекращает опрос", async () => {
    const cases: { status: "denied" | "expired"; expected: string }[] = [
      { status: "denied", expected: "Привязка отклонена в Telegram" },
      { status: "expired", expected: "Срок действия ссылки истёк" }
    ];
    for (const item of cases) {
      const schedule = vi.fn((_fn: () => void, _ms: number) => 1);
      const cancelSchedule = vi.fn();
      vi.mocked(api.syncStatus).mockResolvedValue(PENDING);
      vi.mocked(api.pollSyncLink).mockResolvedValue({ status: item.status, local: PENDING });
      const controller = createSyncConnectController({
        platform: "windows",
        schedule,
        cancelSchedule
      });
      controller.start();
      await settle();
      expect(schedule).toHaveBeenCalledTimes(1);
      schedule.mock.calls[0][0]();
      await settle();
      expect(controller.getState().note).toEqual({ type: "err", text: expect.stringContaining(item.expected) });
      expect(controller.getState().status).toEqual({ ...PENDING, pending: null });
      expect(schedule).toHaveBeenCalledTimes(1);
      expect(api.runSync).not.toHaveBeenCalled();
      controller.dispose();
    }
  });

  it("сетевая ошибка опроса показывает сообщение, обновляет статус и продолжает опрос", async () => {
    const schedule = vi.fn((_fn: () => void, _ms: number) => 1);
    const cancelSchedule = vi.fn();
    vi.mocked(api.syncStatus).mockResolvedValue(PENDING);
    vi.mocked(api.pollSyncLink).mockRejectedValueOnce(new Error("Сеть недоступна"));
    const controller = createSyncConnectController({ platform: "windows", schedule, cancelSchedule });
    controller.start();
    await settle();
    expect(schedule).toHaveBeenCalledTimes(1);
    schedule.mock.calls[0][0]();
    await settle();

    expect(controller.getState().note).toEqual({ type: "err", text: "Сеть недоступна" });
    expect(api.syncStatus).toHaveBeenCalledTimes(2);
    expect(schedule).toHaveBeenCalledTimes(2);
    // Статус после ошибки остаётся доступным для повторного опроса.
    expect(controller.getState().status).toEqual(PENDING);
  });

  it("startLink проверяет адрес и имя, затем сохраняет сервер, открывает deep-link и планирует опрос", async () => {
    const schedule = vi.fn((_fn: () => void, _ms: number) => 1);
    const openUrl = vi.fn();
    vi.mocked(api.syncStatus).mockResolvedValue(UNLINKED);
    const controller = createSyncConnectController({
      platform: "windows",
      schedule,
      cancelSchedule: vi.fn(),
      openUrl
    });
    controller.start();
    await settle();

    controller.setUrl("   ");
    await controller.startLink();
    expect(controller.getState().note).toEqual({ type: "err", text: expect.stringContaining("адрес сервера") });
    expect(api.saveSyncServer).not.toHaveBeenCalled();

    controller.setUrl(SERVER_URL);
    controller.setDeviceName("   ");
    await controller.startLink();
    expect(controller.getState().note).toEqual({ type: "err", text: expect.stringContaining("название устройства") });

    controller.setDeviceName("x".repeat(65));
    await controller.startLink();
    expect(controller.getState().note).toEqual({ type: "err", text: expect.stringContaining("длиннее 64") });

    controller.setDeviceName("  Мой ПК  ");
    const saved = { ...UNLINKED, serverUrl: SERVER_URL };
    vi.mocked(api.saveSyncServer).mockResolvedValueOnce({ local: saved });
    vi.mocked(api.startSyncLink).mockResolvedValueOnce({ url: LINK_URL, expiresAt: NOW + 600_000 });
    await controller.startLink();

    expect(api.saveSyncServer).toHaveBeenCalledWith(SERVER_URL);
    expect(api.startSyncLink).toHaveBeenCalledWith({ deviceName: "Мой ПК", platform: "windows" });
    expect(openUrl).toHaveBeenCalledWith(LINK_URL);
    const state = controller.getState();
    expect(state).toMatchObject({
      status: {
        ...saved,
        deviceName: "Мой ПК",
        platform: "windows",
        pending: { url: SERVER_URL, expiresAt: NOW + 600_000 },
        lastError: null
      },
      busy: null,
      linkUrl: LINK_URL,
      urlDraft: null,
      nameDraft: null,
      note: { type: "ok", text: "Ссылка создана. Откройте Telegram и подтвердите привязку в боте." }
    });
    expect(schedule).toHaveBeenCalledTimes(1);
  });

  it("ошибка startLink сохраняет введённые значения и обновляет статус, а для связанного пульта старт запрещён", async () => {
    vi.mocked(api.syncStatus).mockResolvedValue(UNLINKED);
    vi.mocked(api.saveSyncServer).mockRejectedValueOnce(new Error("Сохранённый адрес сервера синхронизации некорректен"));
    const controller = createSyncConnectController({ platform: "linux" });
    controller.start();
    await settle();
    controller.setUrl(SERVER_URL);
    controller.setDeviceName("ПК");
    await controller.startLink();
    expect(controller.getState()).toMatchObject({
      busy: null,
      urlDraft: SERVER_URL,
      nameDraft: "ПК",
      note: { type: "err", text: "Сохранённый адрес сервера синхронизации некорректен" }
    });
    expect(controller.getState().status).toEqual(UNLINKED);
    expect(api.startSyncLink).not.toHaveBeenCalled();

    vi.mocked(api.syncStatus).mockResolvedValue(LINKED);
    const linked = createSyncConnectController({ platform: "windows" });
    linked.start();
    await settle();
    await linked.startLink();
    expect(api.saveSyncServer).toHaveBeenCalledTimes(1);
    expect(linked.getState().note).toBeNull();

    // Ошибка openUrl не мешает показать ссылку.
    vi.mocked(api.syncStatus).mockResolvedValue(UNLINKED);
    vi.mocked(api.saveSyncServer).mockResolvedValueOnce({ local: { ...UNLINKED, serverUrl: SERVER_URL } });
    vi.mocked(api.startSyncLink).mockResolvedValueOnce({ url: LINK_URL, expiresAt: NOW + 600_000 });
    const blocked = createSyncConnectController({
      platform: "windows",
      openUrl: () => {
        throw new Error("popup blocked");
      },
      schedule: () => 1,
      cancelSchedule: vi.fn()
    });
    blocked.start();
    await settle();
    blocked.setUrl(SERVER_URL);
    blocked.setDeviceName("ПК");
    await blocked.startLink();
    expect(blocked.getState().linkUrl).toBe(LINK_URL);
    expect(blocked.getState().busy).toBeNull();
  });

  it("unlink очищает привязку и ссылку, runSync без привязки не вызывает API", async () => {
    vi.mocked(api.syncStatus).mockResolvedValue(LINKED);
    const controller = createSyncConnectController({ platform: "windows" });
    controller.start();
    await settle();
    vi.mocked(api.unlinkSync).mockResolvedValueOnce({
      local: { ...UNLINKED, serverUrl: SERVER_URL }
    });
    await controller.unlink();
    expect(api.unlinkSync).toHaveBeenCalledTimes(1);
    expect(controller.getState()).toMatchObject({
      status: { ...UNLINKED, serverUrl: SERVER_URL },
      linkUrl: null,
      nameDraft: null,
      busy: null,
      note: { type: "ok", text: "Устройство отвязано. Адрес сервера сохранён." }
    });

    await controller.runSync();
    expect(api.runSync).not.toHaveBeenCalled();
    expect(controller.getState().note).toEqual({
      type: "err",
      text: "Сначала привяжите устройство к Telegram-аккаунту."
    });

    vi.mocked(api.unlinkSync).mockRejectedValueOnce(new Error("Не удалось отвязать"));
    await controller.unlink();
    expect(controller.getState()).toMatchObject({
      busy: null,
      note: { type: "err", text: "Не удалось отвязать" }
    });
  });

  it("runSync обновляет статус даже при сбое refresh и обрабатывает ошибки синка", async () => {
    const report = { revision: 7, watchlistCount: 4, listingStateCount: 5, syncedAt: NOW + 900 };
    vi.mocked(api.syncStatus).mockResolvedValueOnce(LINKED).mockRejectedValueOnce(new Error("offline"));
    vi.mocked(api.runSync).mockResolvedValueOnce({ status: "ok", report });
    const onSynced = vi.fn();
    const controller = createSyncConnectController({ platform: "windows", onSynced });
    controller.start();
    await settle();
    await controller.runSync();
    expect(controller.getState()).toMatchObject({
      busy: null,
      note: { type: "ok", text: "Синхронизировано: поисков 4, отметок 5, ревизия 7." },
      status: {
        ...LINKED,
        lastSyncAt: report.syncedAt,
        lastAttemptAt: report.syncedAt,
        revision: report.revision,
        lastError: null
      }
    });
    expect(onSynced).toHaveBeenCalledTimes(1);

    // Ошибка синка с успешным обновлением статуса (например, устройство отозвано).
    const revoked: SyncLocalStatusDTO = {
      ...UNLINKED,
      serverUrl: SERVER_URL,
      lastError: "Привязка устройства отозвана. Привяжите пульт заново.",
      lastAttemptAt: NOW + 1000
    };
    vi.mocked(api.syncStatus).mockResolvedValueOnce(LINKED).mockResolvedValueOnce(revoked);
    vi.mocked(api.runSync).mockRejectedValueOnce(new Error("Привязка устройства отозвана. Привяжите пульт заново."));
    const revokedController = createSyncConnectController({ platform: "windows" });
    revokedController.start();
    await settle();
    await revokedController.runSync();
    expect(revokedController.getState()).toMatchObject({
      status: revoked,
      linkUrl: null,
      busy: null,
      note: { type: "err", text: "Привязка устройства отозвана. Привяжите пульт заново." }
    });

    // Ошибка синка и сбой refresh оставляют прежний статус и показывают ошибку.
    vi.mocked(api.syncStatus).mockResolvedValueOnce(LINKED).mockRejectedValueOnce(new Error("offline"));
    vi.mocked(api.runSync).mockRejectedValueOnce(new Error("Сервер синхронизации временно недоступен"));
    const failed = createSyncConnectController({ platform: "windows" });
    failed.start();
    await settle();
    await failed.runSync();
    expect(failed.getState()).toMatchObject({
      status: LINKED,
      busy: null,
      note: { type: "err", text: "Сервер синхронизации временно недоступен" }
    });
  });

  it("pair обменивает код из бота, сохраняет адрес, очищает черновики и запускает синк", async () => {
    vi.mocked(api.syncStatus).mockResolvedValue(UNLINKED);
    const schedule = vi.fn((_fn: () => void, _ms: number) => 1);
    const controller = createSyncConnectController({
      platform: "windows",
      schedule,
      cancelSchedule: vi.fn()
    });
    controller.start();
    await settle();

    controller.setUrl("  https://sync.example.kz  ");
    controller.setCode(" abcd-efgh ");
    controller.setDeviceName("  Мой ПК  ");
    const linkedNow: SyncLocalStatusDTO = {
      ...LINKED,
      serverUrl: "https://sync.example.kz",
      deviceName: "Мой ПК",
      linkedAt: NOW + 700
    };
    vi.mocked(api.pairSync).mockResolvedValueOnce({ status: "linked", local: linkedNow });
    let resolveRun!: (value: SyncRunResponseDTO) => void;
    vi.mocked(api.runSync).mockReturnValueOnce(
      new Promise<SyncRunResponseDTO>((resolve) => {
        resolveRun = resolve;
      })
    );
    vi.mocked(api.syncStatus).mockResolvedValue(linkedNow);

    await controller.pair();
    expect(api.pairSync).toHaveBeenCalledWith({
      code: "abcd-efgh",
      url: "https://sync.example.kz",
      deviceName: "Мой ПК",
      platform: "windows"
    });
    expect(controller.getState()).toMatchObject({
      status: linkedNow,
      busy: "run",
      linkUrl: null,
      codeDraft: null,
      urlDraft: null,
      nameDraft: null,
      note: null
    });
    expect(api.runSync).toHaveBeenCalledTimes(1);

    resolveRun({
      status: "ok",
      report: { revision: 5, watchlistCount: 2, listingStateCount: 1, syncedAt: NOW + 900 }
    });
    await settle();
    expect(api.syncStatus).toHaveBeenCalledTimes(2);
    expect(controller.getState()).toMatchObject({
      status: linkedNow,
      busy: null,
      note: { type: "ok", text: "Синхронизировано: поисков 2, отметок 1, ревизия 5." }
    });
    expect(schedule).not.toHaveBeenCalled();
  });

  it("pair по ссылке #pair=CODE берёт адрес сервера из ссылки и не требует поля URL", async () => {
    vi.mocked(api.syncStatus).mockResolvedValue(UNLINKED);
    const controller = createSyncConnectController({ platform: "macos" });
    controller.start();
    await settle();

    const link = "https://sync.example.kz/#pair=ABCD-EFGH";
    controller.setCode(link);
    const linkedNow: SyncLocalStatusDTO = {
      ...LINKED,
      serverUrl: "https://sync.example.kz",
      platform: "macos",
      deviceName: "Компьютер macOS"
    };
    vi.mocked(api.pairSync).mockResolvedValueOnce({ status: "linked", local: linkedNow });
    vi.mocked(api.runSync).mockResolvedValueOnce({
      status: "ok",
      report: { revision: 1, watchlistCount: 0, listingStateCount: 0, syncedAt: NOW + 800 }
    });
    vi.mocked(api.syncStatus).mockResolvedValue(linkedNow);

    await controller.pair();
    await settle();
    expect(api.pairSync).toHaveBeenCalledWith({
      code: link,
      deviceName: "Компьютер macOS",
      platform: "macos"
    });
    expect(vi.mocked(api.pairSync).mock.calls[0][0]).not.toHaveProperty("url");
    expect(controller.getState()).toMatchObject({
      status: linkedNow,
      busy: null,
      codeDraft: null,
      urlDraft: null,
      nameDraft: null,
      linkUrl: null,
      note: { type: "ok", text: "Синхронизировано: поисков 0, отметок 0, ревизия 1." }
    });
  });

  it("pair проверяет код, адрес, имя и уже выполненную привязку, а при ошибке API сохраняет черновики", async () => {
    vi.mocked(api.syncStatus).mockResolvedValue(UNLINKED);
    const controller = createSyncConnectController({ platform: "windows" });
    controller.start();
    await settle();

    await controller.pair();
    expect(controller.getState().note).toEqual({
      type: "err",
      text: "Введите код из бота, например ABCD-EFGH."
    });
    expect(api.pairSync).not.toHaveBeenCalled();

    controller.setCode("abcd-efgh");
    await controller.pair();
    expect(controller.getState().note).toEqual({
      type: "err",
      text: "Укажите адрес сервера синхронизации — HTTPS-адрес пульта на телефоне."
    });
    expect(api.pairSync).not.toHaveBeenCalled();

    controller.setUrl("https://sync.example.kz");
    controller.setDeviceName("   ");
    await controller.pair();
    expect(controller.getState().note).toEqual({ type: "err", text: "Укажите название устройства." });

    controller.setDeviceName("x".repeat(65));
    await controller.pair();
    expect(controller.getState().note).toEqual({
      type: "err",
      text: "Название устройства длиннее 64 символов."
    });
    expect(api.pairSync).not.toHaveBeenCalled();

    controller.setDeviceName("  Рабочий ПК ");
    vi.mocked(api.pairSync).mockRejectedValueOnce(new Error("Код не найден или уже использован"));
    const refreshed: SyncLocalStatusDTO = {
      ...UNLINKED,
      serverUrl: "https://sync.example.kz",
      deviceName: "Рабочий ПК",
      lastError: "Код не найден или уже использован"
    };
    vi.mocked(api.syncStatus).mockResolvedValueOnce(refreshed);
    await controller.pair();
    expect(api.pairSync).toHaveBeenLastCalledWith({
      code: "abcd-efgh",
      url: "https://sync.example.kz",
      deviceName: "Рабочий ПК",
      platform: "windows"
    });
    expect(controller.getState()).toMatchObject({
      status: refreshed,
      busy: null,
      codeDraft: "abcd-efgh",
      urlDraft: "https://sync.example.kz",
      nameDraft: "  Рабочий ПК ",
      note: { type: "err", text: "Код не найден или уже использован" }
    });
    expect(api.syncStatus).toHaveBeenCalledTimes(2);

    // Сбой обновления статуса после ошибки API не должен терять черновики.
    vi.mocked(api.pairSync).mockRejectedValueOnce(new Error("Сеть недоступна"));
    vi.mocked(api.syncStatus).mockRejectedValueOnce(new Error("offline"));
    await controller.pair();
    expect(controller.getState()).toMatchObject({
      status: refreshed,
      busy: null,
      codeDraft: "abcd-efgh",
      urlDraft: "https://sync.example.kz",
      nameDraft: "  Рабочий ПК ",
      note: { type: "err", text: "Сеть недоступна" }
    });

    vi.mocked(api.syncStatus).mockResolvedValue(LINKED);
    const linkedController = createSyncConnectController({ platform: "windows" });
    linkedController.start();
    await settle();
    linkedController.setCode("abcd-efgh");
    await linkedController.pair();
    expect(linkedController.getState().note).toEqual({
      type: "err",
      text: "Устройство уже привязано. Сначала отвяжите его."
    });
    expect(api.pairSync).toHaveBeenCalledTimes(2);
  });

  it("dispose отменяет таймер и прерванную загрузку, а повторный start возобновляет загрузку и опрос", async () => {
    let resolveFirst!: (value: SyncLocalStatusDTO) => void;
    const first = new Promise<SyncLocalStatusDTO>((resolve) => {
      resolveFirst = resolve;
    });
    const schedule = vi.fn((_fn: () => void, _ms: number) => schedule.mock.calls.length);
    const cancelSchedule = vi.fn();
    vi.mocked(api.syncStatus).mockReturnValueOnce(first).mockResolvedValueOnce(PENDING);
    const controller = createSyncConnectController({ platform: "windows", schedule, cancelSchedule });

    controller.start();
    controller.dispose();
    resolveFirst(PENDING);
    await settle();
    // Ответ, пришедший после dispose, игнорируется и не оставляет вечную загрузку.
    expect(api.syncStatus).toHaveBeenCalledTimes(1);
    expect(controller.getState()).toMatchObject({ status: null, loaded: false, loading: false });

    controller.start();
    await settle();
    expect(api.syncStatus).toHaveBeenCalledTimes(2);
    expect(controller.getState().status).toEqual(PENDING);
    expect(schedule).toHaveBeenCalledTimes(1);

    // Повторный dispose отменяет запланированный опрос, новый start снова его планирует.
    controller.dispose();
    expect(cancelSchedule).toHaveBeenCalledWith(1);
    expect(schedule).toHaveBeenCalledTimes(1);
    controller.start();
    expect(schedule).toHaveBeenCalledTimes(2);
    controller.dispose();

    // Второй start при уже запущенном контроллере ничего не делает.
    vi.mocked(api.syncStatus).mockResolvedValue(PENDING);
    const running = createSyncConnectController({ platform: "windows", schedule: () => 1, cancelSchedule: vi.fn() });
    running.start();
    running.start();
    await settle();
    expect(api.syncStatus).toHaveBeenCalledTimes(3);
    running.dispose();
  });
});

describe("currentDevicePlatform", () => {
  it("определяет платформу по userAgentData, platform и userAgent", () => {
    vi.stubGlobal("navigator", {
      userAgentData: { platform: "Windows" },
      platform: "Win32",
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"
    });
    expect(currentDevicePlatform()).toBe("windows");

    vi.stubGlobal("navigator", {
      userAgentData: { platform: "Linux" },
      platform: "Linux x86_64",
      userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8) Mobile"
    });
    expect(currentDevicePlatform()).toBe("android");

    vi.stubGlobal("navigator", {
      platform: "iPhone",
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)"
    });
    expect(currentDevicePlatform()).toBe("ios");

    vi.stubGlobal("navigator", {
      platform: "MacIntel",
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)"
    });
    expect(currentDevicePlatform()).toBe("macos");

    vi.stubGlobal("navigator", {
      platform: "Linux x86_64",
      userAgent: "Mozilla/5.0 (X11; Linux x86_64) Firefox/120.0"
    });
    expect(currentDevicePlatform()).toBe("linux");

    vi.stubGlobal("navigator", { platform: "", userAgent: "CustomBot/1.0" });
    expect(currentDevicePlatform()).toBe("other");
  });
});

function renderView(
  partial: Partial<SyncConnectState> = {},
  props: Partial<SyncConnectViewProps> = {}
): string {
  const state: SyncConnectState = {
    status: null,
    loading: false,
    loaded: false,
    busy: null,
    note: null,
    linkUrl: null,
    urlDraft: null,
    nameDraft: null,
    codeDraft: null,
    ...partial
  };
  return renderToStaticMarkup(createElement(SyncConnectView, {
    state,
    platform: "windows",
    onRefresh: vi.fn(),
    onUrlChange: vi.fn(),
    onDeviceNameChange: vi.fn(),
    onStartLink: vi.fn(),
    onRunSync: vi.fn(),
    onUnlink: vi.fn(),
    ...props
  }));
}

describe("SyncConnectView (SSR)", () => {
  it("показывает загрузку, ошибку загрузки и кнопку повтора без статуса", () => {
    const loading = renderView({ loading: true });
    expect(loading).toContain('aria-label="Синхронизация устройств с Telegram"');
    expect(loading).toContain("Загружаю состояние синхронизации…");
    expect(loading).toContain("spinner");
    expect(loading).not.toContain("<input");

    const refreshing = renderView({ loading: true, loaded: true });
    expect(refreshing).toContain("Обновляю состояние синхронизации…");

    const failed = renderView({ loaded: true });
    expect(failed).toContain("ПОВТОРИТЬ");
    expect(failed).not.toContain("Загружаю состояние синхронизации…");
  });

  it("в несвязанном состоянии показывает поля адреса и имени, черновики и кнопку привязки", () => {
    const html = renderView(
      { status: UNLINKED, urlDraft: SERVER_URL, nameDraft: "  Мой ПК " },
      { platform: "windows" }
    );
    expect(html).toContain('aria-label="Синхронизация устройств с Telegram"');
    expect(html).toContain("@sweep24_kz_bot");
    expect(html).toContain("СИНХРОНИЗАЦИЯ С TELEGRAM");
    expect(html).toContain('id="sync-server-url"');
    expect(html).toMatch(/<input[^>]*id="sync-server-url"[^>]*value="https:\/\/sync\.example\.kz"/);
    expect(html).toContain('id="sync-device-name"');
    expect(html).toMatch(/<input[^>]*id="sync-device-name"[^>]*value="  Мой ПК "/);
    expect(html).toMatch(/<input[^>]*id="sync-device-name"[^>]*maxLength="64"/i);
    expect(html).toContain("Компьютер Windows");
    expect(html).toMatch(/<button\b[^>]*>.*?Привязать устройство<\/button>/s);
    expect(html).not.toContain("Синхронизировать");
    expect(html).not.toContain("Отвязать");
  });

  it("показывает ожидание подтверждения, deep-link с безопасными атрибутами и кнопку новой ссылки", () => {
    const withLink = renderView({ status: PENDING, linkUrl: LINK_URL });
    expect(withLink).toContain("Ссылка готова. Откройте Telegram и подтвердите привязку");
    expect(withLink).toContain("Ссылка действует до");
    expect(withLink).toMatch(
      new RegExp(`<a[^>]*href="${LINK_URL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"[^>]*target="_blank"[^>]*rel="noopener noreferrer"`, "s")
    );
    expect(withLink).toContain("Открыть ссылку в Telegram");
    expect(withLink).toContain("Создать новую ссылку");

    const withoutLink = renderView({ status: PENDING, linkUrl: null });
    expect(withoutLink).toContain("Заявка на привязку уже создана");
    expect(withoutLink).not.toContain("<a ");
    expect(withoutLink).toContain("Создать новую ссылку");
  });

  it("в связанном состоянии показывает устройство, аккаунт, ревизию, ошибку и кнопки действий", () => {
    const linked: SyncLocalStatusDTO = {
      ...LINKED,
      lastError: "Сеть недоступна"
    };
    const html = renderView({ status: linked, busy: "run" });
    expect(html).toContain("Рабочий ПК · Windows");
    expect(html).toContain("@alice_kz");
    expect(html).toContain(SERVER_URL);
    expect(html).toContain("РЕВИЗИЯ 3");
    expect(html).toContain(formatDateTime(NOW));
    expect(html).toContain(formatDateTime(NOW + 500));
    expect(html).toContain("Последняя ошибка: Сеть недоступна");
    expect(html).toContain("Автосинхронизация каждые 30 с. Сервер — источник истины.");
    expect(html).not.toContain("<input");
    expect(html).not.toContain("Ссылка готова");
    // Во время синхронизации кнопки заблокированы.
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>.*?Синхронизировать<\/button>/s);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>.*?Отвязать<\/button>/s);
    expect(html).toContain("spinner--sm");

    const unlinkedButtons = renderView({ status: { ...LINKED, lastError: null, lastSyncAt: null }, busy: null });
    expect(unlinkedButtons).toContain("ещё не было");
    expect(unlinkedButtons).not.toContain("disabled");

    const lwiBusy = renderView({ status: LINKED, busy: "unlink" });
    expect(lwiBusy).toMatch(/<button[^>]*disabled=""[^>]*>.*?Отвязать<\/button>/s);
  });

  it("показывает заметки об успехе и ошибке с нужными ролями и не рендерит ссылку у связанного пульта", () => {
    const ok = renderView({ status: LINKED, linkUrl: LINK_URL, note: { type: "ok", text: "Готово" } });
    expect(ok).toContain("notice notice--ok");
    expect(ok).toContain('role="status"');
    expect(ok).toContain("Готово");
    expect(ok).not.toContain(LINK_URL);

    const err = renderView({ status: UNLINKED, note: { type: "err", text: "Ошибка" } });
    expect(err).toContain("notice notice--err");
    expect(err).toContain('role="alert"');
    expect(err).toContain("Ошибка");
  });
});

describe("SyncConnect и isLocalSyncConsole", () => {
  function setWindow(hostname: string) {
    vi.stubGlobal("window", { location: { hostname } });
  }

  it("показывает панель только на локальных адресах пульта", () => {
    for (const hostname of ["localhost", "127.0.0.1", "[::1]"]) {
      setWindow(hostname);
      vi.mocked(isTelegramMiniApp).mockReturnValue(false);
      expect(isLocalSyncConsole(), hostname).toBe(true);
      const html = renderToStaticMarkup(createElement(SyncConnect));
      expect(html, hostname).toContain('aria-label="Синхронизация устройств с Telegram"');
    }

    for (const hostname of ["console.example.test", "sync.example.kz", "192.168.1.10", ""]) {
      setWindow(hostname);
      expect(isLocalSyncConsole(), hostname).toBe(false);
      expect(renderToStaticMarkup(createElement(SyncConnect)), hostname).toBe("");
    }
  });

  it("скрывает панель в Mini App даже на локальном адресе и без window", () => {
    setWindow("localhost");
    vi.mocked(isTelegramMiniApp).mockReturnValue(true);
    expect(isLocalSyncConsole()).toBe(false);
    expect(renderToStaticMarkup(createElement(SyncConnect))).toBe("");

    vi.stubGlobal("window", undefined);
    vi.mocked(isTelegramMiniApp).mockReturnValue(false);
    expect(isLocalSyncConsole()).toBe(false);
    expect(renderToStaticMarkup(createElement(SyncConnect))).toBe("");
    expect(vi.mocked(openExternalUrl)).not.toHaveBeenCalled();
  });
});
