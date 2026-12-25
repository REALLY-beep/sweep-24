import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SyncLocalStatusDTO } from "../../shared/sync";
import type { TelegramConnectionDTO } from "../../shared/telegram";
import { formatDateTime } from "../lib/format";
import type { SyncConnectState } from "../lib/syncConnect";
import { isTelegramMiniApp, openExternalUrl } from "../lib/telegram";
import { TelegramConnect, TelegramConnectView, type TelegramConnectViewProps } from "./TelegramConnect";

const apiMock = vi.hoisted(() => ({
  pairSync: vi.fn(),
  telegramRemoveConfiguration: vi.fn()
}));

vi.mock("../lib/api", () => ({ api: apiMock }));

vi.mock("../lib/telegram", () => ({
  getTelegramInitData: () => "",
  getTelegramMiniSession: () => "",
  setTelegramMiniSession: vi.fn(),
  isTelegramMiniApp: vi.fn(),
  openExternalUrl: vi.fn()
}));

const NOW = 1_800_000_000_000;
const SERVER_URL = "https://sync.example.kz";
const DEVICE_ID = `dev_${"A".repeat(22)}`;

const BASE_CONNECTION: TelegramConnectionDTO = {
  provider: "disabled",
  configured: false,
  linked: false,
  username: null,
  linkedAt: null,
  pairing: null,
  miniAppUrl: null,
  lastError: null
};

const PERSONAL_CONNECTION: TelegramConnectionDTO = {
  ...BASE_CONNECTION,
  provider: "personal",
  configured: true,
  linked: true,
  username: "sweep_test_bot",
  linkedAt: NOW
};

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
  revision: 4
};

const EMPTY_STATE: SyncConnectState = {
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

function renderView(
  partial: Partial<SyncConnectState> = {},
  props: Partial<TelegramConnectViewProps> = {}
): string {
  const state: SyncConnectState = { ...EMPTY_STATE, ...partial };
  return renderToStaticMarkup(createElement(TelegramConnectView, {
    state,
    connection: BASE_CONNECTION,
    platform: "windows",
    onRefreshSync: vi.fn(),
    onUrlChange: vi.fn(),
    onCodeChange: vi.fn(),
    onDeviceNameChange: vi.fn(),
    onPair: vi.fn(),
    onRunSync: vi.fn(),
    onUnlink: vi.fn(),
    onOpenBot: vi.fn(),
    ...props
  }));
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(isTelegramMiniApp).mockReturnValue(false);
});

afterEach(() => vi.unstubAllGlobals());

describe("TelegramConnect: QR и переход в существующего бота", () => {
  it("рисует локальный QR на @sweep24_kz_bot, кнопку открытия и шаги получения кода без мастера токена", () => {
    const html = renderView();
    expect(html).toContain('class="tg-connect__qr"');
    expect(html).toMatch(/<svg[^>]*role="img"[^>]*aria-label="QR-код для открытия @sweep24_kz_bot"/s);
    expect(html).toContain("<rect");
    expect(html).toMatch(/<path[^>]*d="M[^"]+"[^>]*fill="#000"/s);
    expect(html).toContain("Бот @sweep24_kz_bot");
    expect(html).toMatch(/<button\b[^>]*>.*?Открыть бота в Telegram<\/button>/s);
    expect(html).toContain("💻 Подключенные устройства");
    expect(html).toContain("➕ Подключить устройство");
    expect(html).not.toContain("@BotFather");
    expect(html).not.toContain("tg-token");
    expect(html).not.toContain("tg-mini-url");
    expect(html).not.toContain("Mini App");
    expect(html).not.toContain("Личный бот");
    expect(html).not.toContain("Сохранить и зайти");
  });

  it("обёртка TelegramConnect в SSR показывает тот же QR и кнопку бота, а не старую форму", () => {
    const html = renderToStaticMarkup(createElement(TelegramConnect, {
      status: BASE_CONNECTION,
      refresh: vi.fn()
    }));
    expect(html).toContain('aria-label="QR-код для открытия @sweep24_kz_bot"');
    expect(html).toContain("Открыть бота в Telegram");
    expect(html).not.toContain("@BotFather");
    expect(html).not.toContain("tg-token");
    expect(html).not.toContain("tg-mini-url");
  });
});

describe("TelegramConnectView (SSR)", () => {
  it("показывает загрузку, обновление и кнопку повтора без статуса", () => {
    const loading = renderView({ loading: true });
    expect(loading).toContain("Загружаю состояние синхронизации…");
    expect(loading).toContain("spinner");
    expect(loading).not.toContain("<input");

    const refreshing = renderView({ loading: true, loaded: true });
    expect(refreshing).toContain("Обновляю состояние синхронизации…");

    const failed = renderView({ loaded: true });
    expect(failed).toMatch(/<button\b[^>]*>.*?ПОВТОРИТЬ<\/button>/s);
    expect(failed).not.toContain("Загружаю состояние синхронизации…");
  });

  it("в несвязанном состоянии показывает поля адреса, кода и имени, черновики и кнопку «Подключить»", () => {
    const html = renderView({
      status: UNLINKED,
      urlDraft: " https://sync.example.kz ",
      codeDraft: "ABCD-EFGH",
      nameDraft: "  Мой ПК "
    });
    expect(html).toContain('id="tg-sync-url"');
    expect(html).toMatch(/<input[^>]*id="tg-sync-url"[^>]*value=" https:\/\/sync\.example\.kz "/);
    expect(html).toContain('id="tg-pair-code"');
    expect(html).toMatch(/<input[^>]*id="tg-pair-code"[^>]*value="ABCD-EFGH"/);
    expect(html).toContain('id="tg-device-name"');
    expect(html).toMatch(/<input[^>]*id="tg-device-name"[^>]*maxLength="64"[^>]*value="  Мой ПК "/i);
    expect(html).toContain("АДРЕС СЕРВЕРА СИНХРОНИЗАЦИИ");
    expect(html).toContain("КОД ИЗ БОТА");
    expect(html).toContain("НАЗВАНИЕ УСТРОЙСТВА");
    expect(html).toMatch(/<button\b[^>]*>.*?Подключить<\/button>/s);
    expect(html).not.toContain(">Синхронизировать<");
    expect(html).not.toContain(">Отвязать<");
    expect(html).not.toContain("РЕВИЗИЯ");
  });

  it("в несвязанном состоянии блокирует кнопку во время подключения и показывает заметки", () => {
    const busy = renderView({
      status: UNLINKED,
      urlDraft: SERVER_URL,
      codeDraft: "ABCD-EFGH",
      busy: "pair"
    });
    expect(busy).toMatch(/<button[^>]*disabled=""[^>]*>.*?Подключить<\/button>/s);
    expect(busy).toContain("spinner--sm");

    const ok = renderView({ status: UNLINKED, note: { type: "ok", text: "Готово" } });
    expect(ok).toContain("notice notice--ok");
    expect(ok).toContain('role="status"');
    expect(ok).toContain("Готово");

    const err = renderView({ status: UNLINKED, note: { type: "err", text: "Ошибка кода" } });
    expect(err).toContain("notice notice--err");
    expect(err).toContain('role="alert"');
    expect(err).toContain("Ошибка кода");
  });

  it("в связанном состоянии показывает устройство, аккаунт, сервер, ревизию, ошибку и кнопки синхронизации/отвязки", () => {
    const html = renderView({
      status: { ...LINKED, lastError: "Сеть недоступна" },
      busy: "run"
    });
    expect(html).toContain("Рабочий ПК · Windows");
    expect(html).toContain("@alice_kz");
    expect(html).toContain(SERVER_URL);
    expect(html).toContain("РЕВИЗИЯ 4");
    expect(html).toContain(formatDateTime(NOW));
    expect(html).toContain(formatDateTime(NOW + 500));
    expect(html).toContain("Последняя ошибка: Сеть недоступна");
    expect(html).toContain("Автосинхронизация каждые 30 с. Сервер — источник истины.");
    expect(html).not.toContain("<input");
    expect(html).not.toContain("Код из бота");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>.*?Синхронизировать<\/button>/s);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>.*?Отвязать<\/button>/s);
    expect(html).toContain("spinner--sm");

    const ready = renderView({
      status: { ...LINKED, lastError: null, lastSyncAt: null },
      busy: null
    });
    expect(ready).toContain("ещё не было");
    expect(ready).not.toContain("disabled");
    expect(ready).toContain(">Синхронизировать<");
    expect(ready).toContain(">Отвязать<");
  });

  it("показывает ошибку канала уведомлений и подтверждение удаления бота только для personal", () => {
    const alert = renderView(
      { status: UNLINKED },
      {
        connection: { ...PERSONAL_CONNECTION, lastError: "401: токен отклонён" },
        onAskRemove: vi.fn()
      }
    );
    expect(alert).toContain('class="tg-connect__alert" role="alert"');
    expect(alert).toContain("Канал уведомлений на этом ПК: 401: токен отклонён");
    expect(alert).toContain("Сохранённый на этом ПК токен не подходит. Подключение по коду из бота работает независимо.");
    expect(alert).toMatch(/<button\b[^>]*>Удалить бота с этого ПК<\/button>/);
    expect(alert).not.toContain("Заменить токен");
    expect(alert).not.toContain("Mini App");

    const rateLimit = renderView(
      { status: UNLINKED },
      {
        connection: { ...PERSONAL_CONNECTION, lastError: "429: превышен лимит Telegram" },
        onAskRemove: vi.fn()
      }
    );
    expect(rateLimit).toContain('class="tg-connect__alert" role="alert"');
    expect(rateLimit).not.toContain("не подходит");

    const undecryptable = renderView(
      { status: UNLINKED },
      {
        connection: { ...PERSONAL_CONNECTION, lastError: "Не удалось расшифровать токен" },
        onAskRemove: vi.fn()
      }
    );
    expect(undecryptable).toContain("Сохранённый на этом ПК токен не подходит");

    const withoutRemove = renderView(
      { status: UNLINKED },
      { connection: { ...PERSONAL_CONNECTION, lastError: "401: токен отклонён" } }
    );
    expect(withoutRemove).toContain('class="tg-connect__alert" role="alert"');
    expect(withoutRemove).not.toContain("Удалить бота с этого ПК");
  });

  it("показывает «Проверить связь» только для связанного personal-канала без ошибки и блокирует на время проверки", () => {
    const ready = renderView(
      { status: UNLINKED },
      { connection: PERSONAL_CONNECTION, onAskRemove: vi.fn(), onTest: vi.fn() }
    );
    expect(ready).toMatch(/<button\b[^>]*>.*?Проверить связь<\/button>/s);
    expect(ready).toContain("не чаще раза в 30 с");

    const busy = renderView(
      { status: UNLINKED },
      { connection: PERSONAL_CONNECTION, onTest: vi.fn(), testing: true }
    );
    expect(busy).toMatch(/<button[^>]*disabled=""[^>]*>.*?Проверить связь<\/button>/s);

    const withError = renderView(
      { status: UNLINKED },
      {
        connection: { ...PERSONAL_CONNECTION, lastError: "401: токен отклонён" },
        onTest: vi.fn()
      }
    );
    expect(withError).not.toContain("Проверить связь");

    for (const provider of ["legacy", "disabled"] as const) {
      const html = renderView(
        { status: UNLINKED },
        { connection: { ...PERSONAL_CONNECTION, provider }, onTest: vi.fn() }
      );
      expect(html, provider).not.toContain("Проверить связь");
    }
  });

  it("показывает подтверждение удаления канала и не выводит его для legacy/disabled", () => {
    const confirm = renderView(
      { status: UNLINKED },
      {
        connection: PERSONAL_CONNECTION,
        onAskRemove: vi.fn(),
        onConfirmRemove: vi.fn(),
        onCancelRemove: vi.fn(),
        confirmRemove: true,
        channelNote: { text: "Не удалось удалить бота", error: true }
      }
    );
    expect(confirm).toContain("Удалить бота с этого ПК?");
    expect(confirm).toMatch(/<button\b[^>]*>Подтвердить<\/button>/);
    expect(confirm).toMatch(/<button\b[^>]*>Отмена<\/button>/);
    expect(confirm).toContain('role="alert"');
    expect(confirm).toContain("Не удалось удалить бота");

    const busy = renderView(
      { status: UNLINKED },
      {
        connection: PERSONAL_CONNECTION,
        onAskRemove: vi.fn(),
        onConfirmRemove: vi.fn(),
        onCancelRemove: vi.fn(),
        confirmRemove: true,
        channelBusy: true
      }
    );
    expect(busy).toContain("Выполняется…");
    expect(busy).toMatch(/<button[^>]*disabled=""[^>]*>Подтвердить<\/button>/s);
    expect(busy).toMatch(/<button[^>]*disabled=""[^>]*>Отмена<\/button>/s);

    for (const provider of ["legacy", "disabled"] as const) {
      const html = renderView(
        { status: UNLINKED },
        {
          connection: { ...PERSONAL_CONNECTION, provider, lastError: "401: токен отклонён" },
          onAskRemove: vi.fn()
        }
      );
      expect(html, provider).not.toContain('class="tg-connect__alert"');
      expect(html, provider).not.toContain("Удалить бота с этого ПК");
      if (provider === "legacy") {
        expect(html).toContain("работает в режиме совместимости");
      }
    }
  });

  it("скрывает блок внутри Mini App даже на локальном адресе", () => {
    vi.mocked(isTelegramMiniApp).mockReturnValue(true);
    expect(renderToStaticMarkup(createElement(TelegramConnect, {
      status: BASE_CONNECTION,
      refresh: vi.fn()
    }))).toBe("");
    expect(renderToStaticMarkup(createElement(TelegramConnect, {
      status: PERSONAL_CONNECTION,
      refresh: vi.fn()
    }))).toBe("");
    expect(openExternalUrl).not.toHaveBeenCalled();
    expect(apiMock.telegramRemoveConfiguration).not.toHaveBeenCalled();
  });
});
