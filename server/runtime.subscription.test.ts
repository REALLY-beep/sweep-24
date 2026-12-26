import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DAY_MS } from "../shared/subscription";
import { TELEGRAM_META } from "../shared/telegram";
import { openDb, setMeta } from "./db";
import { seededRnd } from "./domain/demo";
import { seedDemo } from "./domain/seed";
import { startRadar, type RadarInstance } from "./runtime";
import { ensureUserProfile } from "./services/profiles";
import { activateSubscription } from "./services/subscriptions";

const ENV_KEYS = ["TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID", "TELEGRAM_ALLOW_DEMO"] as const;
let savedEnv: Record<string, string | undefined> = {};

function waitFor(predicate: () => boolean, timeoutMs = 6000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error("waitFor: timeout"));
      }
    }, 20);
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "sweep-runtime-subs-"));
}

function useTelegramEnv(): void {
  process.env.TELEGRAM_BOT_TOKEN = "runtime-token";
  process.env.TELEGRAM_CHAT_ID = "runtime-chat";
  process.env.TELEGRAM_ALLOW_DEMO = "1";
}

interface FetchCall {
  url: string;
  body: { chat_id: string; text: string };
}

function okResponse(): Response {
  return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
}

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("runtime: обслуживание подписок", () => {
  it("на старте применяет free-лимит, закрывает ожидания free-профиля и шлёт напоминание об окончании", async () => {
    const dir = makeDir();
    const file = path.join(dir, "sweep-demo.db");
    const now = Date.now();

    const seed = openDb(file);
    seedDemo(seed, now, seededRnd(24));
    setMeta(seed, TELEGRAM_META.owner, "101");
    // Подписка владельца (default) истекает примерно через сутки — пора напоминать.
    const expiresAt = activateSubscription(seed, undefined, 30, { now: now - 29 * DAY_MS }).expiresAt;

    // Бесплатный профиль с двумя активными поисками и pending-уведомлением.
    ensureUserProfile(seed, "202", { chatId: "202", username: "friend", firstName: "Друг" }, now - 5000);
    const insertWatchlist = seed.prepare(
      `INSERT INTO watchlists(user_id, query, parsed_json, active, notify, created_at, updated_at)
       VALUES (?, ?, '{}', 1, 1, ?, ?)`
    );
    const older = Number(insertWatchlist.run("202", "iphone 13 pro 256", now - 3000, now - 3000).lastInsertRowid);
    const newer = Number(insertWatchlist.run("202", "samsung galaxy s23 ultra 256", now - 2000, now - 2000).lastInsertRowid);
    const listing = seed.prepare("SELECT id FROM listings ORDER BY caught_at DESC LIMIT 1").get() as { id: string };
    seed
      .prepare(
        `INSERT INTO notifications(dedupe_key, user_id, listing_id, kind, priority, status, attempts,
           next_attempt_at, created_at, text, digest_line, watchlist_ids, discount_pct, source)
         VALUES (?, '202', ?, 'alert', 1, 'pending', 0, ?, ?, '<b>SWEEP</b> тест', '• тест', ?, 20, 'demo')`
      )
      .run(`202:${listing.id}`, listing.id, now - 1000, now - 1000, JSON.stringify([newer]));
    seed.close();

    useTelegramEnv();
    const calls: FetchCall[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url: String(url), body: JSON.parse(String(init.body)) });
        return okResponse();
      })
    );

    let inst: RadarInstance | null = null;
    try {
      inst = await startRadar({
        root: dir,
        distDir: null,
        envFile: false,
        dbPath: file,
        port: 0,
        host: "127.0.0.1",
        mode: "demo",
        tickMs: 60_000,
        log: () => undefined
      });
      await waitFor(() => {
        const row = inst!.db
          .prepare("SELECT sent_at FROM subscription_reminders WHERE user_id = 'default' AND period_end = ?")
          .get(expiresAt) as { sent_at: number | null } | undefined;
        return Boolean(row?.sent_at);
      });

      // Напоминание ушло в настроенный чат с текстом, сроком и тарифом.
      expect(calls).toHaveLength(1);
      expect(calls[0].url).toContain("https://api.telegram.org/bot");
      expect(calls[0].url).toContain("/sendMessage");
      expect(calls[0].body.chat_id).toBe("runtime-chat");
      expect(calls[0].body.text).toContain("Подписка SWEEP (24) скоро закончится");
      expect(calls[0].body.text).toContain("Осталось дней: <b>1</b>");
      expect(calls[0].body.text).toContain("600 ⭐ или 4 500 ₸ за 30 дн.");
      expect(calls[0].body.text).toContain("Автопродления нет");
      expect(calls[0].body.text).not.toContain("runtime-token");
      const reminderRow = inst.db
        .prepare("SELECT sent_at FROM subscription_reminders WHERE user_id = 'default' AND period_end = ?")
        .get(expiresAt) as { sent_at: number };
      expect(reminderRow.sent_at).toBeGreaterThanOrEqual(now);

      // Free-лимит: самый новый поиск остался активным, старый встал на паузу.
      expect(
        inst.db.prepare("SELECT id, active FROM watchlists WHERE user_id = '202' ORDER BY id").all()
      ).toEqual([
        { id: older, active: 0 },
        { id: newer, active: 1 }
      ]);

      // Pending-уведомление free-профиля не отправляется, а помечается skipped.
      expect(
        inst.db.prepare("SELECT status, error FROM notifications WHERE user_id = '202'").get()
      ).toEqual({ status: "skipped", error: "Требуется активная подписка SWEEP (24)" });

      // Платные данные и профиль владельца не затронуты.
      expect(inst.db.prepare("SELECT active FROM watchlists WHERE user_id = 'default'").all().length).toBeGreaterThan(0);
      expect(inst.db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE user_id = 'default'").get()).toEqual({ n: 0 });
    } finally {
      await inst?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("периодический тик: временная ошибка Telegram повторяется, после успеха повторно не отправляет", async () => {
    const dir = makeDir();
    const file = path.join(dir, "sweep-demo.db");
    const now = Date.now();
    const seed = openDb(file);
    seedDemo(seed, now, seededRnd(24));
    setMeta(seed, TELEGRAM_META.owner, "101");
    seed.close();

    useTelegramEnv();
    const calls: FetchCall[] = [];
    let attempts = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        attempts++;
        calls.push({ url: String(url), body: JSON.parse(String(init.body)) });
        if (attempts === 1) {
          return new Response(JSON.stringify({ ok: false, description: "Internal Server Error" }), { status: 500 });
        }
        return okResponse();
      })
    );

    let inst: RadarInstance | null = null;
    try {
      inst = await startRadar({
        root: dir,
        distDir: null,
        envFile: false,
        dbPath: file,
        port: 0,
        host: "127.0.0.1",
        mode: "demo",
        tickMs: 60_000,
        subscriptionMaintenanceMs: 1000,
        log: () => undefined
      });
      // Подписка появляется уже после старта — её подхватит периодический тик.
      const expiresAt = activateSubscription(inst.db, undefined, 30, { now: Date.now() - 29 * DAY_MS }).expiresAt;
      await waitFor(() => {
        const row = inst!.db
          .prepare("SELECT sent_at FROM subscription_reminders WHERE user_id = 'default' AND period_end = ?")
          .get(expiresAt) as { sent_at: number | null } | undefined;
        return Boolean(row?.sent_at);
      });

      // Первая попытка получила 500 (повторяемая ошибка), вторая через тик — 200.
      expect(calls.length).toBe(2);
      for (const call of calls) {
        expect(call.body.chat_id).toBe("runtime-chat");
        expect(call.body.text).toContain("Подписка SWEEP (24) скоро закончится");
      }

      // Ещё один тик после успеха не шлёт дубль.
      await sleep(1300);
      expect(calls.length).toBe(2);
      expect(
        inst.db.prepare("SELECT COUNT(*) AS n FROM subscription_reminders WHERE user_id = 'default'").get()
      ).toEqual({ n: 1 });
    } finally {
      await inst?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("постоянная ошибка Telegram (400) не повторяется на следующих тиках", async () => {
    const dir = makeDir();
    const file = path.join(dir, "sweep-demo.db");
    const now = Date.now();
    const seed = openDb(file);
    seedDemo(seed, now, seededRnd(24));
    setMeta(seed, TELEGRAM_META.owner, "101");
    seed.close();

    useTelegramEnv();
    const calls: FetchCall[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url: String(url), body: JSON.parse(String(init.body)) });
        return new Response(JSON.stringify({ ok: false, description: "Bad Request: chat not found" }), { status: 400 });
      })
    );

    const logs: string[] = [];
    let inst: RadarInstance | null = null;
    try {
      inst = await startRadar({
        root: dir,
        distDir: null,
        envFile: false,
        dbPath: file,
        port: 0,
        host: "127.0.0.1",
        mode: "demo",
        tickMs: 60_000,
        subscriptionMaintenanceMs: 1000,
        log: (message) => logs.push(message)
      });
      activateSubscription(inst.db, undefined, 30, { now: Date.now() - 29 * DAY_MS });
      await waitFor(() => calls.length >= 1);
      expect(logs.some((line) => line.includes("напоминание о подписке не отправлено (default)"))).toBe(true);
      expect(calls).toHaveLength(1);

      // Следующие тики (>= 1 с) не повторяют заведомо отклонённую отправку.
      await sleep(1500);
      expect(calls).toHaveLength(1);
      expect(inst.db.prepare("SELECT COUNT(*) AS n FROM subscription_reminders").get()).toEqual({ n: 0 });
    } finally {
      await inst?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("close() отменяет зависшую отправку напоминания и закрывает базу", async () => {
    const dir = makeDir();
    const file = path.join(dir, "sweep-demo.db");
    const now = Date.now();
    const seed = openDb(file);
    seedDemo(seed, now, seededRnd(24));
    setMeta(seed, TELEGRAM_META.owner, "101");
    activateSubscription(seed, undefined, 30, { now: now - 29 * DAY_MS });
    seed.close();

    useTelegramEnv();
    let fetchCalls = 0;
    let aborted = false;
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) => {
        fetchCalls++;
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          const onAbort = () => {
            aborted = true;
            reject(new Error("aborted"));
          };
          if (signal?.aborted) onAbort();
          else signal?.addEventListener("abort", onAbort, { once: true });
        });
      })
    );

    let inst: RadarInstance | null = null;
    try {
      inst = await startRadar({
        root: dir,
        distDir: null,
        envFile: false,
        dbPath: file,
        port: 0,
        host: "127.0.0.1",
        mode: "demo",
        tickMs: 60_000,
        subscriptionMaintenanceMs: 60_000,
        log: () => undefined
      });
      await waitFor(() => fetchCalls === 1);

      const started = Date.now();
      await inst.close();
      expect(Date.now() - started).toBeLessThan(2000);
      expect(aborted).toBe(true);
      expect(fetchCalls).toBe(1);

      // База закрыта, напоминание не отмечено отправленным.
      expect(() => inst!.db.prepare("SELECT 1 AS x").get()).toThrow();
      const reopened = openDb(file);
      try {
        expect(reopened.prepare("SELECT COUNT(*) AS n FROM subscription_reminders").get()).toEqual({ n: 0 });
      } finally {
        reopened.close();
      }
    } finally {
      await inst?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
