import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb } from "./db";
import { startRadar, type RadarInstance } from "./runtime";
import { createUsdtInvoice } from "./services/payments";
import { DEFAULT_TARIFF_SETTINGS } from "../shared/subscription";
import {
  USDT_TON_MASTER_ADDRESS,
  encodeTonFriendlyAddress
} from "../shared/tonAddress";

const WALLET = DEFAULT_TARIFF_SETTINGS.usdtAddress;
const SENDER = encodeTonFriendlyAddress("0:" + "5".repeat(64)) as string;
const TX_HASH = "a".repeat(64);

interface PendingUsdtRow {
  id: number;
  amount: number;
  invoice_payload: string;
  created_at: number;
}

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
    }, 10);
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json" }
  });
}

function tonEventFor(row: PendingUsdtRow, eventId = "runtime-evt-1", txHash = TX_HASH) {
  return {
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
    base_transactions: [{ hash: txHash, lt: "1" }]
  };
}

function latestPendingUsdtRow(inst: RadarInstance): PendingUsdtRow | undefined {
  return inst.db
    .prepare(
      `SELECT id, amount, invoice_payload, created_at FROM payments
       WHERE provider = 'usdt' AND status = 'pending'
       ORDER BY id DESC LIMIT 1`
    )
    .get() as PendingUsdtRow | undefined;
}

describe("runtime SWEEP (24): фоновый наблюдатель USDT (TON)", () => {
  const dirs: string[] = [];
  const instances: RadarInstance[] = [];

  function makeDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sweep-usdt-runtime-"));
    dirs.push(dir);
    return dir;
  }

  function precreatePendingInvoice(dbFile: string): PendingUsdtRow {
    const db = openDb(dbFile);
    const created = createUsdtInvoice(db, "default", { now: Date.now() });
    if (!created.ok) throw new Error(created.error);
    const row = db
      .prepare("SELECT id, amount, invoice_payload, created_at FROM payments WHERE id = ?")
      .get(created.invoice.paymentId) as unknown as PendingUsdtRow;
    db.close();
    return row;
  }

  afterEach(async () => {
    for (const inst of instances.splice(0)) {
      await inst.close().catch(() => undefined);
    }
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("без pending-счетов не ходит в TON API, а создание счёта будит опрос и активирует подписку", async () => {
    const dir = makeDir();
    const dbFile = path.join(dir, "usdt-wake.db");
    const logs: string[] = [];
    let inst: RadarInstance | null = null;
    const usdtFetchImpl = vi.fn(async () => {
      const row = latestPendingUsdtRow(inst!);
      if (!row) return jsonResponse({ events: [] });
      return jsonResponse({ events: [tonEventFor(row)] });
    });

    inst = await startRadar({
      root: dir,
      distDir: null,
      envFile: false,
      dbPath: dbFile,
      demoDbPath: dbFile,
      port: 0,
      host: "127.0.0.1",
      mode: "demo",
      tickMs: 60_000,
      usdtFetchImpl: usdtFetchImpl as unknown as typeof fetch,
      usdtApiKey: "runtime-ton-key",
      usdtPollMs: 60_000,
      subscriptionMaintenanceMs: 60_000,
      log: (message) => logs.push(message)
    });
    instances.push(inst);

    await waitFor(() => logs.some((line) => line.includes("[sweep] ядро запущено")));
    // Стартовый проход наблюдателя не должен обращаться к сети без активных счетов.
    await sleep(60);
    expect(usdtFetchImpl).not.toHaveBeenCalled();
    expect(
      (inst.db.prepare("SELECT COUNT(*) AS n FROM payments WHERE provider = 'usdt'").get() as { n: number }).n
    ).toBe(0);

    // Создаём счёт через локальный HTTP API: хук onSubscriptionChanged сразу будит watcher,
    // несмотря на интервал опроса 60 секунд.
    const response = await fetch(`${inst.url}/api/subscription/usdt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}"
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      ok: boolean;
      reused: boolean;
      invoice: { paymentId: number; amount: number; currency: string; days: number; address: string; memo: string };
    };
    expect(body).toMatchObject({
      ok: true,
      reused: false,
      invoice: {
        amount: 10.01,
        currency: "USDT",
        days: 30,
        address: WALLET
      }
    });
    expect(body.invoice.memo).toMatch(/^sw24-usdt-[0-9a-f]{16}$/);

    await waitFor(() => usdtFetchImpl.mock.calls.length >= 1);
    await waitFor(() => logs.some((line) => line.includes("USDT: получена оплата")));
    await waitFor(() => {
      const row = inst!.db
        .prepare("SELECT status, operation_id FROM payments WHERE provider = 'usdt' AND id = ?")
        .get(body.invoice.paymentId) as { status: string; operation_id: string | null };
      return row.status === "approved" && row.operation_id === "runtime-evt-1";
    });

    const [tonUrl, tonInit] = usdtFetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(tonUrl).toBe(`https://tonapi.io/v2/accounts/${encodeURIComponent(WALLET)}/events?limit=10`);
    expect(tonInit.method).toBe("GET");
    expect((tonInit.headers as Record<string, string>).Authorization).toBe("Bearer runtime-ton-key");

    const payment = inst.db
      .prepare(
        `SELECT provider, status, amount, currency, days, operation_id, reviewed_by,
                receipt_url, receipt_kind, paid_at, reviewed_at, user_id
         FROM payments WHERE id = ?`
      )
      .get(body.invoice.paymentId) as Record<string, unknown>;
    expect(payment).toMatchObject({
      provider: "usdt",
      status: "approved",
      amount: 10.01,
      currency: "USDT",
      days: 30,
      operation_id: "runtime-evt-1",
      reviewed_by: "system:usdt",
      receipt_url: `https://tonviewer.com/transaction/${TX_HASH}`,
      receipt_kind: "url",
      user_id: "default"
    });
    expect(Number(payment.paid_at)).toBeGreaterThan(0);
    expect(payment.reviewed_at).toBe(payment.paid_at);

    expect(
      logs.some((line) => line.includes("[sweep] USDT: получена оплата, активирована подписка (платежей: 1)"))
    ).toBe(true);

    const info = await fetch(`${inst.url}/api/subscription`);
    expect(info.status).toBe(200);
    expect(await info.json()).toMatchObject({ plan: "paid", active: true, usdtInvoice: null });

    // После активации pending-счетов нет — новых запросов к TON API не будет.
    await sleep(80);
    expect(usdtFetchImpl).toHaveBeenCalledTimes(1);

    await inst.close();
    instances.pop();
    expect(() => inst!.db.prepare("SELECT 1 AS x").get()).toThrow();
  });

  it("логирует ошибку TON API и восстанавливается на следующем проходе", async () => {
    const dir = makeDir();
    const dbFile = path.join(dir, "usdt-recovery.db");
    const row = precreatePendingInvoice(dbFile);
    const logs: string[] = [];
    let calls = 0;
    const usdtFetchImpl = vi.fn(async () => {
      calls++;
      if (calls === 1) throw new Error("boom");
      return jsonResponse({ events: [tonEventFor(row, "runtime-evt-recovery", "b".repeat(64))] });
    });

    const inst = await startRadar({
      root: dir,
      distDir: null,
      envFile: false,
      dbPath: dbFile,
      demoDbPath: dbFile,
      port: 0,
      host: "127.0.0.1",
      mode: "demo",
      tickMs: 60_000,
      usdtFetchImpl: usdtFetchImpl as unknown as typeof fetch,
      usdtPollMs: 25,
      subscriptionMaintenanceMs: 60_000,
      log: (message) => logs.push(message)
    });
    instances.push(inst);

    await waitFor(() =>
      logs.some((line) => line.includes("[sweep] USDT: не удалось проверить оплату:") && line.includes("boom"))
    );
    expect(usdtFetchImpl).toHaveBeenCalledTimes(1);
    expect(
      inst.db.prepare("SELECT status FROM payments WHERE id = ?").get(row.id)
    ).toEqual({ status: "pending" });

    await waitFor(() => logs.some((line) => line.includes("[sweep] USDT: связь с TON API восстановлена")));
    await waitFor(() => logs.some((line) => line.includes("[sweep] USDT: получена оплата")));
    expect(usdtFetchImpl).toHaveBeenCalledTimes(2);
    expect(
      inst.db
        .prepare("SELECT status, operation_id, reviewed_by FROM payments WHERE id = ?")
        .get(row.id)
    ).toEqual({ status: "approved", operation_id: "runtime-evt-recovery", reviewed_by: "system:usdt" });

    const info = await fetch(`${inst.url}/api/subscription`);
    expect(await info.json()).toMatchObject({ plan: "paid", active: true, usdtInvoice: null });

    await sleep(80);
    expect(usdtFetchImpl).toHaveBeenCalledTimes(2);

    await inst.close();
    instances.pop();
  });

  it("close() отменяет незавершённый запрос к TON API и закрывает базу, не логируя ложную ошибку", async () => {
    const dir = makeDir();
    const dbFile = path.join(dir, "usdt-close.db");
    precreatePendingInvoice(dbFile);
    const logs: string[] = [];
    let capturedSignal: AbortSignal | null | undefined;
    let fetchStarted = false;
    let fetchAborted = false;
    const usdtFetchImpl = vi.fn((_url: string, init?: RequestInit) => {
      fetchStarted = true;
      capturedSignal = init?.signal;
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        const onAbort = () => {
          fetchAborted = true;
          reject(new Error("aborted"));
        };
        if (signal?.aborted) onAbort();
        else signal?.addEventListener("abort", onAbort, { once: true });
      });
    });

    const inst = await startRadar({
      root: dir,
      distDir: null,
      envFile: false,
      dbPath: dbFile,
      demoDbPath: dbFile,
      port: 0,
      host: "127.0.0.1",
      mode: "demo",
      tickMs: 60_000,
      usdtFetchImpl: usdtFetchImpl as unknown as typeof fetch,
      usdtPollMs: 60_000,
      subscriptionMaintenanceMs: 60_000,
      log: (message) => logs.push(message)
    });
    instances.push(inst);

    await waitFor(() => fetchStarted);
    expect(capturedSignal).toBeInstanceOf(AbortSignal);
    expect(capturedSignal!.aborted).toBe(false);

    await inst.close();
    instances.pop();

    expect(fetchAborted).toBe(true);
    expect(capturedSignal!.aborted).toBe(true);
    expect(usdtFetchImpl).toHaveBeenCalledTimes(1);
    expect(logs.some((line) => line.includes("USDT: не удалось проверить оплату"))).toBe(false);
    expect(() => inst.db.prepare("SELECT 1 AS x").get()).toThrow();
    await expect(fetch(`${inst.url}/api/health`)).rejects.toThrow();
  });
});
