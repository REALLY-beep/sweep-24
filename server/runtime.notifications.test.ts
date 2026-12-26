import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb } from "./db";
import { seededRnd } from "./domain/demo";
import { seedDemo } from "./domain/seed";
import { startRadar, type RadarInstance } from "./runtime";
import { activateSubscription } from "./services/subscriptions";

const ENV_KEYS = ["TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID", "TELEGRAM_ALLOW_DEMO"] as const;
let savedEnv: Record<string, string | undefined> = {};

function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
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

describe("runtime: жизненный цикл диспетчера уведомлений", () => {
  it("после старта ядра дочитывает pending-уведомление из базы и помечает его sent", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sweep-runtime-notify-"));
    const file = path.join(dir, "sweep-demo.db");
    const now = Date.now();

    const seed = openDb(file);
    seedDemo(seed, now, seededRnd(24));
    // Уведомления доставляются только на платном тарифе.
    activateSubscription(seed, undefined, 30, { now: now - 1000 });
    const listing = seed.prepare("SELECT id FROM listings ORDER BY caught_at DESC LIMIT 1").get() as { id: string };
    seed
      .prepare(
        `INSERT INTO notifications(dedupe_key, listing_id, kind, priority, status, attempts, next_attempt_at, created_at,
           text, digest_line, watchlist_ids, discount_pct, source)
         VALUES (?, ?, 'alert', 1, 'pending', 0, ?, ?, '<b>SWEEP</b> тест очереди', '• тест', '[1]', 20, 'demo')`
      )
      .run(listing.id, listing.id, now - 1000, now - 1000);
    seed.close();

    process.env.TELEGRAM_BOT_TOKEN = "runtime-token";
    process.env.TELEGRAM_CHAT_ID = "runtime-chat";
    process.env.TELEGRAM_ALLOW_DEMO = "1";
    const calls: { url: string; body: { text: string; chat_id: string } }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url: String(url), body: JSON.parse(String(init.body)) });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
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
        const row = inst!.db.prepare("SELECT status FROM notifications LIMIT 1").get() as { status: string } | undefined;
        return row?.status === "sent";
      });
      expect(calls).toHaveLength(1);
      expect(calls[0].url).toContain("https://api.telegram.org/bot");
      expect(calls[0].body.chat_id).toBe("runtime-chat");
      expect(calls[0].body.text).toContain("SWEEP");
      expect(calls[0].body.text).not.toContain("runtime-token");
      const row = inst.db.prepare("SELECT status, attempts, sent_at FROM notifications LIMIT 1").get() as {
        status: string;
        attempts: number;
        sent_at: number | null;
      };
      expect(row.status).toBe("sent");
      expect(row.attempts).toBe(1);
      expect(row.sent_at).not.toBeNull();
    } finally {
      await inst?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
