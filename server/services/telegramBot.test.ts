import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { getMeta, insertListing, openDb, recordListingPriceChange, setMeta, type Db } from "../db";
import { DEFAULT_NOTIFICATION_SETTINGS } from "../../shared/notifications";
import { LISTING_REPORT_REASONS, LISTING_REPORT_REASON_SHORT_LABELS } from "../../shared/reports";
import { DAY_MS, DEFAULT_TARIFF_SETTINGS } from "../../shared/subscription";
import { TELEGRAM_META as K } from "../../shared/telegram";
import { USDT_TON_MASTER_ADDRESS } from "../../shared/tonAddress";
import { TELEGRAM_DEVICE_LINK_TTL_MS, type DeviceLinkStartDTO } from "../../shared/devices";
import { confirmDeviceLink, createDeviceLinkRequest, exchangeDevicePairCode, listDevices, pollDeviceLink } from "./deviceAuth";
import { getFastModeState } from "./fastMode";
import { getNotificationSettings, patchNotificationSettings } from "./notifications";
import { createStarsInvoice, createUsdtInvoice } from "./payments";
import { getUserProfile } from "./profiles";
import { createWatchlist, getWatchlists } from "./queries";
import { activateSubscription, banUser, getSubscriptionRecord, getSubscriptionState, writeTariffSettings } from "./subscriptions";
import type { SecretCipher } from "./telegramConnection";
import { createTelegramBot, parseClockInput, parseDiscountInput, parsePriceInput } from "./telegramBot";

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
type Button = { text: string; callback_data?: string; url?: string; web_app?: { url: string } };
type Markup = { inline_keyboard: Button[][] };

function msg(id: number, text: string, userId = 42): Update {
  return { update_id: id, message: { from: { id: userId }, chat: { type: "private", id: userId }, text } };
}

function cb(id: number, data: string, userId = 42, messageId = 10): Update {
  return {
    update_id: id,
    callback_query: {
      id: `cb-${id}`,
      from: { id: userId },
      data,
      message: { message_id: messageId, chat: { type: "private", id: userId } }
    }
  };
}

async function runUpdates(
  updates: Update[] | ((db: Db) => Update[]),
  opts: {
    setup?: (db: Db) => void;
    holdEdit?: boolean;
    fileJson?: string;
    now?: () => number;
    kaspiFetchImpl?: typeof fetch;
    usdtFetchImpl?: typeof fetch;
    usdtApiKey?: string;
    onFastModeChanged?: () => void | Promise<void>;
    onSubscriptionChanged?: () => void | Promise<void>;
    legacyPayments?: boolean;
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
  const resolvedUpdates = typeof updates === "function" ? updates(db) : updates;

  const calls: Call[] = [];
  let getUpdatesCount = 0;
  let sentMessages = 0;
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
      const result = getUpdatesCount === 1 ? resolvedUpdates : [];
      if (getUpdatesCount >= 2) resolveIdle();
      return new Response(JSON.stringify({ ok: true, result }), { status: 200 });
    }
    if (method === "sendMessage") {
      sentMessages++;
      return Response.json({
        ok: true,
        result: { message_id: 99 + sentMessages, chat: { id: Number(body.chat_id) }, date: 0 }
      });
    }
    return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
  }) as typeof fetch;

  const bot = createTelegramBot(db, {
    mode: "olx",
    secretCipher: cipher,
    fetchImpl: fakeFetch,
    kaspiFetchImpl: opts.kaspiFetchImpl,
    usdtFetchImpl: opts.usdtFetchImpl,
    usdtApiKey: opts.usdtApiKey,
    now: opts.now,
    onFastModeChanged: opts.onFastModeChanged,
    onSubscriptionChanged: opts.onSubscriptionChanged,
    legacyPayments: opts.legacyPayments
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

function addReportListing(db: Db, id = "lot-r1"): void {
  insertListing(db, {
    id,
    source: "olx",
    externalId: id,
    url: `https://www.olx.kz/d/obyavlenie/${id}.html`,
    title: "iPhone 13 128GB",
    description: "Состояние хорошее, без дефектов",
    price: 150_000,
    city: "Алматы",
    modelKey: "iphone-13",
    modelName: "iPhone 13",
    brand: "Apple",
    storageGb: 128,
    ramGb: null,
    condition: "good",
    sellerName: "Продавец",
    sellerRating: 4.8,
    sellerListings: 4,
    sellerNew: false,
    hasPhoto: true,
    postedAt: NOW - 3000,
    caughtAt: NOW,
    latencyMs: 5000,
    valuation: {
      marketEstimate: 200_000,
      rangeLow: 180_000,
      rangeHigh: 220_000,
      discountPct: 25,
      discountAbs: 50_000,
      score: 80,
      verdict: "deal",
      confidence: "high",
      comps: 5,
      dispersion: 0.1,
      method: "comparables",
      priorGoodRaw: 200_000,
      priorTarget: 200_000,
      reasons: [],
      risk: [],
      signals: { batteryPct: null, completeSet: false, urgent: false, sellerRating: 4.8 }
    }
  });
}

describe("Telegram-бот: меню и настройки", () => {
  it("/start присылает главное меню с быстрым доступом ко всем разделам и пульту, а «Статус» открывает поиски и пульт", async () => {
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
    expect(mainButtons.map((b) => b.callback_data)).toEqual([
      "status", "alerts", "searches", "favorites", "subscription", "settings", "devices", undefined, undefined
    ]);
    expect(mainButtons.find((b) => b.callback_data === "devices")?.text).toBe("💻 Подключенные устройства");
    expect(mainButtons.find((b) => b.callback_data === "subscription")?.text).toBe("💳 Подписка");
    expect(mainButtons.find((b) => b.web_app?.url === "https://example.test/")?.text).toBe("🚀 Открыть пульт");
    expect(mainButtons.find((b) => b.web_app?.url === "https://example.test/admin")?.text).toBe("🛠 Админка");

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
    expect(statusButtons.map((b) => b.callback_data)).toEqual(
      expect.arrayContaining(["status", "menu", undefined])
    );
  });

  it("на любое обычное или неизвестное сообщение подсказывает написать /start", async () => {
    const { calls } = await runUpdates([msg(1, "привет"), msg(2, "/unknown")]);
    const sent = calls.filter((c) => c.method === "sendMessage");
    expect(sent).toHaveLength(2);
    for (const message of sent) {
      expect(String(message.body.text)).toContain("/start");
      expect(flatButtons(message.body.reply_markup)).toHaveLength(9);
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
    expect(flatButtons(friend[0].body.reply_markup)).toHaveLength(8);
    expect(flatButtons(friend[0].body.reply_markup).some((b) => b.web_app?.url === "https://example.test/admin")).toBe(false);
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
      expect.arrayContaining(["notify_filter", "city", "price", "pause", "export", "import", "menu"])
    );
    expect(String(edits[0].body.text)).toContain("Какие: все");
    expect(String(edits[0].body.text)).toContain("Город: все города");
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

  it("команда /settings присылает настройки с кнопками фильтра, города, цены, паузы, экспорта и импорта", async () => {
    const { calls } = await runUpdates([msg(1, "/settings")]);
    const sent = calls.find((c) => c.method === "sendMessage");
    expect(sent).toBeDefined();
    expect(String(sent!.body.text)).toContain("Уведомления: вкл");
    expect(String(sent!.body.text)).toContain("Город: все города");
    const buttons = flatButtons(sent!.body.reply_markup).map((b) => b.callback_data);
    expect(buttons).toEqual(
      expect.arrayContaining(["notify_filter", "city", "price", "pause", "export", "import", "menu"])
    );
    const cityButton = flatButtons(sent!.body.reply_markup).find((b) => b.callback_data === "city");
    expect(cityButton?.text).toBe("🏙 Город: все");
  });

  it("экран настроек показывает все правила уведомлений и сгруппированные кнопки", async () => {
    const { calls } = await runUpdates([msg(1, "/settings")]);
    const sent = calls.find((c) => c.method === "sendMessage");
    const text = String(sent!.body.text);
    expect(text).toContain("⚙️ Настройки");
    expect(text).toContain("доставка: сразу");
    expect(text).toContain("Скидка: без порога");
    expect(text).toContain("Тихие часы: выкл · 23:00–08:00");

    const buttons = flatButtons(sent!.body.reply_markup);
    expect(buttons.map((b) => b.callback_data)).toEqual([
      "pause", "delivery", "notify_filter", "city", "price", "discount", "quiet",
      "fast_mode", "devices", "export", "import", "settings", "menu"
    ]);
    expect(buttons.find((b) => b.callback_data === "pause")?.text).toBe("⏸ Приостановить уведомления");
    expect(buttons.find((b) => b.callback_data === "delivery")?.text).toBe("📨 Доставка: сразу");
    expect(buttons.find((b) => b.callback_data === "discount")?.text).toBe("📉 Скидка: без порога");
    expect(buttons.find((b) => b.callback_data === "quiet")?.text).toBe("🌙 Тихие часы: выкл");
  });

  it("поиски, избранное и устройства открываются сразу из меню и имеют единую навигацию", async () => {
    const { calls } = await runUpdates([cb(1, "searches"), cb(2, "favorites"), cb(3, "devices")], {
      setup: (db) => createWatchlist(db, "iphone 13", 1)
    });
    const edits = calls.filter((c) => c.method === "editMessageText");
    expect(edits).toHaveLength(3);
    expect(String(edits[0].body.text)).toContain("🔎 Мои поиски");
    expect(String(edits[0].body.text)).toContain("iphone 13");
    expect(flatButtons(edits[0].body.reply_markup).map((b) => b.callback_data)).toEqual(["searches", "menu"]);
    expect(String(edits[1].body.text)).toContain("⭐ Избранное");
    expect(flatButtons(edits[1].body.reply_markup).map((b) => b.callback_data)).toEqual(["alerts", "favorites", "menu"]);
    expect(flatButtons(edits[2].body.reply_markup).map((b) => b.callback_data)).toEqual(["pair_new", "devices", "menu"]);
  });

  it("режим доставки переключается между «сразу» и дайджестом, интервал вводится сообщением", async () => {
    const digest = await runUpdates([
      cb(1, "delivery"),
      cb(2, "delivery:digest"),
      cb(3, "delivery:interval"),
      msg(4, "5"),
      msg(5, "45 мин")
    ]);
    expect(getNotificationSettings(digest.db)).toMatchObject({ mode: "digest", digestMinutes: 45 });
    expect(getMeta(digest.db, K.input)).toBeNull();

    const edits = digest.calls.filter((c) => c.method === "editMessageText");
    expect(edits).toHaveLength(3);
    expect(String(edits[0].body.text)).toContain("Сейчас: сразу");
    expect(JSON.stringify(edits[0].body.reply_markup)).toContain("✓ Сразу");
    expect(String(edits[1].body.text)).toContain("Сейчас: дайджест раз в 60 мин");
    expect(JSON.stringify(edits[1].body.reply_markup)).toContain("✓ Дайджест");
    expect(String(edits[2].body.text)).toContain("Интервал дайджеста");
    expect(flatButtons(edits[2].body.reply_markup).map((b) => b.callback_data)).toEqual(["delivery"]);

    const replies = digest.calls.filter((c) => c.method === "sendMessage").map((c) => String(c.body.text));
    expect(replies).toHaveLength(2);
    expect(replies[0]).toContain("Интервал должен быть целым числом минут");
    expect(replies[1]).toContain("Интервал дайджеста: 45 мин");
    expect(replies[1]).toContain("Сейчас: дайджест раз в 45 мин");
    expect(digest.calls.filter((c) => c.method === "answerCallbackQuery").map((c) => String(c.body.text)))
      .toContain("Дайджест");

    const instant = await runUpdates([cb(1, "delivery:instant")], {
      setup: (db) => patchNotificationSettings(db, { mode: "digest" })
    });
    expect(getNotificationSettings(instant.db).mode).toBe("instant");
    const instantEdit = instant.calls.find((c) => c.method === "editMessageText");
    expect(String(instantEdit!.body.text)).toContain("Сейчас: сразу");
  });

  it("порог скидки вводится числом или процентами, сбрасывается кнопкой и командой в сообщении", async () => {
    const picked = await runUpdates([
      cb(1, "discount"),
      cb(2, "discount:set"),
      msg(3, "abc"),
      msg(4, "12,5%")
    ]);
    expect(getNotificationSettings(picked.db).minDiscountPct).toBe(12.5);
    expect(getMeta(picked.db, K.input)).toBeNull();

    const replies = picked.calls.filter((c) => c.method === "sendMessage").map((c) => String(c.body.text));
    expect(replies).toHaveLength(2);
    expect(replies[0]).toContain("Не понял скидку");
    expect(replies[1]).toContain("Порог скидки: от 12,5%");
    expect(replies[1]).toContain("Сейчас: от 12,5%");

    const reset = await runUpdates([cb(1, "discount:reset")], {
      setup: (db) => patchNotificationSettings(db, { minDiscountPct: 15 })
    });
    expect(getNotificationSettings(reset.db).minDiscountPct).toBeNull();
    const resetEdit = reset.calls.find((c) => c.method === "editMessageText");
    expect(String(resetEdit!.body.text)).toContain("Сейчас: без порога");
  });

  it("тихие часы включаются кнопкой, время начала и конца вводится с проверкой", async () => {
    const { db, calls } = await runUpdates([
      cb(1, "quiet"),
      cb(2, "quiet:toggle"),
      cb(3, "quiet:start"),
      msg(4, "9:15"),
      cb(5, "quiet:end"),
      msg(6, "09:15"),
      msg(7, "7:00")
    ]);
    expect(getNotificationSettings(db).quietHours).toEqual({ enabled: true, start: "09:15", end: "07:00" });
    expect(getMeta(db, K.input)).toBeNull();

    const edits = calls.filter((c) => c.method === "editMessageText");
    expect(edits).toHaveLength(4);
    expect(String(edits[0].body.text)).toContain("Сейчас: выкл · 23:00–08:00");
    expect(String(edits[1].body.text)).toContain("Тихие часы включены");
    expect(String(edits[1].body.text)).toContain("Сейчас: вкл · 23:00–08:00");
    expect(String(edits[2].body.text)).toContain("время начала");
    expect(String(edits[3].body.text)).toContain("время окончания");

    const replies = calls.filter((c) => c.method === "sendMessage").map((c) => String(c.body.text));
    expect(replies).toHaveLength(3);
    expect(replies[0]).toContain("Начало тихих часов: 09:15");
    expect(replies[1]).toContain("Начало и конец тихих часов не должны совпадать");
    expect(replies[2]).toContain("Конец тихих часов: 07:00");
    expect(replies[2]).toContain("Сейчас: вкл · 09:15–07:00");

    const off = await runUpdates([cb(1, "quiet:toggle")], {
      setup: (d) => patchNotificationSettings(d, { quietHours: { enabled: true, start: "22:00", end: "07:00" } })
    });
    expect(getNotificationSettings(off.db).quietHours.enabled).toBe(false);
  });

  it("экран города показывает все города, сохраняет выбор по slug и сбрасывает на «Все города»", async () => {
    const picked = await runUpdates([cb(1, "city"), cb(2, "city:almaty")]);
    const pickEdits = picked.calls.filter((c) => c.method === "editMessageText");
    expect(pickEdits).toHaveLength(2);

    const screenButtons = flatButtons(pickEdits[0].body.reply_markup);
    const screenData = screenButtons.map((b) => b.callback_data);
    expect(screenData).toContain("city:all");
    expect(screenData).toContain("city:almaty");
    expect(screenData).toContain("city:astana");
    expect(screenData).toContain("city:semey");
    expect(String(pickEdits[0].body.text)).toContain("Город для уведомлений");
    expect(String(pickEdits[0].body.text)).toContain("Сейчас: все города");
    expect(screenButtons.find((b) => b.callback_data === "city:all")?.text).toBe("✓ Все города");

    expect(getNotificationSettings(picked.db).city).toBe("Алматы");
    const afterPick = picked.calls.find(
      (c) => c.method === "answerCallbackQuery" && String(c.body.text).includes("Алматы")
    );
    expect(afterPick?.body.text).toBe("Город: Алматы");
    expect(String(pickEdits[1].body.text)).toContain("Сейчас: Алматы");
    expect(flatButtons(pickEdits[1].body.reply_markup).find((b) => b.callback_data === "city:almaty")?.text).toBe(
      "✓ Алматы"
    );
    expect(flatButtons(pickEdits[1].body.reply_markup).find((b) => b.callback_data === "city:all")?.text).toBe(
      "Все города"
    );

    const reset = await runUpdates([cb(1, "city"), cb(2, "city:all")], {
      setup: (d) => patchNotificationSettings(d, { city: "Алматы" })
    });
    const resetEdits = reset.calls.filter((c) => c.method === "editMessageText");
    expect(getNotificationSettings(reset.db).city).toBeNull();
    const afterReset = reset.calls.find(
      (c) => c.method === "answerCallbackQuery" && c.body.text === "Все города"
    );
    expect(afterReset).toBeDefined();
    expect(String(resetEdits[1].body.text)).toContain("Сейчас: все города");
    expect(flatButtons(resetEdits[1].body.reply_markup).find((b) => b.callback_data === "city:all")?.text).toBe(
      "✓ Все города"
    );
  });

  it("неизвестный город в callback не меняет настройки и не роняет бота", async () => {
    const { db, calls } = await runUpdates([cb(1, "city:unknown"), cb(2, "settings")], {
      setup: (d) => patchNotificationSettings(d, { city: "Астана" })
    });
    expect(getNotificationSettings(db).city).toBe("Астана");
    const answer = calls.find((c) => c.method === "answerCallbackQuery" && c.body.text === "Город не найден");
    expect(answer).toBeDefined();
    expect(calls.some((c) => c.method === "editMessageText" && String(c.body.text).includes("Город: Астана"))).toBe(true);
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

  it("не копит дубликаты меню: новая команда удаляет предыдущий экран бота", async () => {
    const { db, calls } = await runUpdates([msg(1, "/start"), msg(2, "/settings"), msg(3, "/status")]);
    const sent = calls.filter((c) => c.method === "sendMessage");
    expect(sent).toHaveLength(3);
    const deleted = calls.filter((c) => c.method === "deleteMessage");
    expect(deleted.map((c) => c.body)).toEqual([
      { chat_id: 42, message_id: 100 },
      { chat_id: 42, message_id: 101 }
    ]);
    expect(JSON.parse(getMeta(db, K.screen) ?? "[]")).toEqual([102]);
  });

  it("ввод настройки заменяет подсказку и ошибочный ответ одним актуальным экраном", async () => {
    const { db, calls } = await runUpdates([cb(1, "discount:set"), msg(2, "abc"), msg(3, "15")], {
      setup: (db) => setMeta(db, K.screen, JSON.stringify([10]))
    });
    const replies = calls.filter((c) => c.method === "sendMessage").map((c) => String(c.body.text));
    expect(replies).toHaveLength(2);
    expect(replies[0]).toContain("Не понял скидку");
    expect(replies[1]).toContain("Порог скидки: от 15%");
    const deleted = calls.filter((c) => c.method === "deleteMessage").map((c) => c.body);
    // Первый ответ удаляет подсказку (10), второй — текст ошибки (100).
    expect(deleted).toEqual([
      { chat_id: 42, message_id: 10 },
      { chat_id: 42, message_id: 100 }
    ]);
    expect(JSON.parse(getMeta(db, K.screen) ?? "[]")).toEqual([101]);
  });

  it("нажатие на устаревшее меню удаляет более свежий экран, а экраны разных пользователей не трогает", async () => {
    const { calls } = await runUpdates([
      cb(1, "menu", 42, 10),
      cb(2, "menu", 43, 20)
    ], {
      setup: (db) => {
        setMeta(db, K.screen, JSON.stringify([77]));
        setMeta(db, `${K.screen}:43`, JSON.stringify([88]));
      }
    });
    const deleted = calls.filter((c) => c.method === "deleteMessage").map((c) => c.body);
    expect(deleted).toEqual([
      { chat_id: 42, message_id: 77 },
      { chat_id: 43, message_id: 88 }
    ]);
  });

  it("нажатие на старое сообщение заменяет отслеживаемый экран и убирает прежний", async () => {
    const { db, calls } = await runUpdates([cb(1, "menu")], {
      setup: (db) => setMeta(db, K.screen, JSON.stringify([77]))
    });
    expect(calls.filter((c) => c.method === "deleteMessage").map((c) => c.body)).toEqual([
      { chat_id: 42, message_id: 77 }
    ]);
    expect(JSON.parse(getMeta(db, K.screen) ?? "[]")).toEqual([10]);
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
    ], {
      onFastModeChanged: changed,
      setup: (db) => { activateSubscription(db, "42", 30); }
    });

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

    const explicit = await runUpdates(
      [msg(1, "/fast выкл"), msg(2, "/fast вкл"), msg(3, "/fast"), msg(4, "/fast maybe")],
      { setup: (db) => { activateSubscription(db, "42", 30); } }
    );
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
        activateSubscription(db, "42", 30);
        activateSubscription(db, "43", 30);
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

describe("Telegram-бот: подписка, Stars и Kaspi", () => {
  const receiptText = (operationId: string, dateMs = NOW - 3600_000) =>
    [
      "Kaspi чек",
      `Номер операции: ${operationId}`,
      "Сумма: 4 500 ₸",
      `Дата: ${new Date(dateMs).toISOString()}`
    ].join("\n");

  const photoMessage = (id: number, fileIds: string[], userId = 42): Update => ({
    update_id: id,
    message: {
      from: { id: userId },
      chat: { type: "private", id: userId },
      photo: fileIds.map((file_id) => ({ file_id }))
    }
  });

  const docMessage = (
    id: number,
    doc: { file_id: string; file_name?: string; file_size?: number; mime_type?: string },
    userId = 42
  ): Update => ({
    update_id: id,
    message: {
      from: { id: userId },
      chat: { type: "private", id: userId },
      document: doc
    }
  });

  it("показывает экран подписки free/paid только с Telegram Stars; админка только владельцу", async () => {
    const { calls } = await runUpdates([
      cb(1, "subscription"),
      cb(2, "subscription", 43),
      msg(3, "/subscription")
    ], {
      setup: (db) => { activateSubscription(db, "42", 30, { now: NOW }); },
      now: () => NOW
    });
    const edits = calls.filter((c) => c.method === "editMessageText");
    expect(edits).toHaveLength(2);
    const ownerText = String(edits[0].body.text);
    expect(ownerText).toContain("платный (paid)");
    expect(ownerText).toContain("осталось 30 дн.");
    expect(ownerText).toContain("600 ⭐ за 30 дн. · только Telegram Stars");
    expect(ownerText).toContain("Продление ручное");
    expect(ownerText).toContain("@PremiumBot");
    expect(ownerText).not.toContain("4 500 ₸");
    expect(ownerText).not.toContain("USDT");
    expect(ownerText).not.toContain("Kaspi");
    const ownerButtons = flatButtons(edits[0].body.reply_markup);
    expect(ownerButtons.find((b) => b.callback_data === "sub:stars")?.text).toBe("⭐ Продлить 600 ⭐ · 30 дн.");
    expect(ownerButtons.some((b) => b.callback_data === "sub:usdt")).toBe(false);
    expect(ownerButtons.some((b) => b.callback_data === "sub:kaspi")).toBe(false);
    expect(ownerButtons.some((b) => b.web_app?.url === "https://example.test/admin")).toBe(true);

    const friendText = String(edits[1].body.text);
    expect(friendText).toContain("бесплатный (free)");
    expect(friendText).toContain("поиска");
    expect(friendText).toContain("600 ⭐ за 30 дн. · только Telegram Stars");
    expect(friendText).not.toContain("USDT");
    expect(friendText).not.toContain("Kaspi");
    const friendButtons = flatButtons(edits[1].body.reply_markup);
    expect(friendButtons.find((b) => b.callback_data === "sub:stars")?.text).toBe("⭐ Оплатить 600 ⭐ · 30 дн.");
    expect(friendButtons.some((b) => b.callback_data === "sub:usdt")).toBe(false);
    expect(friendButtons.some((b) => b.callback_data === "sub:kaspi")).toBe(false);
    expect(friendButtons.some((b) => b.web_app?.url === "https://example.test/admin")).toBe(false);

    const sent = calls.filter((c) => c.method === "sendMessage");
    expect(sent).toHaveLength(1);
    expect(String(sent[0].body.text)).toContain("💳 Подписка SWEEP (24)");
    expect(String(sent[0].body.text)).not.toContain("USDT");
    expect(String(sent[0].body.text)).not.toContain("Kaspi");
    expect(calls.some((c) => c.method === "answerCallbackQuery" && String(c.body.text).includes("Подписка"))).toBe(false);
  });

  it("старые кнопки USDT/Kaspi перенаправляют на Stars и не создают платежи", async () => {
    const { db, calls } = await runUpdates([
      cb(1, "sub:usdt"),
      cb(2, "sub:usdt:new"),
      cb(3, "sub:usdt:check"),
      cb(4, "sub:kaspi")
    ], { now: () => NOW });
    const edits = calls.filter((c) => c.method === "editMessageText");
    expect(edits).toHaveLength(4);
    for (const edit of edits) {
      const text = String(edit.body.text);
      expect(text).toContain("Оплата доступна через Telegram Stars");
      expect(text).toContain("💳 Подписка SWEEP (24)");
      const buttons = flatButtons(edit.body.reply_markup);
      expect(buttons.some((b) => b.callback_data === "sub:stars")).toBe(true);
      expect(buttons.some((b) => b.callback_data === "sub:usdt" || b.callback_data === "sub:kaspi")).toBe(false);
    }
    const answers = calls
      .filter((c) => c.method === "answerCallbackQuery")
      .map((c) => String(c.body.text));
    expect(answers).toEqual([
      "Доступна оплата Telegram Stars",
      "Доступна оплата Telegram Stars",
      "Доступна оплата Telegram Stars",
      "Доступна оплата Telegram Stars"
    ]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM payments").get()).toEqual({ n: 0 });
    expect(calls.some((c) => c.method === "sendInvoice")).toBe(false);
  });

  it("/start stars присылает экран подписки и счёт XTR, /start sub — только экран подписки", async () => {
    const { db, calls } = await runUpdates([msg(1, "/start stars"), msg(2, "/start sub")], { now: () => NOW });
    const invoices = calls.filter((c) => c.method === "sendInvoice");
    expect(invoices).toHaveLength(1);
    const row = db.prepare("SELECT invoice_payload, amount, currency, status FROM payments WHERE provider = 'stars'").get() as {
      invoice_payload: string; amount: number; currency: string; status: string;
    };
    expect(row).toMatchObject({ amount: 600, currency: "XTR", status: "pending" });
    expect(row.invoice_payload).toMatch(/^sw24_[0-9a-f]+$/);
    expect(invoices[0].body).toMatchObject({
      chat_id: 42,
      currency: "XTR",
      provider_token: "",
      payload: row.invoice_payload,
      prices: [{ label: "Подписка SWEEP (24)", amount: 600 }]
    });
    const sent = calls.filter((c) => c.method === "sendMessage").map((c) => String(c.body.text));
    expect(sent).toHaveLength(2);
    for (const text of sent) {
      expect(text).toContain("💳 Подписка SWEEP (24)");
      expect(text).toContain("600 ⭐ за 30 дн. · только Telegram Stars");
    }
  });

  it("создаёт счёт Stars и отправляет sendInvoice с XTR, payload и ценой 600", async () => {
    const { db, calls } = await runUpdates([cb(1, "sub:stars")], { now: () => NOW });
    const invoiceCall = calls.find((c) => c.method === "sendInvoice");
    expect(invoiceCall).toBeDefined();
    const row = db.prepare("SELECT * FROM payments WHERE provider = 'stars'").get() as {
      id: number; user_id: string; status: string; amount: number; currency: string; invoice_payload: string;
    };
    expect(row.status).toBe("pending");
    expect(row.user_id).toBe("default");
    expect(row.amount).toBe(600);
    expect(row.currency).toBe("XTR");
    expect(invoiceCall!.body).toMatchObject({
      chat_id: 42,
      currency: "XTR",
      provider_token: "",
      payload: row.invoice_payload,
      title: "SWEEP (24) — подписка на 30 дн.",
      prices: [{ label: "Подписка SWEEP (24)", amount: 600 }]
    });
    expect(String(invoiceCall!.body.description)).toContain("fast-режим");
    expect(invoiceCall!.body.payload).toMatch(/^sw24_[0-9a-f]+$/);
    expect(calls.some((c) => c.method === "answerCallbackQuery" && c.body.text === "Счёт Stars отправлен")).toBe(true);
  });

  it("при ошибке создания счёта (бан) не шлёт sendInvoice и показывает ошибку", async () => {
    const { calls } = await runUpdates([cb(1, "sub:stars", 43)], {
      now: () => NOW,
      setup: (db) => { banUser(db, "43", { reason: "Нарушение", now: NOW }); }
    });
    expect(calls.some((c) => c.method === "sendInvoice")).toBe(false);
    const edit = calls.find((c) => c.method === "editMessageText");
    expect(String(edit!.body.text)).toContain("Отправка платежей ограничена: пользователь заблокирован");
  });

  it("отвечает на pre_checkout_query: подтверждает корректный счёт и отклоняет неверную сумму", async () => {
    const { calls } = await runUpdates((db) => {
      const inv = createStarsInvoice(db, "42", { now: NOW });
      const payload = inv.ok ? inv.invoice.payload : "";
      return [
        {
          update_id: 1,
          pre_checkout_query: {
            id: "pcq-1",
            from: { id: 42 },
            currency: "XTR",
            total_amount: 600,
            invoice_payload: payload
          }
        },
        {
          update_id: 2,
          pre_checkout_query: {
            id: "pcq-2",
            from: { id: 42 },
            currency: "XTR",
            total_amount: 1,
            invoice_payload: payload
          }
        }
      ];
    }, { now: () => NOW });
    const answers = calls.filter((c) => c.method === "answerPreCheckoutQuery");
    expect(answers).toHaveLength(2);
    expect(answers[0].body).toEqual({ pre_checkout_query_id: "pcq-1", ok: true });
    expect(answers[1].body).toMatchObject({
      pre_checkout_query_id: "pcq-2",
      ok: false,
      error_message: "Сумма счёта не совпадает"
    });
    expect(calls.some((c) => c.method === "getUpdates" && Array.isArray(c.body.allowed_updates) &&
      (c.body.allowed_updates as string[]).includes("pre_checkout_query"))).toBe(true);
  });

  it("завершает successful_payment, продлевает на 30 дней и не продлевает повторно тот же платёж", async () => {
    const { db, calls } = await runUpdates((db) => {
      const inv = createStarsInvoice(db, "42", { now: NOW });
      const payload = inv.ok ? inv.invoice.payload : "";
      const paymentMessage = (id: number): Update => ({
        update_id: id,
        message: {
          from: { id: 42 },
          chat: { type: "private", id: 42 },
          successful_payment: {
            currency: "XTR",
            total_amount: 600,
            invoice_payload: payload,
            telegram_payment_charge_id: "tg-charge-1",
            provider_payment_charge_id: "prov-1"
          }
        }
      });
      return [paymentMessage(1), paymentMessage(2)];
    }, { now: () => NOW });
    const sent = calls.filter((c) => c.method === "sendMessage").map((c) => String(c.body.text));
    expect(sent).toHaveLength(2);
    expect(sent[0]).toContain("Оплата Telegram Stars получена");
    expect(sent[0]).toContain("Подписка действует до");
    expect(sent[1]).toContain("уже был учтён");
    expect(getSubscriptionRecord(db, "42")?.expiresAt).toBe(NOW + 30 * DAY_MS);
    expect(getSubscriptionState(db, "42", NOW).plan).toBe("paid");
    const payment = db.prepare("SELECT status, telegram_payment_charge_id FROM payments WHERE provider = 'stars'").get() as {
      status: string; telegram_payment_charge_id: string | null;
    };
    expect(payment).toEqual({ status: "approved", telegram_payment_charge_id: "tg-charge-1" });
  });

  it("показывает ошибку при successful_payment с неверной суммой и не активирует подписку", async () => {
    const { db, calls } = await runUpdates((db) => {
      const inv = createStarsInvoice(db, "42", { now: NOW });
      const payload = inv.ok ? inv.invoice.payload : "";
      return [{
        update_id: 1,
        message: {
          from: { id: 42 },
          chat: { type: "private", id: 42 },
          successful_payment: {
            currency: "XTR",
            total_amount: 1,
            invoice_payload: payload,
            telegram_payment_charge_id: "tg-charge-bad"
          }
        }
      }];
    }, { now: () => NOW });
    const text = String(calls.find((c) => c.method === "sendMessage")!.body.text);
    expect(text).toContain("Не удалось учесть оплату Stars");
    expect(getSubscriptionRecord(db, "42")).toBeNull();
  });

  it("по кнопке Kaspi показывает реквизиты и ждёт чек (текст)", async () => {
    const { db, calls } = await runUpdates([cb(1, "sub:kaspi")], {
      now: () => NOW,
      legacyPayments: true,
      setup: (db) => {
        writeTariffSettings(db, {
          kaspiPhone: "+7 700 123 45 67",
          kaspiDetails: "В комментарии укажите Telegram ID."
        }, NOW);
      }
    });
    const edit = calls.find((c) => c.method === "editMessageText");
    const text = String(edit!.body.text);
    expect(text).toContain("SWEEP (24)");
    expect(text).toContain("4 500 ₸");
    expect(text).toContain("30 дн.");
    expect(text).toContain("+7 700 123 45 67");
    expect(text).toContain("В комментарии укажите Telegram ID.");
    expect(getMeta(db, K.input)).toBe("subscription:kaspi");
    expect(flatButtons(edit!.body.reply_markup).some((b) => b.callback_data === "subscription")).toBe(true);
  });

  it("принимает Kaspi-чек текстом, очищает ожидание и сохраняет pending-платёж", async () => {
    const { db, calls } = await runUpdates([
      cb(1, "sub:kaspi"),
      msg(2, receiptText("OP123456"))
    ], { now: () => NOW, legacyPayments: true });
    const sent = calls.find((c) => c.method === "sendMessage");
    expect(String(sent!.body.text)).toContain("✅ Чек принят на проверку");
    expect(getMeta(db, K.input)).toBeNull();
    const row = db.prepare("SELECT provider, status, amount, operation_id, receipt_kind FROM payments").get() as {
      provider: string; status: string; amount: number; operation_id: string | null; receipt_kind: string | null;
    };
    expect(row).toEqual({ provider: "kaspi", status: "pending", amount: 4500, operation_id: "OP123456", receipt_kind: "text" });
  });

  it("проверяет ссылку-чек через kaspiFetchImpl и не использует его для Telegram API", async () => {
    const kaspiUrls: string[] = [];
    const kaspiFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      kaspiUrls.push(url);
      return new Response(
        `<html><body><h1>Чек Kaspi</h1><p>Номер операции: OP654321</p><p>Сумма: 4 500 ₸</p></body></html>`,
        { status: 200, headers: { "content-type": "text/html" } }
      );
    }) as typeof fetch;
    const { db, calls } = await runUpdates([
      cb(1, "sub:kaspi"),
      msg(2, `${receiptText("OP654321")}\nhttps://kaspi.kz/receipt/OP654321`)
    ], { now: () => NOW, kaspiFetchImpl: kaspiFetch, legacyPayments: true });
    expect(kaspiUrls).toEqual(["https://kaspi.kz/receipt/OP654321"]);
    const sent = calls.find((c) => c.method === "sendMessage");
    expect(String(sent!.body.text)).toContain("✅ Чек принят на проверку");
    const row = db.prepare("SELECT status, operation_id, public_page_status, receipt_url FROM payments").get() as {
      status: string; operation_id: string; public_page_status: string; receipt_url: string;
    };
    expect(row).toEqual({
      status: "pending",
      operation_id: "OP654321",
      public_page_status: "verified",
      receipt_url: "https://kaspi.kz/receipt/OP654321"
    });
  });

  it("принимает фото-чек (последний file_id) и PDF-документ как ручную проверку", async () => {
    const { db, calls } = await runUpdates([
      cb(1, "sub:kaspi"),
      photoMessage(2, ["small-file", "large-file"]),
      cb(3, "sub:kaspi"),
      docMessage(4, { file_id: "pdf-file-1", file_name: "receipt.pdf", mime_type: "application/pdf" })
    ], { now: () => NOW, legacyPayments: true });
    const sent = calls.filter((c) => c.method === "sendMessage").map((c) => String(c.body.text));
    expect(sent).toHaveLength(2);
    expect(sent.every((t) => t.includes("✅ Чек принят на проверку"))).toBe(true);
    const rows = db.prepare("SELECT receipt_kind, file_id, file_name, status, risk_flags FROM payments ORDER BY id").all() as {
      receipt_kind: string; file_id: string; file_name: string | null; status: string; risk_flags: string;
    }[];
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ receipt_kind: "photo", file_id: "large-file", status: "pending" });
    expect(rows[1]).toMatchObject({
      receipt_kind: "document",
      file_id: "pdf-file-1",
      file_name: "receipt.pdf",
      status: "pending"
    });
    expect(JSON.parse(rows[0].risk_flags)).toContain("manual_review");
    expect(getMeta(db, K.input)).toBeNull();
  });

  it("сообщает о повторной отправке того же чека и не создаёт второй платёж", async () => {
    const { db, calls } = await runUpdates([
      cb(1, "sub:kaspi"),
      msg(2, receiptText("OP777777")),
      cb(3, "sub:kaspi"),
      msg(4, receiptText("OP777777"))
    ], { now: () => NOW, legacyPayments: true });
    const sent = calls.filter((c) => c.method === "sendMessage").map((c) => String(c.body.text));
    expect(sent).toHaveLength(2);
    expect(sent[0]).toContain("✅ Чек принят на проверку");
    expect(sent[1]).toContain("уже отправлен");
    const count = db.prepare("SELECT COUNT(*) AS n FROM payments WHERE provider = 'kaspi'").get() as { n: number };
    expect(count.n).toBe(1);
  });

  it("сообщает об ошибке чека Kaspi (неверная сумма) и сохраняет ожидание ввода", async () => {
    const { db, calls } = await runUpdates([
      cb(1, "sub:kaspi"),
      msg(2, receiptText("OP888888").replace("4 500 ₸", "1 000 ₸"))
    ], { now: () => NOW, legacyPayments: true });
    const sent = calls.find((c) => c.method === "sendMessage");
    expect(String(sent!.body.text)).toContain("⚠️");
    expect(String(sent!.body.text)).toContain("не совпадает");
    expect(getMeta(db, K.input)).toBe("subscription:kaspi");
  });

  it("не ломает импорт sweep-transfer-v1.json, пока бот ждёт чек Kaspi", async () => {
    const transfer = JSON.stringify({
      format: "sweep-transfer", version: 1, exportedAt: 1, mode: "olx",
      watchlists: [{ query: "ноутбук", name: "ноут", active: true, notify: true, minDiscountPct: null }],
      notificationSettings: { ...DEFAULT_NOTIFICATION_SETTINGS, filter: "deals" },
      listingStates: []
    });
    const { db, calls } = await runUpdates([
      cb(1, "sub:kaspi"),
      docMessage(2, {
        file_id: "doc-json",
        file_name: "sweep-transfer-v1.json",
        file_size: transfer.length
      })
    ], { now: () => NOW, fileJson: transfer, legacyPayments: true });
    const sent = calls.find((c) => c.method === "sendMessage");
    expect(String(sent!.body.text)).toContain("Новых поисков: 1");
    expect(db.prepare("SELECT COUNT(*) AS n FROM payments").get()).toEqual({ n: 0 });
  });

  it("не переключает fast-режим на бесплатном тарифе ни командой, ни кнопкой", async () => {
    const changed = vi.fn();
    const { db, calls } = await runUpdates([
      msg(1, "/fast"),
      msg(2, "/fast вкл"),
      cb(3, "fast_mode")
    ], { now: () => NOW, onFastModeChanged: changed });
    const sent = calls.filter((c) => c.method === "sendMessage").map((c) => String(c.body.text));
    expect(sent).toHaveLength(2);
    for (const text of sent) expect(text).toContain("только на платном тарифе");
    const edit = calls.find((c) => c.method === "editMessageText");
    expect(String(edit!.body.text)).toContain("только на платном тарифе");
    expect(getMeta(db, "fast_mode")).toBeNull();
    expect(getFastModeState(db).enabled).toBe(false);
    expect(changed).not.toHaveBeenCalled();
  });

  it("импортирует модули бота и платежей без сетевых запросов", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("network must not be used on import");
    });
    try {
      vi.resetModules();
      const bot = await import("./telegramBot");
      const payments = await import("./payments");
      const subscriptions = await import("./subscriptions");
      expect(typeof bot.createTelegramBot).toBe("function");
      expect(typeof payments.submitKaspiReceipt).toBe("function");
      expect(typeof subscriptions.getSubscriptionState).toBe("function");
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
      vi.resetModules();
    }
  });
});

describe("Telegram-бот: оплата USDT (TON)", () => {
  const WALLET = DEFAULT_TARIFF_SETTINGS.usdtAddress;
  const SENDER = "UQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_p0p";

  interface UsdtRow {
    id: number;
    amount: number;
    invoice_payload: string;
    created_at: number;
  }

  function latestUsdtRow(db: Db): UsdtRow {
    return db
      .prepare(
        "SELECT id, amount, invoice_payload, created_at FROM payments WHERE provider = 'usdt' ORDER BY id DESC LIMIT 1"
      )
      .get() as unknown as UsdtRow;
  }

  function tonApiPayload(row: UsdtRow, eventId = "bot-usdt-evt-1") {
    return {
      events: [
        {
          event_id: eventId,
          timestamp: Math.floor(row.created_at / 1000),
          actions: [
            {
              type: "JettonTransfer",
              status: "ok",
              JettonTransfer: {
                sender: { address: SENDER },
                recipient: { address: WALLET },
                amount: String(Math.round(Number(row.amount) * 1_000_000)),
                jetton: { address: USDT_TON_MASTER_ADDRESS, decimals: "6", symbol: "USDT" },
                comment: row.invoice_payload
              }
            }
          ],
          base_transactions: [{ hash: "bot-usdt-hash", lt: "77" }]
        }
      ]
    };
  }

  it("sub:usdt создаёт счёт 10.01 USDT, показывает сумму/адрес/memo/кнопки, повторно переиспользует счёт", async () => {
    const changed = vi.fn();
    const { db, calls } = await runUpdates([cb(1, "sub:usdt"), cb(2, "sub:usdt")], {
      now: () => NOW,
      legacyPayments: true,
      onSubscriptionChanged: changed
    });
    const row = db
      .prepare(
        "SELECT provider, status, amount, currency, days, invoice_payload, user_id, telegram_user_id FROM payments"
      )
      .get() as {
      provider: string; status: string; amount: number; currency: string; days: number;
      invoice_payload: string; user_id: string; telegram_user_id: string;
    };
    expect(row).toEqual({
      provider: "usdt",
      status: "pending",
      amount: 10.01,
      currency: "USDT",
      days: 30,
      invoice_payload: latestUsdtRow(db).invoice_payload,
      user_id: "default",
      telegram_user_id: "42"
    });
    expect(row.invoice_payload).toMatch(/^sw24-usdt-[0-9a-f]{16}$/);

    const edits = calls.filter((c) => c.method === "editMessageText");
    expect(edits).toHaveLength(2);
    const text = String(edits[0].body.text);
    expect(text).toContain("💵 Оплата USDT в сети TON");
    expect(text).toContain("Сеть: TON (The Open Network) · токен USDT (jetton)");
    expect(text).toContain("Сумма: 10.01 USDT (точно, не округляйте)");
    expect(text).toContain(`Адрес: ${WALLET}`);
    expect(text).toContain(`Комментарий (обязательно): ${row.invoice_payload}`);
    expect(text).toContain("Срок подписки: 30 дн.");
    expect(text).toContain(`Отправьте ровно 10.01 USDT в сети TON на указанный адрес и укажите комментарий ${row.invoice_payload}.`);
    expect(text).toContain("Нажмите кнопку кошелька ниже");
    expect(text).toContain("нажмите «Проверить оплату» — подписка продлится сразу");
    const buttons = flatButtons(edits[0].body.reply_markup);
    expect(buttons.find((b) => b.callback_data === "sub:usdt:check")?.text).toBe("🔄 Проверить оплату");
    const walletLinks = [
      { label: "Tonkeeper", base: "https://app.tonkeeper.com/transfer/" },
      { label: "MyTonWallet", base: "https://my.tt/transfer/" },
      { label: "Tonhub", base: "https://tonhub.com/transfer/" }
    ].map(({ label, base }) => {
      const button = buttons.find((b) => b.text === `👛 Открыть в ${label}`);
      expect(button?.url?.startsWith(base)).toBe(true);
      const parsed = new URL(String(button?.url));
      expect(parsed.pathname).toBe(`/transfer/${WALLET}`);
      expect(parsed.searchParams.get("amount")).toBe("10010000");
      expect(parsed.searchParams.get("jetton")).toBe(USDT_TON_MASTER_ADDRESS);
      expect(parsed.searchParams.get("text")).toBe(row.invoice_payload);
      return button?.url;
    });
    expect(new Set(walletLinks).size).toBe(3);
    expect(buttons.find((b) => b.callback_data === "sub:usdt:new")?.text).toBe("🆕 Новый счёт (другая сумма)");
    expect(buttons.some((b) => b.callback_data === "subscription")).toBe(true);
    expect(buttons.some((b) => b.callback_data === "menu")).toBe(true);

    // Второй клик показывает тот же счёт (та же сумма/memo) и не создаёт платёж.
    expect(String(edits[1].body.text)).toContain(`Сумма: 10.01 USDT`);
    expect(String(edits[1].body.text)).toContain(row.invoice_payload);
    const answers = calls
      .filter((c) => c.method === "answerCallbackQuery")
      .map((c) => String(c.body.text));
    expect(answers).toEqual(["Счёт USDT готов", "Счёт USDT готов"]);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(db.prepare("SELECT COUNT(*) AS n FROM payments WHERE provider = 'usdt'").get()).toEqual({ n: 1 });
  });

  it("sub:usdt:new отменяет прежний счёт и создаёт новый с другим memo", async () => {
    const changed = vi.fn();
    const { db, calls } = await runUpdates([cb(1, "sub:usdt"), cb(2, "sub:usdt:new")], {
      now: () => NOW,
      legacyPayments: true,
      onSubscriptionChanged: changed
    });
    const rows = db
      .prepare("SELECT id, status, note, amount, invoice_payload FROM payments WHERE provider = 'usdt' ORDER BY id")
      .all() as unknown as { id: number; status: string; note: string | null; amount: number; invoice_payload: string }[];
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ status: "cancelled", note: "Заменён новым счётом USDT", amount: 10.01 });
    expect(rows[1]).toMatchObject({ status: "pending", note: null, amount: 10.01 });
    expect(rows[1].invoice_payload).not.toBe(rows[0].invoice_payload);
    expect(rows[1].invoice_payload).toMatch(/^sw24-usdt-[0-9a-f]{16}$/);

    const edits = calls.filter((c) => c.method === "editMessageText");
    expect(edits).toHaveLength(2);
    expect(String(edits[1].body.text)).toContain(rows[1].invoice_payload);
    expect(String(edits[1].body.text)).not.toContain(rows[0].invoice_payload);
    const answers = calls
      .filter((c) => c.method === "answerCallbackQuery")
      .map((c) => String(c.body.text));
    expect(answers).toEqual(["Счёт USDT готов", "Новый счёт USDT создан"]);
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it("sub:usdt:check без перевода показывает pending и сохраняет счёт, а при ошибке сети — текст ошибки", async () => {
    const pendingFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer bot-ton-key");
      return Response.json({ events: [] });
    });
    const changed = vi.fn();
    const pendingRun = await runUpdates([cb(1, "sub:usdt"), cb(2, "sub:usdt:check")], {
      now: () => NOW,
      legacyPayments: true,
      usdtFetchImpl: pendingFetch as unknown as typeof fetch,
      usdtApiKey: "bot-ton-key",
      onSubscriptionChanged: changed
    });
    expect(pendingFetch).toHaveBeenCalledTimes(1);
    const pendingUrl = String(pendingFetch.mock.calls[0][0]);
    expect(pendingUrl).toBe(`https://tonapi.io/v2/accounts/${encodeURIComponent(WALLET)}/events?limit=10`);
    const pendingAnswers = pendingRun.calls
      .filter((c) => c.method === "answerCallbackQuery")
      .map((c) => String(c.body.text));
    expect(pendingAnswers).toEqual(["Счёт USDT готов", "Проверяю оплату USDT…", "Перевод пока не найден"]);
    const pendingEdit = pendingRun.calls.filter((c) => c.method === "editMessageText")[1];
    expect(String(pendingEdit.body.text)).toContain("Перевод USDT пока не найден");
    expect(String(pendingEdit.body.text)).toContain("Сумма: 10.01 USDT");
    expect(String(pendingEdit.body.text)).toContain("Комментарий (обязательно): sw24-usdt-");
    expect(flatButtons(pendingEdit.body.reply_markup).some((b) => b.callback_data === "sub:usdt:check")).toBe(true);
    expect(
      flatButtons(pendingEdit.body.reply_markup).filter((b) => b.text.startsWith("👛 Открыть в")).length
    ).toBe(3);
    expect(pendingRun.db.prepare("SELECT status, amount FROM payments WHERE provider = 'usdt'").get()).toEqual({
      status: "pending",
      amount: 10.01
    });
    expect(changed).toHaveBeenCalledTimes(1);

    const failingFetch = vi.fn(async () => {
      throw new Error("TON API недоступен");
    });
    const failedRun = await runUpdates([cb(1, "sub:usdt:check")], {
      now: () => NOW,
      legacyPayments: true,
      usdtFetchImpl: failingFetch as unknown as typeof fetch,
      setup: (db) => {
        createUsdtInvoice(db, "42", { now: NOW });
      }
    });
    const failedAnswers = failedRun.calls
      .filter((c) => c.method === "answerCallbackQuery")
      .map((c) => String(c.body.text));
    expect(failedAnswers).toEqual(["Проверяю оплату USDT…", "Ошибка проверки"]);
    const failedEdit = failedRun.calls.find((c) => c.method === "editMessageText");
    expect(String(failedEdit!.body.text)).toBe("⚠️ Не удалось проверить оплату в сети TON: TON API недоступен");
    const failedButtons = flatButtons(failedEdit!.body.reply_markup);
    expect(failedButtons.find((b) => b.callback_data === "sub:usdt:check")?.text).toBe("🔄 Проверить ещё раз");
    expect(failedButtons.some((b) => b.callback_data === "subscription")).toBe(true);
    expect(failedRun.db.prepare("SELECT status FROM payments WHERE provider = 'usdt'").get()).toEqual({ status: "pending" });
  });

  it("sub:usdt:check при найденном переводе активирует подписку, уведомляет runtime и показывает платный экран", async () => {
    const usdtFetchImpl = vi.fn();
    const changed = vi.fn();
    const { db, calls } = await runUpdates((db) => {
      const inv = createUsdtInvoice(db, "42", { now: NOW });
      if (!inv.ok) throw new Error("unreachable");
      const row = latestUsdtRow(db);
      usdtFetchImpl.mockResolvedValueOnce(Response.json(tonApiPayload(row, "bot-evt-paid")));
      return [cb(1, "sub:usdt:check")];
    }, {
      now: () => NOW,
      legacyPayments: true,
      usdtFetchImpl: usdtFetchImpl as unknown as typeof fetch,
      onSubscriptionChanged: changed
    });
    expect(usdtFetchImpl).toHaveBeenCalledTimes(1);
    const answers = calls
      .filter((c) => c.method === "answerCallbackQuery")
      .map((c) => String(c.body.text));
    expect(answers).toEqual(["Проверяю оплату USDT…", "Оплата USDT получена"]);
    const edit = calls.find((c) => c.method === "editMessageText");
    const text = String(edit!.body.text);
    expect(text).toContain("✅ Оплата USDT получена — подписка продлена.");
    expect(text).toContain("платный (paid)");
    expect(text).toContain("осталось 30 дн.");
    expect(text).toContain("10 USDT");
    const buttons = flatButtons(edit!.body.reply_markup);
    expect(buttons.some((b) => b.callback_data === "sub:usdt")).toBe(true);
    expect(buttons.some((b) => b.callback_data === "sub:kaspi")).toBe(true);

    const row = db
      .prepare("SELECT status, operation_id, reviewed_by, receipt_url, receipt_kind, paid_at FROM payments WHERE provider = 'usdt'")
      .get() as {
      status: string; operation_id: string; reviewed_by: string; receipt_url: string; receipt_kind: string; paid_at: number;
    };
    expect(row).toEqual({
      status: "approved",
      operation_id: "bot-evt-paid",
      reviewed_by: "system:usdt",
      receipt_url: "https://tonviewer.com/transaction/bot-usdt-hash",
      receipt_kind: "url",
      paid_at: NOW
    });
    expect(getSubscriptionRecord(db, "42")).toMatchObject({ startedAt: NOW, expiresAt: NOW + 30 * DAY_MS });
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it("sub:usdt:check без активного счёта предлагает создать счёт; забаненному счёт не создаётся", async () => {
    const noFetch = vi.fn();
    const changed = vi.fn();
    const { db, calls } = await runUpdates([cb(1, "sub:usdt:check")], {
      now: () => NOW,
      legacyPayments: true,
      usdtFetchImpl: noFetch as unknown as typeof fetch,
      onSubscriptionChanged: changed
    });
    expect(noFetch).not.toHaveBeenCalled();
    const answers = calls
      .filter((c) => c.method === "answerCallbackQuery")
      .map((c) => String(c.body.text));
    expect(answers).toEqual(["Проверяю оплату USDT…", "Активного счёта нет"]);
    const edit = calls.find((c) => c.method === "editMessageText");
    expect(String(edit!.body.text)).toBe("⚠️ Активного счёта USDT нет — создайте новый счёт.");
    const buttons = flatButtons(edit!.body.reply_markup);
    expect(buttons.find((b) => b.callback_data === "sub:usdt")?.text).toBe("💵 Создать счёт USDT (10 USDT)");
    expect(buttons.some((b) => b.callback_data === "subscription")).toBe(true);
    expect(buttons.some((b) => b.callback_data === "menu")).toBe(true);
    expect(changed).not.toHaveBeenCalled();
    expect(db.prepare("SELECT COUNT(*) AS n FROM payments").get()).toEqual({ n: 0 });

    const banned = await runUpdates([cb(1, "sub:usdt", 43)], {
      now: () => NOW,
      legacyPayments: true,
      setup: (setupDb) => {
        banUser(setupDb, "43", { reason: "Нарушение", now: NOW });
      }
    });
    const bannedAnswers = banned.calls
      .filter((c) => c.method === "answerCallbackQuery")
      .map((c) => String(c.body.text));
    expect(bannedAnswers).toEqual(["Отправка платежей ограничена: пользователь заблокирован"]);
    const bannedEdit = banned.calls.find((c) => c.method === "editMessageText");
    expect(String(bannedEdit!.body.text)).toContain("Отправка платежей ограничена: пользователь заблокирован");
    expect(String(bannedEdit!.body.text)).toContain("Подписка SWEEP (24)");
    expect(banned.db.prepare("SELECT COUNT(*) AS n FROM payments").get()).toEqual({ n: 0 });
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
    expect(editButtons.map((b) => b.callback_data)).toEqual(["pair_new", "devices", "menu"]);
    expect(editButtons.find((b) => b.callback_data === "pair_new")?.text).toBe("➕ Подключить устройство");

    const devicesReply = calls.find(
      (c) => c.method === "sendMessage" && String(c.body.text).includes("Подключенные устройства")
    );
    expect(devicesReply).toBeDefined();
    expect(String(devicesReply!.body.text)).toContain("Пока нет привязанных устройств.");
    expect(String(devicesReply!.body.text)).toContain("➕ Подключить устройство");
    expect(flatButtons(devicesReply!.body.reply_markup).map((b) => b.callback_data)).toEqual([
      "pair_new",
      "devices",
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

describe("Telegram-бот: жалобы на объявления", () => {
  it("кнопка «Пожаловаться» открывает меню из 5 причин с короткими подписями и отменой", async () => {
    const { calls, db } = await runUpdates([cb(1, "rpt:lot-r1")], {
      setup: (db) => addReportListing(db, "lot-r1")
    });
    const answer = calls.find((c) => c.method === "answerCallbackQuery");
    expect(String(answer?.body.text)).toBe("Выберите причину");
    const edit = calls.find((c) => c.method === "editMessageText");
    expect(String(edit?.body.text)).toContain("Пожаловаться на объявление");
    expect(String(edit?.body.text)).toContain("iPhone 13 128GB");
    const buttons = flatButtons(edit!.body.reply_markup);
    const callbacks = buttons.map((b) => b.callback_data);
    for (const reason of LISTING_REPORT_REASONS) {
      const data = `rpt:${reason}:lot-r1`;
      expect(callbacks).toContain(data);
      expect(Buffer.byteLength(data, "utf8")).toBeLessThanOrEqual(64);
      expect(buttons.find((b) => b.callback_data === data)?.text).toBe(LISTING_REPORT_REASON_SHORT_LABELS[reason]);
    }
    expect(callbacks).toContain("menu");
    expect(db.prepare("SELECT COUNT(*) AS n FROM listing_reports").get()).toEqual({ n: 0 });
    expect(calls.filter((c) => c.method === "sendMessage")).toHaveLength(0);
  });

  it("жалоба друга создаёт запись и отправляет владельцу лот, причину, автора и кнопки", async () => {
    const { calls, db } = await runUpdates([{
      update_id: 1,
      callback_query: {
        id: "cb-1",
        from: { id: 43, username: "friend_kz", first_name: "Друг" },
        data: "rpt:scam:lot-r1",
        message: { message_id: 10, chat: { type: "private", id: 43 } }
      }
    }], {
      setup: (db) => addReportListing(db, "lot-r1"),
      now: () => NOW
    });

    expect(db.prepare(
      "SELECT listing_id AS listingId, user_id AS userId, reason, comment, status FROM listing_reports"
    ).all()).toEqual([
      { listingId: "lot-r1", userId: "43", reason: "scam", comment: null, status: "open" }
    ]);

    const answerTexts = calls.filter((c) => c.method === "answerCallbackQuery").map((c) => String(c.body.text));
    expect(answerTexts).toContain("Жалоба отправлена");

    const edits = calls.filter((c) => c.method === "editMessageText");
    expect(edits).toHaveLength(1);
    expect(edits[0].body.chat_id).toBe(43);
    const editText = String(edits[0].body.text);
    expect(editText).toContain("Жалоба отправлена");
    expect(editText).toContain("iPhone 13 128GB");
    expect(editText).toContain("150 000 ₸");
    expect(editText).toContain("Мошенничество или обман");
    const resultButtons = flatButtons(edits[0].body.reply_markup);
    expect(resultButtons.find((b) => b.callback_data === "rptc:scam:lot-r1")?.text).toBe("✏️ Добавить комментарий");
    expect(resultButtons.some((b) => b.callback_data === "menu")).toBe(true);

    const ownerMessages = calls.filter(
      (c) => c.method === "sendMessage" && String(c.body.text).includes("Новая жалоба на объявление")
    );
    expect(ownerMessages).toHaveLength(1);
    expect(String(ownerMessages[0].body.chat_id)).toBe("42");
    const ownerText = String(ownerMessages[0].body.text);
    expect(ownerText).toContain("iPhone 13 128GB");
    expect(ownerText).toContain("ID лота: lot-r1");
    expect(ownerText).toContain("Причина: Мошенничество или обман");
    expect(ownerText).toContain("Комментарий: —");
    expect(ownerText).toContain("Автор: @friend_kz (ID 43)");
    expect(ownerText).not.toContain("123456:ABCDEFGHIJ");
    const ownerButtons = flatButtons(ownerMessages[0].body.reply_markup);
    expect(ownerButtons.find((b) => b.text === "🔗 Открыть объявление")).toMatchObject({
      url: "https://www.olx.kz/d/obyavlenie/lot-r1.html"
    });
    expect(ownerButtons.find((b) => b.text === "🛠 Жалобы в админке")?.web_app).toEqual({
      url: "https://example.test/admin?tab=reports"
    });
  });

  it("добавляет и сохраняет комментарий, повторная жалоба меняет причину и уведомляет владельца", async () => {
    const { calls, db } = await runUpdates([
      cb(1, "rpt:scam:lot-r1", 43),
      cb(2, "rptc:scam:lot-r1", 43),
      msg(3, "Просят предоплату и пропадают", 43),
      cb(4, "rpt:spam:lot-r1", 43),
      cb(5, "rptc:spam:lot-r1", 43),
      msg(6, "-", 43)
    ], {
      setup: (db) => addReportListing(db, "lot-r1"),
      now: () => NOW
    });

    // Первое нажатие создаёт жалобу, повторное меняет причину, сохраняя комментарий;
    // затем комментарий очищается явным «-».
    const rows = db.prepare(
      "SELECT listing_id AS listingId, user_id AS userId, reason, comment, status FROM listing_reports"
    ).all();
    expect(rows).toEqual([
      { listingId: "lot-r1", userId: "43", reason: "spam", comment: null, status: "open" }
    ]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM listing_reports").get()).toEqual({ n: 1 });

    const answerTexts = calls.filter((c) => c.method === "answerCallbackQuery").map((c) => String(c.body.text));
    expect(answerTexts).toContain("Жалоба отправлена");
    expect(answerTexts).toContain("Жду комментарий");
    expect(answerTexts).toContain("Жалоба обновлена");

    const editTexts = calls.filter((c) => c.method === "editMessageText").map((c) => String(c.body.text));
    expect(editTexts.some((t) => t.includes("Комментарий к жалобе"))).toBe(true);
    expect(editTexts.some((t) => t.includes("Спам или реклама") && t.includes("Просят предоплату и пропадают"))).toBe(true);

    const userMessages = calls
      .filter((c) => c.method === "sendMessage" && c.body.chat_id === 43)
      .map((c) => String(c.body.text));
    expect(userMessages.some((t) => t.includes("Комментарий: Просят предоплату и пропадают"))).toBe(true);
    expect(userMessages.some((t) => t.includes("Спам или реклама") && !t.includes("Комментарий:"))).toBe(true);

    const ownerMessages = calls.filter(
      (c) => c.method === "sendMessage" && String(c.body.chat_id) === "42"
    ).map((c) => String(c.body.text));
    expect(ownerMessages.some((t) => t.includes("Новая жалоба на объявление"))).toBe(true);
    expect(ownerMessages.some((t) => t.includes("Жалоба обновлена") && t.includes("Комментарий: Просят предоплату и пропадают"))).toBe(true);
    expect(ownerMessages.some((t) => t.includes("Жалоба обновлена") && t.includes("Причина: Спам или реклама"))).toBe(true);
    expect(ownerMessages.some((t) => t.includes("Комментарий: —") && t.includes("Причина: Спам или реклама"))).toBe(true);
  });

  it("отмена ввода комментария не меняет жалобу и возвращает в меню", async () => {
    const { calls, db } = await runUpdates([
      cb(1, "rpt:scam:lot-r1", 43),
      cb(2, "rptc:scam:lot-r1", 43),
      msg(3, "отмена", 43)
    ], {
      setup: (db) => addReportListing(db, "lot-r1"),
      now: () => NOW
    });
    expect(db.prepare("SELECT reason, comment FROM listing_reports").get()).toEqual({
      reason: "scam",
      comment: null
    });
    const reply = calls.filter((c) => c.method === "sendMessage" && c.body.chat_id === 43).at(-1);
    expect(String(reply!.body.text)).toContain("Ввод комментария отменён");
    expect(flatButtons(reply!.body.reply_markup).length).toBeGreaterThan(0);
    expect(getMeta(db, "telegram.bot_input:43")).toBeNull();
  });

  it("невалидная причина, неизвестный лот и некорректный callback не создают жалобу и не шлют уведомление", async () => {
    const { calls, db } = await runUpdates([
      cb(1, "rpt:bad:lot-r1"),
      cb(2, "rpt:scam:missing"),
      cb(3, "rpt:missing"),
      cb(4, "rpt:"),
      cb(5, "rptc:bad:lot-r1")
    ], {
      setup: (db) => addReportListing(db, "lot-r1"),
      now: () => NOW
    });
    expect(db.prepare("SELECT COUNT(*) AS n FROM listing_reports").get()).toEqual({ n: 0 });
    const answers = calls.filter((c) => c.method === "answerCallbackQuery").map((c) => String(c.body.text));
    expect(answers).toContain("Укажите причину жалобы из списка");
    expect(answers).toContain("Объявление не найдено");
    expect(answers).toContain("Жалоба не найдена");
    expect(answers).toContain("Неизвестная причина жалобы");
    const edits = calls.filter((c) => c.method === "editMessageText").map((c) => String(c.body.text));
    expect(edits.some((t) => t.includes("Укажите причину жалобы из списка"))).toBe(true);
    expect(edits.some((t) => t.includes("Объявление не найдено"))).toBe(true);
    expect(edits.some((t) => t.includes("Некорректная команда жалобы"))).toBe(true);
    expect(calls.filter((c) => c.method === "sendMessage")).toHaveLength(0);
  });

  it("игнорирует callback жалобы из чужого приватного чата или группы", async () => {
    const { calls, db } = await runUpdates([
      {
        update_id: 1,
        callback_query: {
          id: "cb-1",
          from: { id: 43 },
          data: "rpt:scam:lot-r1",
          message: { message_id: 10, chat: { type: "private", id: 42 } }
        }
      },
      {
        update_id: 2,
        callback_query: {
          id: "cb-2",
          from: { id: 43 },
          data: "rpt:scam:lot-r1",
          message: { message_id: 11, chat: { type: "group", id: 43 } }
        }
      }
    ], {
      setup: (db) => addReportListing(db, "lot-r1"),
      now: () => NOW
    });
    expect(db.prepare("SELECT COUNT(*) AS n FROM listing_reports").get()).toEqual({ n: 0 });
    expect(calls.filter((c) => c.method === "editMessageText")).toHaveLength(0);
    expect(calls.filter((c) => c.method === "sendMessage")).toHaveLength(0);
    const answers = calls.filter((c) => c.method === "answerCallbackQuery");
    expect(answers).toHaveLength(2);
    expect(answers.every((c) => c.body.text === undefined)).toBe(true);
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

describe("parseDiscountInput и parseClockInput", () => {
  it("разбирает порог скидки: число, проценты, сброс и отмену", () => {
    expect(parseDiscountInput("10")).toEqual({ kind: "value", value: 10 });
    expect(parseDiscountInput("12,5%")).toEqual({ kind: "value", value: 12.5 });
    expect(parseDiscountInput(" 7.5 % ")).toEqual({ kind: "value", value: 7.5 });
    expect(parseDiscountInput("0")).toEqual({ kind: "value", value: 0 });
    expect(parseDiscountInput("-")).toEqual({ kind: "reset" });
    expect(parseDiscountInput("сброс")).toEqual({ kind: "reset" });
    expect(parseDiscountInput("без порога")).toEqual({ kind: "reset" });
    expect(parseDiscountInput("отмена")).toEqual({ kind: "cancel" });
    expect(parseDiscountInput("abc").kind).toBe("error");
    expect(parseDiscountInput("").kind).toBe("error");
    expect(parseDiscountInput("101").kind).toBe("error");
    expect(parseDiscountInput("-101").kind).toBe("error");
  });

  it("разбирает время тихих часов в формате ЧЧ:ММ", () => {
    expect(parseClockInput("23:00")).toEqual({ kind: "value", value: "23:00" });
    expect(parseClockInput("9:05")).toEqual({ kind: "value", value: "09:05" });
    expect(parseClockInput("00:00")).toEqual({ kind: "value", value: "00:00" });
    expect(parseClockInput("отмена")).toEqual({ kind: "cancel" });
    expect(parseClockInput("24:00").kind).toBe("error");
    expect(parseClockInput("12:60").kind).toBe("error");
    expect(parseClockInput("вечер").kind).toBe("error");
  });
});
