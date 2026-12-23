import { describe, expect, it } from "vitest";
import { getMeta, openDb, setMeta, type Db } from "../db";
import { DEFAULT_NOTIFICATION_SETTINGS } from "../../shared/notifications";
import { TELEGRAM_META as K } from "../../shared/telegram";
import { getNotificationSettings, patchNotificationSettings } from "./notifications";
import { getUserProfile } from "./profiles";
import { createWatchlist, getWatchlists } from "./queries";
import type { SecretCipher } from "./telegramConnection";
import { createTelegramBot, parsePriceInput } from "./telegramBot";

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
  opts: { setup?: (db: Db) => void; holdEdit?: boolean; fileJson?: string } = {}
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

  const bot = createTelegramBot(db, { mode: "olx", secretCipher: cipher, fetchImpl: fakeFetch });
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
  it("/start присылает главное меню ровно из трёх кнопок, а «Статус» открывает поиски и пульт", async () => {
    const { calls } = await runUpdates([msg(1, "/start"), cb(2, "status")]);

    const menuCall = calls.find((c) => c.method === "setChatMenuButton" && c.body.chat_id === undefined);
    expect(menuCall?.body).toEqual({
      menu_button: { type: "web_app", text: "App", web_app: { url: "https://example.test/" } }
    });
    const defaultMenu = calls.find((c) => c.method === "setChatMenuButton" && c.body.chat_id === 42);
    expect(defaultMenu?.body).toEqual({ chat_id: 42, menu_button: { type: "default" } });

    const sent = calls.find((c) => c.method === "sendMessage");
    expect(sent).toBeDefined();
    const mainButtons = flatButtons(sent!.body.reply_markup);
    expect(mainButtons.map((b) => b.callback_data)).toEqual(["status", "alerts", "settings"]);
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
      expect(flatButtons(message.body.reply_markup)).toHaveLength(3);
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
    expect(flatButtons(friend[0].body.reply_markup)).toHaveLength(3);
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
