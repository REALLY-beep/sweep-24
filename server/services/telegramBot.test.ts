import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { getMeta, openDb, recordListingPriceChange, setMeta, type Db } from "../db";
import { DEFAULT_NOTIFICATION_SETTINGS } from "../../shared/notifications";
import { TELEGRAM_META as K } from "../../shared/telegram";
import { TELEGRAM_DEVICE_LINK_TTL_MS, type DeviceLinkStartDTO } from "../../shared/devices";
import { confirmDeviceLink, createDeviceLinkRequest, exchangeDevicePairCode, listDevices, pollDeviceLink } from "./deviceAuth";
import { getFastModeState } from "./fastMode";
import { getNotificationSettings, patchNotificationSettings } from "./notifications";
import { getUserProfile } from "./profiles";
import { createWatchlist, getWatchlists } from "./queries";
import type { SecretCipher } from "./telegramConnection";
import { createTelegramBot, parsePriceInput } from "./telegramBot";

const NOW = 1_800_000_000_000;

const cipher: SecretCipher = {
  encrypt: (plain) => `enc:${plain}`,
  decrypt: (value) => value.replace(/^enc:/, "")
};

interface Call {
  method: string;
  body: Record<string, unknown>;
}

type Update = Record<string, unknown>;
type Button = { text: string; callback_data?: string; web_app?: { url: string } };
type Markup = { inline_keyboard: Button[][] };

function msg(id: number, text: string, userId = 42): Update {
  return { update_id: id, message: { from: { id: userId }, chat: { type: "private", id: userId }, text } };
}

function cb(id: number, data: string, userId = 42): Update {
  return {
    update_id: id,
    callback_query: {
      id: `cb-${id}`,
      from: { id: userId },
      data,
      message: { message_id: 10, chat: { type: "private", id: userId } }
    }
  };
}

async function runUpdates(
  updates: Update[],
  opts: {
    setup?: (db: Db) => void;
    holdEdit?: boolean;
    fileJson?: string;
    onFastModeChanged?: () => void | Promise<void>;
  } = {}
) {
  const db = openDb(":memory:");
  setMeta(db, K.provider, "personal");
  setMeta(db, K.username, "sweep_test_bot");
  setMeta(db, K.token, cipher.encrypt("123456:ABCDEFGHIJ"));
  setMeta(db, K.owner, "42");
  setMeta(db, K.chat, "42");
  setMeta(db, K.mini, "https://example.test/");
  opts.setup?.(db);

  const calls: Call[] = [];
  let getUpdatesCount = 0;
  let resolveIdle!: () => void;
  const idle = new Promise<void>((resolve) => {
    resolveIdle = resolve;
  });

  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = url.slice(url.lastIndexOf("/") + 1);
    const body = init?.body && typeof init.body === "string"
      ? JSON.parse(init.body) as Record<string, unknown>
      : {};
    calls.push({ method, body });
    if (url.includes("/file/bot")) {
      return new Response(opts.fileJson ?? "", { status: 200 });
    }
    if (method === "getFile") {
      return Response.json({
        ok: true,
        result: { file_path: "documents/settings.json", file_size: Buffer.byteLength(opts.fileJson ?? "") }
      });
    }
    if (method === "editMessageText" && opts.holdEdit) {
      return await new Promise<Response>((_, reject) => {
        const signal = init?.signal;
        const abort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        if (signal?.aborted) return abort();
        signal?.addEventListener("abort", abort, { once: true });
      });
    }
    if (method === "getUpdates") {
      getUpdatesCount++;
      const result = getUpdatesCount === 1 ? updates : [];
      if (getUpdatesCount >= 2) resolveIdle();
      return new Response(JSON.stringify({ ok: true, result }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
  }) as typeof fetch;

  const bot = createTelegramBot(db, {
    mode: "olx",
    secretCipher: cipher,
    fetchImpl: fakeFetch,
    onFastModeChanged: opts.onFastModeChanged
  });
  bot.start();
  await Promise.race([
    idle,
    new Promise((_, reject) => setTimeout(() => reject(new Error("callback timeout")), 5000))
  ]);
  bot.stop();
  await bot.whenIdle();
  return { db, calls };
}

const flatButtons = (markup: unknown): Button[] =>
  (markup as Markup).inline_keyboard.flat();

describe("Telegram-бот: меню и настройки", () => {
  it("/start присылает главное меню ровно из четырёх кнопок, а «Статус» открывает поиски и пульт", async () => {
    const { calls } = await runUpdates([msg(1, "/start"), cb(2, "status")]);

    // Опрос через long polling: Telegram держит запрос, пока не придёт сообщение.
    const polls = calls.filter((c) => c.method === "getUpdates");
    expect(polls.length).toBeGreaterThan(0);
    expect(polls.every((c) => c.body.timeout === 25)).toBe(true);

    const menuCall = calls.find((c) => c.method === "setChatMenuButton" && c.body.chat_id === undefined);
    expect(menuCall?.body).toEqual({
      menu_button: { type: "web_app", text: "App", web_app: { url: "https://example.test/" } }
    });
    const defaultMenu = calls.find((c) => c.method === "setChatMenuButton" && c.body.chat_id === 42);
    expect(defaultMenu?.body).toEqual({ chat_id: 42, menu_button: { type: "default" } });

    const sent = calls.find((c) => c.method === "sendMessage");
    expect(sent).toBeDefined();
    const mainButtons = flatButtons(sent!.body.reply_markup);
    expect(mainButtons.map((b) => b.callback_data)).toEqual(["status", "alerts", "settings", "devices"]);
    expect(mainButtons[3].text).toBe("💻 Подключенные устройства");
    expect(mainButtons.every((b) => !b.web_app)).toBe(true);

    const editedCall = calls.find((c) => c.method === "editMessageText");
    expect(editedCall).toBeDefined();
    const answerIndex = calls.findIndex((c) => c.method === "answerCallbackQuery");
    const editIndex = calls.findIndex((c) => c.method === "editMessageText");
    expect(answerIndex).toBeGreaterThanOrEqual(0);
    expect(answerIndex).toBeLessThan(editIndex);
    expect(String(editedCall!.body.text)).toContain("активных поисков");
    const statusButtons = flatButtons(editedCall!.body.reply_markup);
    expect(statusButtons.some((b) => b.callback_data === "searches")).toBe(true);
    expect(statusButtons.some((b) => b.web_app?.url === "https://example.test/")).toBe(true);
  });

  it("на любое обычное или неизвестное сообщение подсказывает написать /start", async () => {
    const { calls } = await runUpdates([msg(1, "привет"), msg(2, "/unknown")]);
    const sent = calls.filter((c) => c.method === "sendMessage");
    expect(sent).toHaveLength(2);
    for (const message of sent) {
      expect(String(message.body.text)).toContain("/start");
      expect(flatButtons(message.body.reply_markup)).toHaveLength(4);
    }
  });

  it("открывает второму аккаунту меню, свои поиски и отдельный ввод настроек", async () => {
    const { calls, db } = await runUpdates([{
      update_id: 1,
      message: { from: { id: 43, username: "friend", first_name: "Друг" }, chat: { type: "private", id: 43 }, text: "/start" }
    }, msg(2, "/searches", 43), cb(3, "price:min", 43), msg(4, "10к"), msg(5, "50к", 43)], {
      setup: db => {
        createWatchlist(db, "ноутбук", 1);
        createWatchlist(db, "playstation 5", 1, {}, "43");
      }
    });
    const friend = calls.filter((c) => c.method === "sendMessage" && c.body.chat_id === 43);
    expect(flatButtons(friend[0].body.reply_markup)).toHaveLength(4);
    expect(String(friend[1].body.text)).toContain("playstation 5");
    expect(String(friend[1].body.text)).not.toContain("ноутбук");
    expect(getUserProfile(db, "43")).toMatchObject({ chatId: "43", username: "friend", firstName: "Друг" });
    expect(getNotificationSettings(db).minPrice).toBeNull();
    expect(getNotificationSettings(db, "43").minPrice).toBe(50_000);
  });

  it("принимает JSON настроек сразу документом, без команды /import, и применяет после подтверждения", async () => {
    const transfer = JSON.stringify({
      format: "sweep-transfer", version: 1, exportedAt: 1, mode: "olx",
      watchlists: [{ query: "ноутбук", name: "ноут", active: true, notify: true, minDiscountPct: null }],
      notificationSettings: { ...DEFAULT_NOTIFICATION_SETTINGS, filter: "deals" },
      listingStates: []
    });
    const update: Update = {
      update_id: 1,
      message: {
        from: { id: 43 }, chat: { type: "private", id: 43 },
        document: { file_id: "doc-1", file_name: "sweep-transfer-v1.json", file_size: transfer.length }
      }
    };
    const { calls, db } = await runUpdates([update, msg(2, "/confirm_import"), msg(3, "/confirm_import", 43)], { fileJson: transfer });
    const sent = calls.filter((c) => c.method === "sendMessage").map((c) => String(c.body.text));
    expect(sent[0]).toContain("Новых поисков: 1");
    expect(sent[0]).toContain("/confirm_import");
    expect(sent[1]).toContain("Сначала отправьте файл");
    expect(sent[2]).toContain("Добавлено поисков: 1");
    expect(getNotificationSettings(db).filter).not.toBe("deals");
    expect(getNotificationSettings(db, "43").filter).toBe("deals");
    expect(getWatchlists(db)).toEqual([]);
    expect(getWatchlists(db, "43").map(w => w.query)).toEqual(["ноутбук"]);
  });

  it("callback отвечает сразу и не ждёт зависшего редактирования сообщения", async () => {
    const { calls } = await runUpdates([cb(1, "settings")], { holdEdit: true });
    const answerIndex = calls.findIndex((c) => c.method === "answerCallbackQuery");
    const editIndex = calls.findIndex((c) => c.method === "editMessageText");
    expect(answerIndex).toBeGreaterThanOrEqual(0);
    expect(editIndex).toBeGreaterThan(answerIndex);
    expect(calls.filter((c) => c.method === "getUpdates").length).toBeGreaterThanOrEqual(2);
  });

  it("внутри разделов доступны прежние функции и экраны фильтра/цены", async () => {
    const { calls } = await runUpdates([
      cb(1, "settings"),
      cb(2, "notify_filter"),
      cb(3, "alerts"),
      cb(4, "favorites"),
      cb(5, "price")
    ]);
    const edits = calls.filter((c) => c.method === "editMessageText");
    expect(edits).toHaveLength(5);

    const settingsButtons = flatButtons(edits[0].body.reply_markup).map((b) => b.callback_data);
    expect(settingsButtons).toEqual(
      expect.arrayContaining(["notify_filter", "price", "pause", "export", "import", "menu"])
    );
    expect(String(edits[0].body.text)).toContain("Какие: все");
    expect(String(edits[0].body.text)).toContain("Цена: без ограничений");

    const filterButtons = flatButtons(edits[1].body.reply_markup).map((b) => b.callback_data);
    expect(filterButtons).toEqual(expect.arrayContaining(["filter:all", "filter:deals"]));
    expect(String(edits[1].body.text)).toContain("Какие уведомления");

    const alertsButtons = flatButtons(edits[2].body.reply_markup).map((b) => b.callback_data);
    expect(alertsButtons).toContain("favorites");

    const favoritesButtons = flatButtons(edits[3].body.reply_markup).map((b) => b.callback_data);
    expect(favoritesButtons).toContain("alerts");

    const priceButtons = flatButtons(edits[4].body.reply_markup).map((b) => b.callback_data);
    expect(priceButtons).toEqual(expect.arrayContaining(["price:min", "price:max", "price:reset", "settings"]));
  });

  it("команда /settings присылает настройки с кнопками фильтра, цены, паузы, экспорта и импорта", async () => {
    const { calls } = await runUpdates([msg(1, "/settings")]);
    const sent = calls.find((c) => c.method === "sendMessage");
    expect(sent).toBeDefined();
    expect(String(sent!.body.text)).toContain("Уведомления: вкл");
    const buttons = flatButtons(sent!.body.reply_markup).map((b) => b.callback_data);
    expect(buttons).toEqual(
      expect.arrayContaining(["notify_filter", "price", "pause", "export", "import", "menu"])
    );
  });

  it("выбор «только выгодные» сохраняется, а «все» возвращает показ всех лотов", async () => {
    const deals = await runUpdates([cb(1, "filter:deals")]);
    expect(getNotificationSettings(deals.db).filter).toBe("deals");
    const dealsEdit = deals.calls.find((c) => c.method === "editMessageText");
    expect(String(dealsEdit!.body.text)).toContain("Сейчас: только выгодные");
    expect(JSON.stringify(dealsEdit!.body.reply_markup)).toContain("✓ Только выгодные");

    const all = await runUpdates([cb(1, "filter:all")], {
      setup: (db) => patchNotificationSettings(db, { filter: "deals" })
    });
    expect(getNotificationSettings(all.db).filter).toBe("all");
    const allEdit = all.calls.find((c) => c.method === "editMessageText");
    expect(String(allEdit!.body.text)).toContain("Сейчас: все");
  });

  it("цена «от» и «до» вводится следующим сообщением, с суффиксом «к» и сбросом", async () => {
    const { db, calls } = await runUpdates([
      cb(1, "price:min"),
      msg(2, "50 000 ₸"),
      cb(3, "price:max"),
      msg(4, "120к")
    ]);
    expect(getNotificationSettings(db)).toMatchObject({ minPrice: 50_000, maxPrice: 120_000 });
    expect(getMeta(db, K.input)).toBeNull();

    const prompt = calls.filter((c) => c.method === "editMessageText").find((c) =>
      String(c.body.text).includes("минимальную цену")
    );
    expect(prompt).toBeDefined();
    const replies = calls.filter((c) => c.method === "sendMessage").map((c) => String(c.body.text));
    expect(replies.some((t) => t.includes("Минимальная цена: 50 000 ₸"))).toBe(true);
    const maxReply = calls.filter((c) => c.method === "sendMessage").find((c) =>
      String(c.body.text).includes("Максимальная цена: 120 000 ₸")
    );
    expect(maxReply).toBeDefined();
    const priceButtons = flatButtons(maxReply!.body.reply_markup).map((b) => b.callback_data);
    expect(priceButtons).toEqual(expect.arrayContaining(["price:min", "price:max", "price:reset"]));

    const reset = await runUpdates([cb(1, "price:reset")], {
      setup: (db) => patchNotificationSettings(db, { minPrice: 10_000, maxPrice: 20_000 })
    });
    expect(getNotificationSettings(reset.db)).toMatchObject({ minPrice: null, maxPrice: null });

    const resetMin = await runUpdates([cb(1, "price:min"), msg(2, "сброс")], {
      setup: (db) => patchNotificationSettings(db, { minPrice: 10_000, maxPrice: 20_000 })
    });
    expect(getNotificationSettings(resetMin.db)).toMatchObject({ minPrice: null, maxPrice: 20_000 });
  });

  it("ошибки ввода и min > max показываются, ввод остаётся активным до сброса", async () => {
    const { db, calls } = await runUpdates([
      cb(1, "price:min"),
      msg(2, "abc"),
      msg(3, "200000"),
      msg(4, "-")
    ], {
      setup: (db) => patchNotificationSettings(db, { maxPrice: 100_000 })
    });
    expect(getNotificationSettings(db)).toMatchObject({ minPrice: null, maxPrice: 100_000 });
    expect(getMeta(db, K.input)).toBeNull();

    const replies = calls.filter((c) => c.method === "sendMessage").map((c) => String(c.body.text));
    expect(replies.some((t) => t.includes("Не понял цену"))).toBe(true);
    expect(replies.some((t) => t.includes("Минимальная цена не может быть больше максимальной"))).toBe(true);
    expect(replies.some((t) => t.includes("Минимальная цена сброшена"))).toBe(true);
  });

  it("callback и команда сбрасывают ожидаемый ввод цены", async () => {
    const { db, calls } = await runUpdates([
      cb(1, "price:min"),
      cb(2, "menu"),
      msg(3, "12345"),
      cb(4, "price:min"),
      msg(5, "/status"),
      msg(6, "54321")
    ]);
    expect(getNotificationSettings(db).minPrice).toBeNull();
    expect(getMeta(db, K.input)).toBeNull();
    const replies = calls.filter((c) => c.method === "sendMessage").map((c) => String(c.body.text));
    expect(replies.some((t) => t.includes("Минимальная цена:"))).toBe(false);
    expect(replies.some((t) => t.includes("активных поисков"))).toBe(true);
  });
});

describe("Telegram-бот: fast-режим и старая цена", () => {
  it("показывает статус fast-режима в /status и /settings, переключает кнопкой и /fast, уведомляя runtime", async () => {
    const changed = vi.fn();
    const { db, calls } = await runUpdates([
      msg(1, "/status"),
      msg(2, "/settings"),
      cb(3, "fast_mode"),
      cb(4, "fast_mode"),
      msg(5, "/fast")
    ], { onFastModeChanged: changed });

    const sent = calls.filter((c) => c.method === "sendMessage");
    expect(sent).toHaveLength(3);
    expect(String(sent[0].body.text)).toContain("Fast-режим: выкл");
    expect(String(sent[1].body.text)).toContain("Fast-режим: выкл");
    expect(flatButtons(sent[1].body.reply_markup).map((b) => b.callback_data)).toContain("fast_mode");
    expect(String(sent[2].body.text)).toContain("Fast-режим включён");
    expect(String(sent[2].body.text)).toContain("Fast-режим: вкл");

    const edits = calls.filter((c) => c.method === "editMessageText");
    expect(edits).toHaveLength(2);
    expect(String(edits[0].body.text)).toContain("Fast-режим включён");
    expect(String(edits[0].body.text)).toContain("Fast-режим: вкл");
    expect(flatButtons(edits[0].body.reply_markup).some((b) => b.text.includes("Fast-режим: вкл"))).toBe(true);
    expect(String(edits[1].body.text)).toContain("Fast-режим выключен");
    expect(String(edits[1].body.text)).toContain("Fast-режим: выкл");

    expect(changed).toHaveBeenCalledTimes(3);
    expect(getFastModeState(db).enabled).toBe(true);

    const explicit = await runUpdates([msg(1, "/fast выкл"), msg(2, "/fast вкл"), msg(3, "/fast"), msg(4, "/fast maybe")]);
    expect(getFastModeState(explicit.db).enabled).toBe(false);
    const replies = explicit.calls.filter((c) => c.method === "sendMessage").map((c) => String(c.body.text));
    expect(replies[0]).toContain("Fast-режим выключен");
    expect(replies[1]).toContain("Fast-режим включён");
    expect(replies[2]).toContain("Fast-режим выключен");
    expect(replies[3]).toContain("/fast вкл");
  });

  it("fast-режим общий для двух аккаунтов, а /alerts и /favorites показывают старую цену только свои лоты", async () => {
    const changed = vi.fn();
    const { db, calls } = await runUpdates([
      cb(1, "fast_mode", 43),
      msg(2, "/status"),
      msg(3, "/alerts"),
      msg(4, "/favorites"),
      msg(5, "/alerts", 43),
      msg(6, "/favorites", 43)
    ], {
      onFastModeChanged: changed,
      setup: (db) => {
        createWatchlist(db, "iphone 13", 1);
        createWatchlist(db, "ноутбук", 1, {}, "43");
        const insertLot = (id: string, title: string, price: number, favorite: boolean) => {
          db.prepare(`INSERT INTO listings(id, source, external_id, url, title, description, price, city, condition,
            seller_name, posted_at, caught_at, latency_ms, valuation_json, created_at, favorite)
            VALUES (?, 'olx', ?, ?, ?, '', ?, 'Алматы', 'good', 'Продавец', ?, ?, 0, '{}', ?, ?)`)
            .run(id, id, `https://www.olx.kz/d/${id}`, title, price, NOW - 5000, NOW - 1000, NOW, favorite ? 1 : 0);
        };
        insertLot("lot-owner", "iPhone 13 128GB", 200_000, true);
        db.prepare("INSERT INTO listing_price_history(listing_id, price, old_price, observed_at, kind) VALUES (?, ?, NULL, ?, 'initial')")
          .run("lot-owner", 200_000, NOW - 5000);
        db.prepare("UPDATE listings SET price = 150000 WHERE id = 'lot-owner'").run();
        recordListingPriceChange(db, "lot-owner", 200_000, 150_000, NOW);
        const ownerWatchlist = getWatchlists(db)[0].id;
        db.prepare("INSERT INTO alerts(listing_id, watchlist_id, created_at) VALUES ('lot-owner', ?, ?)")
          .run(ownerWatchlist, NOW);
        insertLot("lot-friend", "Ноутбук ASUS", 180_000, false);
        db.prepare("INSERT INTO user_listing_states(user_id, listing_id, favorite, status, updated_at) VALUES ('43', 'lot-friend', 1, 'new', ?)")
          .run(NOW);
        const friendWatchlist = getWatchlists(db, "43")[0].id;
        db.prepare("INSERT INTO alerts(listing_id, watchlist_id, created_at) VALUES ('lot-friend', ?, ?)")
          .run(friendWatchlist, NOW);
      }
    });

    expect(getMeta(db, "fast_mode")).toBe("1");
    expect(changed).toHaveBeenCalledTimes(1);
    const sent = calls.filter((c) => c.method === "sendMessage");
    const ownerStatus = String(sent.find((c) => c.body.chat_id === 42 && String(c.body.text).includes("активных поисков"))?.body.text);
    expect(ownerStatus).toContain("Fast-режим: вкл");
    const ownerAlerts = String(sent.filter((c) => c.body.chat_id === 42)[1].body.text);
    expect(ownerAlerts).toContain("iPhone 13 128GB");
    expect(ownerAlerts).toContain("▼ было 200 000 ₸ → 150 000 ₸ (−25.0%)");
    expect(ownerAlerts).not.toContain("Ноутбук ASUS");
    const ownerFavorites = String(sent.filter((c) => c.body.chat_id === 42)[2].body.text);
    expect(ownerFavorites).toContain("▼ было 200 000 ₸ → 150 000 ₸ (−25.0%)");
    const friendMessages = sent.filter((c) => c.body.chat_id === 43).map((c) => String(c.body.text));
    expect(friendMessages).toHaveLength(2);
    for (const text of friendMessages) {
      expect(text).toContain("Ноутбук ASUS");
      expect(text).not.toContain("iPhone 13 128GB");
      expect(text).not.toContain("▼ было");
    }
  });
});

describe("Telegram-бот: устройства и привязка пульта", () => {
  function codeFromUrl(url: string): string {
    return new URL(url).searchParams.get("start") ?? "";
  }

  it("показывает «Подключенные устройства» в настройках, команду /devices, кнопку подключения и пустой список", async () => {
    const { calls } = await runUpdates([msg(1, "/settings"), cb(2, "devices"), msg(3, "/devices")]);

    const settingsMessage = calls.find((c) => c.method === "sendMessage" && String(c.body.text).includes("Уведомления:"));
    expect(settingsMessage).toBeDefined();
    const settingsButtons = flatButtons(settingsMessage!.body.reply_markup);
    expect(settingsButtons.find((b) => b.callback_data === "devices")?.text).toBe("💻 Подключенные устройства");

    const deviceEdit = calls.find((c) => c.method === "editMessageText");
    expect(deviceEdit).toBeDefined();
    expect(String(deviceEdit!.body.text)).toContain("💻 Подключенные устройства");
    expect(String(deviceEdit!.body.text)).toContain("Пока нет привязанных устройств.");
    const editButtons = flatButtons(deviceEdit!.body.reply_markup);
    expect(editButtons.map((b) => b.callback_data)).toEqual(["devices", "settings", "pair_new", "menu"]);
    expect(editButtons.find((b) => b.callback_data === "pair_new")?.text).toBe("➕ Подключить устройство");

    const devicesReply = calls.find(
      (c) => c.method === "sendMessage" && String(c.body.text).includes("Подключенные устройства")
    );
    expect(devicesReply).toBeDefined();
    expect(String(devicesReply!.body.text)).toContain("Пока нет привязанных устройств.");
    expect(String(devicesReply!.body.text)).toContain("➕ Подключить устройство");
    expect(flatButtons(devicesReply!.body.reply_markup).map((b) => b.callback_data)).toEqual([
      "devices",
      "settings",
      "pair_new",
      "menu"
    ]);
  });

  it("pair_new создаёт одноразовый код, показывает его с TTL и адрес сервера без #pair= и хранит только хеш", async () => {
    const { calls, db } = await runUpdates([cb(1, "pair_new")]);

    const answer = calls.find((c) => c.method === "answerCallbackQuery");
    expect(String(answer?.body.text)).toBe("Код создан");
    const edit = calls.find((c) => c.method === "editMessageText");
    expect(edit).toBeDefined();
    const text = String(edit!.body.text);
    expect(text).toContain("➕ Подключить устройство");
    const match = text.match(/Код: ([A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4})/);
    expect(match).not.toBeNull();
    const code = match![1];
    expect(text).toContain("10 минут");
    expect(text).toContain("Адрес сервера синхронизации:\nhttps://example.test");
    expect(text).not.toContain("#pair=");
    expect(text).not.toContain(`https://example.test/`);
    expect(text).toContain("введите код в поле «Код из бота»");
    expect(flatButtons(edit!.body.reply_markup).map((b) => b.callback_data)).toEqual([
      "pair_new",
      "devices",
      "menu"
    ]);
    expect(flatButtons(edit!.body.reply_markup)[0].text).toBe("🔄 Новый код");

    const rows = db.prepare("SELECT * FROM device_pair_codes").all() as Record<string, unknown>[];
    expect(rows).toHaveLength(1);
    expect(rows[0].telegram_user_id).toBe("42");
    expect(rows[0].code_hash).toBe(createHash("sha256").update(code.replace("-", "")).digest("hex"));
    expect(JSON.stringify(rows)).not.toContain(code);
    expect(JSON.stringify(rows)).not.toContain(code.replace("-", ""));

    const linked = exchangeDevicePairCode(db, code, "ПК из кода", "windows", Date.now());
    expect(linked.status).toBe("linked");
    expect(linked.device).toMatchObject({ name: "ПК из кода", platform: "windows", telegramUserId: "42" });
    expect(db.prepare("SELECT COUNT(*) AS n FROM device_pair_codes").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM devices").get()).toEqual({ n: 1 });
    expect(listDevices(db, "42").map((d) => d.name)).toEqual(["ПК из кода"]);
  });

  it("pair_new показывает только origin сервера, даже если в miniAppUrl есть путь, параметры и хеш", async () => {
    const { calls } = await runUpdates([cb(1, "pair_new")], {
      setup: (db) => setMeta(db, K.mini, "https://sync.example.kz:8443/console?x=1#pair=OLD")
    });

    const text = String(calls.find((c) => c.method === "editMessageText")!.body.text);
    expect(text).toContain("Адрес сервера синхронизации:\nhttps://sync.example.kz:8443");
    expect(text).not.toContain("/console");
    expect(text).not.toContain("?x=1");
    expect(text).not.toContain("#pair=");
  });

  it("pair_new без Mini App показывает код и инструкцию без адреса и ссылки", async () => {
    const { calls, db } = await runUpdates([cb(1, "pair_new")], {
      setup: (db) => setMeta(db, K.mini, "")
    });

    expect(String(calls.find((c) => c.method === "answerCallbackQuery")?.body.text)).toBe("Код создан");
    const edit = calls.find((c) => c.method === "editMessageText");
    const text = String(edit!.body.text);
    expect(text).toMatch(/Код: [A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}/);
    expect(text).toContain("10 минут");
    expect(text).not.toContain("#pair=");
    expect(text).not.toContain("https://");
    expect(text).not.toContain("Адрес сервера синхронизации:\n");
    expect(text).toContain("укажите адрес сервера синхронизации и введите код в поле «Код из бота»");
    expect(flatButtons(edit!.body.reply_markup).map((b) => b.callback_data)).toEqual([
      "pair_new",
      "devices",
      "menu"
    ]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM device_pair_codes").get()).toEqual({ n: 1 });
  });

  it("/start dl_<код> показывает подтверждение, а кнопка «Подтвердить» привязывает устройство", async () => {
    let request!: DeviceLinkStartDTO;
    const updates: Update[] = [];
    const { calls, db } = await runUpdates(updates, {
      setup: (db) => {
        request = createDeviceLinkRequest(db, "Рабочий ПК", "windows", { secretCipher: cipher });
        updates.push(msg(1, `/start ${codeFromUrl(request.url)}`), cb(2, `dl_yes:${request.requestId}`));
      }
    });

    const prompt = calls.find((c) => c.method === "sendMessage");
    expect(prompt).toBeDefined();
    expect(String(prompt!.body.text)).toContain("Подтверждение привязки устройства");
    expect(String(prompt!.body.text)).toContain("Рабочий ПК");
    expect(String(prompt!.body.text)).toContain("Windows");
    const promptButtons = flatButtons(prompt!.body.reply_markup);
    expect(promptButtons.map((b) => b.callback_data)).toEqual(
      expect.arrayContaining([`dl_yes:${request.requestId}`, `dl_no:${request.requestId}`, "menu"])
    );

    const answers = calls.filter((c) => c.method === "answerCallbackQuery").map((c) => String(c.body.text));
    expect(answers).toContain("Устройство привязано");
    const edit = calls.find((c) => c.method === "editMessageText");
    expect(String(edit!.body.text)).toContain("привязано к вашему Telegram-аккаунту");
    expect(String(edit!.body.text)).toContain("Рабочий ПК");
    expect(flatButtons(edit!.body.reply_markup).map((b) => b.callback_data)).toEqual(["devices", "menu"]);

    const row = db.prepare("SELECT status, telegram_user_id AS userId, chat_id AS chatId FROM device_link_requests WHERE id = ?")
      .get(request.requestId) as { status: string; userId: string; chatId: string };
    expect(row).toEqual({ status: "approved", userId: "42", chatId: "42" });

    const polled = pollDeviceLink(db, request.requestId, request.pollToken, Date.now());
    expect(polled).toMatchObject({ status: "linked", device: { name: "Рабочий ПК", platform: "windows", telegramUserId: "42" } });
  });

  it("кнопка «Отклонить» закрывает заявку без создания устройства", async () => {
    let request!: DeviceLinkStartDTO;
    const updates: Update[] = [];
    const { calls, db } = await runUpdates(updates, {
      setup: (db) => {
        request = createDeviceLinkRequest(db, "Чужой ПК", "linux", { secretCipher: cipher });
        updates.push(msg(1, `/start ${codeFromUrl(request.url)}`), cb(2, `dl_no:${request.requestId}`));
      }
    });

    expect(calls.filter((c) => c.method === "answerCallbackQuery").map((c) => String(c.body.text))).toContain(
      "Привязка отклонена"
    );
    const edit = calls.find((c) => c.method === "editMessageText");
    expect(String(edit!.body.text)).toContain("Привязка устройства отклонена");
    expect(db.prepare("SELECT status FROM device_link_requests WHERE id = ?").get(request.requestId)).toEqual({
      status: "denied"
    });
    expect(db.prepare("SELECT COUNT(*) AS n FROM devices").get()).toEqual({ n: 0 });
    const polled = pollDeviceLink(db, request.requestId, request.pollToken, Date.now());
    expect(polled).toEqual({ status: "denied" });
    expect(db.prepare("SELECT COUNT(*) AS n FROM device_link_requests").get()).toEqual({ n: 0 });
  });

  it("объясняет истёкшую, уже обработанную и недействительную ссылку, а также плохие callback-заявки", async () => {
    let expiredCode = "";
    let processedCode = "";
    const updates: Update[] = [];
    const { calls, db } = await runUpdates(updates, {
      setup: (db) => {
        const toProcess = createDeviceLinkRequest(db, "Готовый ПК", "macos", { secretCipher: cipher });
        processedCode = codeFromUrl(toProcess.url);
        expect(confirmDeviceLink(db, toProcess.requestId, 42, {}, Date.now())).toMatchObject({ ok: true });
        // Истёкшую заявку создаём последней: создание новой заявки подчищает старые истёкшие.
        const past = Date.now() - TELEGRAM_DEVICE_LINK_TTL_MS - 1000;
        const expired = createDeviceLinkRequest(db, "Старый ПК", "windows", { secretCipher: cipher, now: past });
        expiredCode = codeFromUrl(expired.url);
        updates.push(
          msg(1, `/start ${expiredCode}`),
          msg(2, `/start ${processedCode}`),
          msg(3, `/start dl_${"z".repeat(32)}`),
          cb(4, "dl_yes:bad-id"),
          cb(5, `dl_yes:${"A".repeat(22)}`)
        );
      }
    });

    const sent = calls.filter((c) => c.method === "sendMessage").map((c) => String(c.body.text));
    expect(sent.some((text) => text.includes("Срок действия ссылки привязки устройства истёк"))).toBe(true);
    expect(sent.some((text) => text.includes("Эта заявка на привязку уже обработана"))).toBe(true);
    expect(sent.some((text) => text.includes("Ссылка привязки устройства недействительна"))).toBe(true);

    const answers = calls.filter((c) => c.method === "answerCallbackQuery").map((c) => String(c.body.text));
    expect(answers).toContain("Заявка не найдена");
    expect(answers).toContain("Заявка не найдена или уже обработана.");
    const edits = calls.filter((c) => c.method === "editMessageText").map((c) => String(c.body.text));
    expect(edits.some((text) => text.startsWith("⚠️"))).toBe(true);
    expect(db.prepare("SELECT COUNT(*) AS n FROM devices").get()).toEqual({ n: 0 });
  });

  it("/devices показывает привязанные устройства, а кнопка отвязки отзывает доступ только своего устройства", async () => {
    let deviceId = "";
    const updates: Update[] = [];
    const { calls, db } = await runUpdates(updates, {
      setup: (db) => {
        const mine = createDeviceLinkRequest(db, "Мой ПК", "windows", { secretCipher: cipher });
        expect(confirmDeviceLink(db, mine.requestId, 42, { username: "alice_kz", firstName: "Алиса" }, Date.now()))
          .toMatchObject({ ok: true });
        const linked = pollDeviceLink(db, mine.requestId, mine.pollToken, Date.now());
        if (linked.status !== "linked") throw new Error("Не удалось создать устройство для теста");
        deviceId = linked.device.id;
        const foreign = createDeviceLinkRequest(db, "ПК Друга", "linux", { secretCipher: cipher });
        expect(confirmDeviceLink(db, foreign.requestId, 43, { username: "bob_kz" }, Date.now())).toMatchObject({ ok: true });
        expect(pollDeviceLink(db, foreign.requestId, foreign.pollToken, Date.now())).toMatchObject({ status: "linked" });
        updates.push(msg(1, "/devices"), cb(2, `dl_rev:${deviceId}`), cb(3, "dl_rev:bad"));
      }
    });

    const reply = calls.find((c) => c.method === "sendMessage");
    expect(reply).toBeDefined();
    const replyText = String(reply!.body.text);
    expect(replyText).toContain("• Мой ПК (Windows) — ещё не синхронизировалось");
    expect(replyText).not.toContain("ПК Друга");
    expect(flatButtons(reply!.body.reply_markup).map((b) => b.callback_data)).toContain(`dl_rev:${deviceId}`);

    const answers = calls.filter((c) => c.method === "answerCallbackQuery").map((c) => String(c.body.text));
    expect(answers).toContain("Устройство отвязано");
    expect(answers).toContain("Устройство не найдено");
    const edit = calls.find((c) => c.method === "editMessageText");
    expect(String(edit!.body.text)).toContain("Устройство отвязано, доступ пульта отозван.");
    expect(String(edit!.body.text)).toContain("Пока нет привязанных устройств.");
    expect(db.prepare("SELECT telegram_user_id FROM devices").all()).toEqual([{ telegram_user_id: "43" }]);
  });
});

describe("parsePriceInput", () => {
  it("понимает пробелы, валюту, суффикс «к» и команды сброса", () => {
    expect(parsePriceInput("150 000 ₸")).toEqual({ kind: "value", value: 150_000 });
    expect(parsePriceInput("150000тг")).toEqual({ kind: "value", value: 150_000 });
    expect(parsePriceInput("150000 тенге")).toEqual({ kind: "value", value: 150_000 });
    expect(parsePriceInput("50к")).toEqual({ kind: "value", value: 50_000 });
    expect(parsePriceInput("50 K")).toEqual({ kind: "value", value: 50_000 });
    expect(parsePriceInput("12,5к")).toEqual({ kind: "value", value: 12_500 });
    expect(parsePriceInput("0")).toEqual({ kind: "value", value: 0 });
    expect(parsePriceInput("-")).toEqual({ kind: "reset" });
    expect(parsePriceInput("сброс")).toEqual({ kind: "reset" });
    expect(parsePriceInput("отмена")).toEqual({ kind: "cancel" });
  });

  it("отклоняет мусор, дробные тенге и выход за лимиты", () => {
    expect(parsePriceInput("").kind).toBe("error");
    expect(parsePriceInput("abc").kind).toBe("error");
    expect(parsePriceInput("-100").kind).toBe("error");
    expect(parsePriceInput("100.5").kind).toBe("error");
    expect(parsePriceInput("1 000 000 000 001").kind).toBe("error");
  });
});
