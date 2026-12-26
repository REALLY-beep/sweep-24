import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TELEGRAM_TRANSFER_MAX_BYTES, type TelegramConnectionDTO, type TelegramTransferFile } from "../../shared/telegram";
import type { TransferReport } from "../lib/api";
import {
  createDataTransferController,
  transferErrorMessage,
  type TransferSource
} from "../lib/dataTransfer";
import { isTelegramMiniApp } from "../lib/telegram";
import { DataTransfer, DataTransferView, type DataTransferViewProps } from "./DataTransfer";
import { SettingsView } from "../pages/console/SettingsView";

vi.mock("../lib/telegram", () => ({
  isTelegramMiniApp: vi.fn(() => false),
  getTelegramInitData: () => "",
  getTelegramMiniSession: () => "",
  setTelegramMiniSession: vi.fn(),
  openExternalUrl: vi.fn()
}));

const outlet = vi.hoisted(() => ({ context: null as unknown }));

vi.mock("react-router-dom", () => ({
  useOutletContext: () => outlet.context
}));

const REPORT: TransferReport = {
  watchlistsAdded: 2,
  watchlistsSkipped: 1,
  listingStatesApplied: 3,
  listingStatesSkipped: 4
};

const SAMPLE_FILE: TelegramTransferFile = {
  format: "sweep-transfer",
  version: 1,
  exportedAt: 1_700_000_000_000,
  mode: "olx",
  watchlists: [{ query: "тестовый товар", name: null, active: true, notify: true, minDiscountPct: null }],
  notificationSettings: {
    enabled: true,
    mode: "instant",
    digestMinutes: 60,
    quietHours: { enabled: false, start: "23:00", end: "08:00" },
    filter: "deals",
    minPrice: null,
    maxPrice: null,
    minDiscountPct: null,
    city: null
  },
  listingStates: []
};

const UNCONFIGURED_TELEGRAM: TelegramConnectionDTO = {
  provider: "disabled",
  configured: false,
  linked: false,
  username: null,
  linkedAt: null,
  pairing: null,
  miniAppUrl: null,
  lastError: null
};

const fetchMock = vi.fn();

function makeWindow(hostname = "localhost") {
  return {
    location: { hostname },
    setTimeout: (fn: () => void, ms?: number) => {
      // api.telegramExport откладывает освобождение blob-ссылки на 1000 мс.
      if (ms === 1000) {
        fn();
        return 0;
      }
      return globalThis.setTimeout(fn, ms) as unknown as number;
    },
    clearTimeout: (id: number) => globalThis.clearTimeout(id as unknown as ReturnType<typeof setTimeout>),
    sessionStorage: { getItem: () => null, setItem: () => undefined }
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

function source(value: unknown, opts: { size?: number; text?: () => Promise<string> } = {}): TransferSource {
  const raw = typeof value === "string" ? value : JSON.stringify(value);
  return {
    size: opts.size ?? new TextEncoder().encode(raw).byteLength,
    text: opts.text ?? (async () => raw)
  };
}

function poll(data: unknown = null) {
  return { data, error: null, lastSuccessAt: null, loading: data === null, refresh: vi.fn(), setData: vi.fn() };
}

function view(overrides: Partial<DataTransferViewProps> = {}) {
  const props: DataTransferViewProps = {
    context: "local",
    state: { preview: null, busy: null, note: null },
    onDownload: vi.fn(),
    onPick: vi.fn(),
    onApply: vi.fn(),
    onCancel: vi.fn(),
    ...overrides
  };
  return renderToStaticMarkup(createElement(DataTransferView, props));
}

function textOf(html: string): string {
  return html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("window", makeWindow("localhost"));
  vi.mocked(isTelegramMiniApp).mockReturnValue(false);
  outlet.context = {
    telegram: poll(UNCONFIGURED_TELEGRAM),
    stats: poll(null),
    watchlists: poll(null),
    coverage: poll(null)
  };
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("DataTransfer: отображение", () => {
  it("показывает блок «Перенос данных» с экспортом и импортом в локальном пульте без Telegram", () => {
    const html = renderToStaticMarkup(createElement(DataTransfer, { onImported: () => undefined }));
    expect(html).toContain('aria-label="Перенос данных"');
    expect(html).toContain("Скачать файл");
    expect(html).toContain("Выбрать файл");
    expect(html).toContain('type="file"');
    expect(html).toContain('accept=".json,application/json"');
    expect(html).toContain("sweep-transfer-v1.json");
    expect(html).toContain("1 МиБ");
    expect(html).toContain("Локальная база ПК и Mini App общие");
    expect(html).not.toContain("отдельные — обмен только через файл");
    expect(html).not.toContain("Подтвердить импорт");
  });

  it("SettingsView показывает Telegram, «Перенос данных» и переключатель Fast-режима даже без загруженных уведомлений", () => {
    const html = renderToStaticMarkup(createElement(SettingsView));
    expect(html).toContain("Telegram и очередь");
    expect(html).toContain("Бот @sweep24_kz_bot");
    expect(html).toContain("Открыть бота в Telegram");
    expect(html).toContain('aria-label="QR-код для открытия @sweep24_kz_bot"');
    expect(html).toContain("Перенос данных");
    expect(html).toContain("Скачать файл");
    expect(html).toContain("Выбрать файл");
    expect(html).toContain("Fast-режим");
    expect(html).toContain('aria-label="Включить или выключить fast-режим"');
    expect(html).not.toContain("Личный бот в Telegram");
    expect(html).not.toContain("Mini App на телефоне");
    expect(html).not.toContain("@BotFather");
    expect(html).not.toContain("tg-token");
    expect(html).not.toContain("Синхронизация с Telegram");
    expect(html).not.toContain("Привязать устройство");
  });

  it("в Mini App сохраняет импорт для текущего профиля и скрывает экспорт", () => {
    vi.mocked(isTelegramMiniApp).mockReturnValue(true);
    const html = renderToStaticMarkup(createElement(DataTransfer, { onImported: () => undefined }));
    expect(html).toContain("вашему профилю в Telegram");
    expect(html).toContain("Выбрать файл");
    expect(html).toContain('accept=".json,application/json"');
    expect(html).toContain("sweep-transfer-v1.json");
    expect(html).not.toContain("Скачать файл");
  });

  it("на удалённом веб-пульте вне Mini App показывает пояснение без кнопок", () => {
    vi.stubGlobal("window", makeWindow("console.example.test"));
    const html = renderToStaticMarkup(createElement(DataTransfer, { onImported: () => undefined }));
    expect(html).toContain("Перенос данных доступен в локальном пульте на ПК или через Telegram.");
    expect(html).not.toMatch(/<button\b|<input\b/);
  });
});

describe("DataTransfer: preview, подтверждение и отмена", () => {
  it("читает JSON, вызывает preview через fetch и показывает сводку", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(REPORT));
    const controller = createDataTransferController();
    await controller.pick(source(SAMPLE_FILE));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/telegram/import/preview");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual(SAMPLE_FILE);

    const state = controller.getState();
    expect(state.busy).toBeNull();
    expect(state.note).toBeNull();
    expect(state.preview?.report).toEqual(REPORT);

    const html = view({ state });
    expect(html).toContain("Новых поисков:");
    expect(html).toContain("<b>2</b>");
    expect(html).toContain("уже есть:");
    expect(html).toContain("<b>1</b>");
    expect(html).toContain("применится <b>3</b>");
    expect(html).toContain("пропущено <b>4</b>");
    expect(html).toContain("Правила уведомлений будут заменены.");
    expect(html).toContain("Подтвердить импорт");
    expect(html).toContain("Отмена");
  });

  it("подтверждает импорт, сбрасывает preview, показывает «Данные перенесены.» и вызывает onImported", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(REPORT)).mockResolvedValueOnce(jsonResponse(REPORT));
    const onImported = vi.fn();
    const controller = createDataTransferController({ onImported });
    await controller.pick(source(SAMPLE_FILE));
    const ok = await controller.apply();

    expect(ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(url).toBe("/api/telegram/import");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual(SAMPLE_FILE);

    const state = controller.getState();
    expect(state.preview).toBeNull();
    expect(state.busy).toBeNull();
    expect(state.note).toEqual({ type: "ok", text: "Данные перенесены." });
    expect(onImported).toHaveBeenCalledTimes(1);

    const html = view({ state });
    expect(html).toContain("Данные перенесены.");
    expect(html).not.toContain("Подтвердить импорт");
  });

  it("«Отмена» очищает preview", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(REPORT));
    const controller = createDataTransferController();
    await controller.pick(source(SAMPLE_FILE));
    expect(controller.getState().preview).not.toBeNull();
    controller.cancel();
    expect(controller.getState().preview).toBeNull();
    expect(controller.getState().note).toBeNull();
  });

  it("вызывает экспорт и показывает понятную ошибку при сбое скачивания", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const controller = createDataTransferController();
    await controller.download();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toBe("/api/telegram/export");
    const note = controller.getState().note;
    expect(note?.type).toBe("err");
    expect(note?.text).toContain("Не удалось скачать файл.");
    expect(controller.getState().busy).toBeNull();
  });

  it("скачивает sweep-transfer-v1.json при успешном экспорте", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(SAMPLE_FILE));
    const link = { href: "", download: "", click: vi.fn() };
    vi.stubGlobal("document", { createElement: vi.fn(() => link) });
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test");
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    try {
      const controller = createDataTransferController();
      await controller.download();
      expect(String(fetchMock.mock.calls[0][0])).toBe("/api/telegram/export");
      expect(link.download).toBe("sweep-transfer-v1.json");
      expect(link.click).toHaveBeenCalledTimes(1);
      expect(controller.getState().note).toBeNull();
    } finally {
      createObjectURL.mockRestore();
      revokeObjectURL.mockRestore();
    }
  });
});

describe("DataTransfer: ошибки и блокировки", () => {
  it("отклоняет файл больше 1 МиБ без чтения и запроса", async () => {
    const text = vi.fn(async () => JSON.stringify(SAMPLE_FILE));
    const controller = createDataTransferController();
    await controller.pick({ size: TELEGRAM_TRANSFER_MAX_BYTES + 1, text });
    expect(text).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(controller.getState().preview).toBeNull();
    expect(controller.getState().note).toEqual({ type: "err", text: "Файл больше 1 МиБ." });
  });

  it("сообщает о невалидном JSON и не выводит содержимое файла", async () => {
    const controller = createDataTransferController();
    await controller.pick(source("RAW_FILE_FRAGMENT {broken"));
    expect(fetchMock).not.toHaveBeenCalled();
    const note = controller.getState().note;
    expect(note).toEqual({ type: "err", text: "Файл не является корректным JSON." });
    const html = view({ state: controller.getState() });
    expect(html).not.toContain("RAW_FILE_FRAGMENT");
  });

  it("объясняет неподходящий формат или режим при ответе 400 и не светит сырые фрагменты", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: "RAW_SERVER_FRAGMENT" }, 400));
    const controller = createDataTransferController();
    await controller.pick(source({ ...SAMPLE_FILE, mode: "demo", marker: "RAW_FILE_FRAGMENT" }));
    const note = controller.getState().note;
    expect(note?.type).toBe("err");
    expect(note?.text).toContain("sweep-transfer-v1.json");
    expect(note?.text).toContain("из того же режима (OLX или демо)");
    expect(note?.text).not.toContain("RAW_");
    expect(controller.getState().preview).toBeNull();
    const html = view({ state: controller.getState() });
    expect(html).not.toContain("RAW_SERVER_FRAGMENT");
    expect(html).not.toContain("RAW_FILE_FRAGMENT");
  });

  it("показывает ошибку размера при ответе 413 без сырого текста", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: "RAW_SERVER_413" }, 413));
    const controller = createDataTransferController();
    await controller.pick(source(SAMPLE_FILE));
    const note = controller.getState().note;
    expect(note).toEqual({ type: "err", text: "Файл больше 1 МиБ." });
    expect(view({ state: controller.getState() })).not.toContain("RAW_SERVER_413");
  });

  it("показывает понятную ошибку при сетевом сбое и таймауте", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const controller = createDataTransferController();
    await controller.pick(source(SAMPLE_FILE));
    expect(controller.getState().note?.text).toContain("Не удалось проверить файл.");
    expect(controller.getState().note?.text).toContain("Нет связи с API");

    fetchMock.mockRejectedValueOnce(Object.assign(new Error("The operation was aborted"), { name: "AbortError" }));
    const timedOut = createDataTransferController();
    await timedOut.pick(source(SAMPLE_FILE));
    expect(timedOut.getState().note?.text).toContain("Нет связи с API");

    expect(transferErrorMessage(Object.assign(new Error("aborted"), { name: "AbortError" }), "apply")).toContain(
      "Нет связи с API"
    );
  });

  it("при ошибке импорта сохраняет preview и не вызывает onImported", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(REPORT)).mockResolvedValueOnce(jsonResponse({ error: "RAW_IMPORT" }, 400));
    const onImported = vi.fn();
    const controller = createDataTransferController({ onImported });
    await controller.pick(source(SAMPLE_FILE));
    const ok = await controller.apply();
    expect(ok).toBe(false);
    expect(onImported).not.toHaveBeenCalled();
    expect(controller.getState().preview).not.toBeNull();
    expect(controller.getState().note?.text).toContain("sweep-transfer-v1.json");
    expect(controller.getState().note?.text).not.toContain("RAW_IMPORT");
  });

  it("при несохранённых изменениях блокирует подтверждение, но разрешает выбор файла и preview", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(REPORT));
    const onImported = vi.fn();
    const controller = createDataTransferController({ isDirty: () => true, onImported });
    await controller.pick(source(SAMPLE_FILE));
    expect(controller.getState().preview?.report).toEqual(REPORT);

    const applied = await controller.apply();
    expect(applied).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onImported).not.toHaveBeenCalled();
    expect(controller.getState().preview).not.toBeNull();

    const html = view({ state: controller.getState(), dirty: true });
    const visible = textOf(html);
    expect(visible).toContain("Сначала сохраните или сбросьте изменения");
    expect(visible).toContain("Выбрать файл");
    expect(html).toMatch(/<button\b[^>]*disabled=""[^>]*>.*?Подтвердить импорт<\/button>/s);
    expect((html.match(/disabled=""/g) ?? []).length).toBe(1);
    expect(html).toContain('accept=".json,application/json"');
  });
});
