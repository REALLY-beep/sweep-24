import { createHash } from "node:crypto";
import type { FastifyInstance, HTTPMethods, InjectOptions } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEVICE_ID_RE,
  DEVICE_LINK_CODE_RE,
  DEVICE_REQUEST_ID_RE,
  DEVICE_TOKEN_RE,
  TELEGRAM_DEVICE_LINK_TTL_MS,
  TELEGRAM_DEVICE_PAIR_TTL_MS,
  TELEGRAM_DEVICE_TOKEN_HEADER,
  type DevicePlatform
} from "../shared/devices";
import { TELEGRAM_META as K } from "../shared/telegram";
import {
  SYNC_MAX_BYTES,
  emptySyncSnapshot,
  syncWatchlistKey,
  validateSyncSnapshot,
  type SyncSnapshot
} from "../shared/sync";
import { buildApp } from "./app";
import { getMeta, openDb, setMeta } from "./db";
import { confirmDeviceLink, createDevicePairCode, denyDeviceLink, inspectDeviceLinkCode, revokeDevice } from "./services/deviceAuth";
import { getNotificationSettings, patchNotificationSettings } from "./services/notifications";
import { createStarsInvoice } from "./services/payments";
import { createWatchlist, getWatchlists } from "./services/queries";
import { ensureUserProfile } from "./services/profiles";
import { getSyncDeviceToken } from "./services/syncClient";
import { activateSubscription } from "./services/subscriptions";
import type { SecretCipher } from "./services/telegramConnection";

const NOW = 1_800_000_000_000;
const REMOTE_URL = "http://127.0.0.1:4100";
const TELEGRAM_TOKEN = "123456:ABCDEFGHIJ";
const USERNAME = "sweep24_kz_bot";
const REMOTE_ADDRESS = "192.0.2.10";
const REMOTE_HOST = "sync.example.test";

const cipher: SecretCipher = {
  encrypt: (plain) => `enc:${Buffer.from(plain, "utf8").toString("base64")}`,
  decrypt: (value) =>
    value.startsWith("enc:") ? Buffer.from(value.slice(4), "base64").toString("utf8") : ""
};

const cleanup: (() => Promise<void> | void)[] = [];

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => {
    throw new Error("Сеть отключена в тестах синхронизации");
  }));
});

afterEach(async () => {
  vi.unstubAllGlobals();
  while (cleanup.length) {
    const fn = cleanup.pop();
    try {
      await fn?.();
    } catch {
      // Закрытие тестового стенда не должно маскировать ошибку теста.
    }
  }
});

function makeRemote(opts: { configured?: boolean; owner?: string } = {}) {
  const db = openDb(":memory:");
  // Платный тариф: синхронизация и устройства доступны только paid-профилям
  // (владелец 42 → default; отдельный платный профиль 43 для проверки изоляции).
  activateSubscription(db, undefined, 30, { now: NOW - 1000 });
  activateSubscription(db, "42", 30, { now: NOW - 1000 });
  activateSubscription(db, "43", 30, { now: NOW - 1000 });
  if (opts.configured !== false) {
    setMeta(db, K.provider, "personal");
    setMeta(db, K.username, USERNAME);
    setMeta(db, K.token, cipher.encrypt(TELEGRAM_TOKEN));
  }
  if (opts.owner) setMeta(db, K.owner, opts.owner);
  let clock = NOW;
  const app = buildApp({ db, mode: "olx", secretCipher: cipher, now: () => clock });
  cleanup.push(async () => {
    await app.close();
    db.close();
  });
  return {
    db,
    app,
    now: () => clock,
    setNow: (value: number) => {
      clock = value;
    }
  };
}

function injectFetch(app: FastifyInstance): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const parsed = new URL(url);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    // Запросы клиента синхронизации приходят на сервер как удалённые: только так
    // apiAuth проверяет X-Sweep-Device и не считает запрос локальным пультом.
    const res = await app.inject({
      method: (init?.method ?? "GET") as HTTPMethods,
      url: `${parsed.pathname}${parsed.search}`,
      headers: { ...headers, host: REMOTE_HOST },
      remoteAddress: REMOTE_ADDRESS,
      payload: typeof init?.body === "string" ? init.body : undefined
    });
    const outHeaders = new Headers();
    for (const [key, value] of Object.entries(res.headers)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) value.forEach((item) => outHeaders.append(key, String(item)));
      else outHeaders.set(key, String(value));
    }
    return new Response(res.body, { status: res.statusCode, headers: outHeaders });
  }) as typeof fetch;
}

interface RequestOptions {
  body?: unknown;
  raw?: string;
  headers?: Record<string, string | string[]>;
}

function hasHeader(headers: Record<string, string | string[]>, name: string): boolean {
  return Object.keys(headers).some((key) => key.toLowerCase() === name.toLowerCase());
}

async function injectRemote(
  app: FastifyInstance,
  method: string,
  url: string,
  opts: RequestOptions = {}
) {
  const headers: Record<string, string | string[]> = { host: REMOTE_HOST, ...(opts.headers ?? {}) };
  let payload: string | undefined;
  if (opts.raw !== undefined) payload = opts.raw;
  else if (opts.body !== undefined) {
    payload = JSON.stringify(opts.body);
    if (!hasHeader(headers, "content-type")) headers["content-type"] = "application/json";
  }
  return app.inject({
    method: method as HTTPMethods,
    url,
    headers,
    remoteAddress: REMOTE_ADDRESS,
    ...(payload !== undefined ? { payload } : {})
  } as InjectOptions);
}

async function injectLocal(app: FastifyInstance, method: string, url: string, opts: RequestOptions = {}) {
  const headers: Record<string, string | string[]> = { ...(opts.headers ?? {}) };
  let payload: string | undefined;
  if (opts.raw !== undefined) payload = opts.raw;
  else if (opts.body !== undefined) {
    payload = JSON.stringify(opts.body);
    if (!hasHeader(headers, "content-type")) headers["content-type"] = "application/json";
  }
  return app.inject({
    method: method as HTTPMethods,
    url,
    headers,
    ...(payload !== undefined ? { payload } : {})
  } as InjectOptions);
}

function makeLocal(fetchImpl?: typeof fetch) {
  const db = openDb(":memory:");
  activateSubscription(db, undefined, 30, { now: NOW - 1000 });
  let clock = NOW;
  const app = buildApp({
    db,
    mode: "olx",
    secretCipher: cipher,
    now: () => clock,
    ...(fetchImpl ? { syncFetchImpl: fetchImpl } : {})
  });
  cleanup.push(async () => {
    await app.close();
    db.close();
  });
  return {
    db,
    app,
    now: () => clock,
    setNow: (value: number) => {
      clock = value;
    }
  };
}

interface LinkedDevice {
  token: string;
  tokenId: string;
  device: {
    id: string;
    name: string;
    platform: DevicePlatform;
    telegramUserId: string;
    createdAt: number;
    lastSeenAt: number;
    lastSyncAt: number | null;
  };
  account: { name: string; username: string | null };
}

async function linkDeviceOverHttp(
  remote: ReturnType<typeof makeRemote>,
  opts: { userId?: number; name?: string; platform?: string; username?: string; firstName?: string } = {}
): Promise<LinkedDevice> {
  const userId = opts.userId ?? 42;
  const created = await injectRemote(remote.app, "POST", "/api/device-links", {
    body: { name: opts.name ?? "Рабочий ПК", platform: opts.platform ?? "windows" }
  });
  expect(created.statusCode).toBe(201);
  const start = created.json() as { requestId: string; pollToken: string; url: string; expiresAt: number };
  const code = (new URL(start.url).searchParams.get("start") ?? "").replace(/^dl_/, "");
  expect(code).toMatch(DEVICE_LINK_CODE_RE);
  const inspected = inspectDeviceLinkCode(remote.db, code, remote.now());
  if (inspected.status !== "pending") throw new Error(`Ожидалась заявка, получено: ${inspected.status}`);
  const confirmed = confirmDeviceLink(
    remote.db,
    inspected.requestId,
    userId,
    { username: opts.username ?? "alice_kz", firstName: opts.firstName ?? "Алиса" },
    remote.now()
  );
  if (!confirmed.ok) throw new Error(`Не удалось подтвердить заявку: ${confirmed.reason}`);
  const polled = await injectRemote(remote.app, "POST", "/api/device-links/poll", {
    body: { requestId: start.requestId, pollToken: start.pollToken }
  });
  expect(polled.statusCode).toBe(200);
  const result = polled.json() as {
    status: string;
    deviceToken: string;
    device: LinkedDevice["device"];
    account: LinkedDevice["account"];
  };
  expect(result.status).toBe("linked");
  expect(result.deviceToken).toMatch(DEVICE_TOKEN_RE);
  return { token: result.deviceToken, tokenId: result.device.id, device: result.device, account: result.account };
}

function snapshotWithWatchlist(query: string, at: number, name: string | null = "Планшет"): SyncSnapshot {
  const snapshot = emptySyncSnapshot(0);
  snapshot.watchlists.push({
    key: syncWatchlistKey(query),
    query,
    name,
    active: true,
    notify: true,
    minDiscountPct: null,
    createdAt: at,
    updatedAt: at,
    deleted: false
  });
  const checked = validateSyncSnapshot(snapshot);
  if (!checked.ok) throw new Error(`Некорректный тестовый снимок: ${checked.error}`);
  return checked.value;
}

describe("Публичные маршруты привязки устройства", () => {
  it("POST /api/device-links требует персонального бота и проверяет поля", async () => {
    const unconfigured = makeRemote({ configured: false, owner: "42" });
    const denied = await injectRemote(unconfigured.app, "POST", "/api/device-links", {
      body: { name: "ПК", platform: "windows" }
    });
    expect(denied.statusCode).toBe(409);
    expect(denied.json()).toEqual({ error: expect.stringContaining("персонального бота") });

    const remote = makeRemote({ owner: "42" });
    const cases: { body?: unknown; raw?: string; status: number }[] = [
      { body: [], status: 400 },
      { body: { name: "ПК", extra: true }, status: 400 },
      { body: { name: "ПК", platform: 42 }, status: 400 },
      { body: { name: 42, platform: "windows" }, status: 400 },
      { body: { name: "   ", platform: "windows" }, status: 400 },
      { body: { name: "x".repeat(65), platform: "windows" }, status: 400 },
      { body: { name: "ПК\nПК", platform: "windows" }, status: 400 }
    ];
    for (const item of cases) {
      const res = await injectRemote(remote.app, "POST", "/api/device-links", { body: item.body, raw: item.raw });
      expect(res.statusCode, JSON.stringify(item.body)).toBe(item.status);
      expect(res.json()).toEqual({ error: expect.any(String) });
    }

    const ok = await injectRemote(remote.app, "POST", "/api/device-links", {
      body: { name: "  Рабочий   ПК ", platform: "win32" }
    });
    expect(ok.statusCode).toBe(201);
    const body = ok.json() as { requestId: string; pollToken: string; url: string; expiresAt: number };
    expect(body.requestId).toMatch(DEVICE_REQUEST_ID_RE);
    expect(body.pollToken).toMatch(DEVICE_TOKEN_RE);
    expect(body.url).toMatch(/^https:\/\/t\.me\/sweep24_kz_bot\?start=dl_[A-Za-z0-9_-]{32}$/);
    expect(body.expiresAt).toBe(NOW + TELEGRAM_DEVICE_LINK_TTL_MS);
    expect(ok.headers["cache-control"]).toBe("no-store");

    const row = remote.db.prepare("SELECT * FROM device_link_requests").get() as Record<string, unknown>;
    expect(row).toMatchObject({
      id: body.requestId,
      device_name: "Рабочий ПК",
      platform: "windows",
      status: "pending",
      created_at: NOW,
      expires_at: body.expiresAt
    });
    // В базе только хеши кода и poll-секрета, не открытые значения.
    expect(String(row.code_hash)).toMatch(/^[0-9a-f]{64}$/);
    expect(String(row.poll_hash)).toMatch(/^[0-9a-f]{64}$/);
    const storedText = Object.values(row).map(String).join("\n");
    expect(storedText).not.toContain(body.pollToken);
    expect(storedText).not.toContain(new URL(body.url).searchParams.get("start")!.slice(3));
  });

  it("POST /api/device-links/poll проверяет тело и poll-токен", async () => {
    const remote = makeRemote({ owner: "42" });
    const created = await injectRemote(remote.app, "POST", "/api/device-links", {
      body: { name: "ПК", platform: "windows" }
    });
    const { requestId, pollToken } = created.json() as { requestId: string; pollToken: string };

    const invalidBodies: unknown[] = [
      [],
      { requestId },
      { requestId, pollToken, extra: true },
      { requestId: "short", pollToken },
      { requestId, pollToken: "short" }
    ];
    for (const body of invalidBodies) {
      const res = await injectRemote(remote.app, "POST", "/api/device-links/poll", { body });
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(res.json()).toEqual({ error: expect.any(String) });
    }

    const wrongToken = await injectRemote(remote.app, "POST", "/api/device-links/poll", {
      body: { requestId, pollToken: "A".repeat(43) }
    });
    expect(wrongToken.statusCode).toBe(403);
    expect(wrongToken.json()).toEqual({ error: expect.stringContaining("не найдена") });
    // Неверный токен не удаляет заявку.
    expect(remote.db.prepare("SELECT COUNT(*) AS n FROM device_link_requests").get()).toEqual({ n: 1 });

    const pending = await injectRemote(remote.app, "POST", "/api/device-links/poll", {
      body: { requestId, pollToken }
    });
    expect(pending.statusCode).toBe(200);
    expect(pending.json()).toEqual({ status: "pending" });

    const unknown = await injectRemote(remote.app, "POST", "/api/device-links/poll", {
      body: { requestId: "B".repeat(22), pollToken: "C".repeat(43) }
    });
    expect(unknown.statusCode).toBe(200);
    expect(unknown.json()).toEqual({ status: "expired" });

    const missing = await injectRemote(remote.app, "POST", "/api/device-links/poll");
    expect(missing.statusCode).toBe(400);
  });

  it("подтверждение в боте одноразово выдаёт device-токен, а отказ и истечение закрывают заявку", async () => {
    const remote = makeRemote({ owner: "42" });

    // 1. Подтверждение.
    const created = await injectRemote(remote.app, "POST", "/api/device-links", {
      body: { name: "ПК Алисы", platform: "windows" }
    });
    const start = created.json() as { requestId: string; pollToken: string; url: string; expiresAt: number };
    const code = new URL(start.url).searchParams.get("start")!.replace(/^dl_/, "");
    const inspected = inspectDeviceLinkCode(remote.db, code, NOW);
    expect(inspected).toMatchObject({ status: "pending", requestId: start.requestId, deviceName: "ПК Алисы", platform: "windows" });
    if (inspected.status !== "pending") throw new Error("Ожидалась активная заявка");

    remote.setNow(NOW + 100);
    const confirmed = confirmDeviceLink(remote.db, inspected.requestId, 42, { username: "alice_kz", firstName: "Алиса" }, remote.now());
    expect(confirmed).toEqual({ ok: true, deviceName: "ПК Алисы", platform: "windows" });
    // Повторное подтверждение уже обработанной заявки не проходит.
    expect(confirmDeviceLink(remote.db, inspected.requestId, 42, {}, remote.now())).toEqual({ ok: false, reason: "processed" });

    const linkedRes = await injectRemote(remote.app, "POST", "/api/device-links/poll", {
      body: { requestId: start.requestId, pollToken: start.pollToken }
    });
    expect(linkedRes.statusCode).toBe(200);
    const linked = linkedRes.json() as {
      status: string;
      deviceToken: string;
      device: Record<string, unknown>;
      account: { name: string; username: string | null };
    };
    expect(linked.status).toBe("linked");
    expect(linked.deviceToken).toMatch(DEVICE_TOKEN_RE);
    expect(linked.device).toMatchObject({
      name: "ПК Алисы",
      platform: "windows",
      telegramUserId: "42",
      createdAt: NOW + 100,
      lastSeenAt: NOW + 100,
      lastSyncAt: null
    });
    expect(String(linked.device.id)).toMatch(DEVICE_ID_RE);
    expect(linked.account).toEqual({ name: "Алиса", username: "alice_kz" });
    expect(linked.device).not.toHaveProperty("tokenHash");
    expect(linked.device).not.toHaveProperty("token");
    // Заявка удалена после выдачи токена.
    expect(remote.db.prepare("SELECT COUNT(*) AS n FROM device_link_requests").get()).toEqual({ n: 0 });
    const deviceRow = remote.db.prepare("SELECT token_hash, telegram_user_id FROM devices").get() as
      { token_hash: string; telegram_user_id: string };
    expect(deviceRow.token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(deviceRow.token_hash).not.toContain(linked.deviceToken);
    expect(deviceRow.telegram_user_id).toBe("42");

    // Повторный опрос после выдачи — expired, токен больше не выдаётся.
    const again = await injectRemote(remote.app, "POST", "/api/device-links/poll", {
      body: { requestId: start.requestId, pollToken: start.pollToken }
    });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ status: "expired" });

    // 2. Отказ в боте.
    const toDeny = await injectRemote(remote.app, "POST", "/api/device-links", {
      body: { name: "Чужой ПК", platform: "linux" }
    });
    const denyStart = toDeny.json() as { requestId: string; pollToken: string };
    const denied = denyDeviceLink(remote.db, denyStart.requestId, 42, { username: "alice_kz" }, NOW + 200);
    expect(denied).toEqual({ ok: true, deviceName: "Чужой ПК", platform: "linux" });
    const deniedPoll = await injectRemote(remote.app, "POST", "/api/device-links/poll", {
      body: { requestId: denyStart.requestId, pollToken: denyStart.pollToken }
    });
    expect(deniedPoll.statusCode).toBe(200);
    expect(deniedPoll.json()).toEqual({ status: "denied" });
    expect(remote.db.prepare("SELECT COUNT(*) AS n FROM device_link_requests").get()).toEqual({ n: 0 });
    expect(remote.db.prepare("SELECT COUNT(*) AS n FROM devices").get()).toEqual({ n: 1 });

    // 3. Истечение срока.
    remote.setNow(NOW + 1_000);
    const expiring = await injectRemote(remote.app, "POST", "/api/device-links", {
      body: { name: "Старый ПК", platform: "macos" }
    });
    const expStart = expiring.json() as { requestId: string; pollToken: string; expiresAt: number };
    expect(expStart.expiresAt).toBe(NOW + 1_000 + TELEGRAM_DEVICE_LINK_TTL_MS);
    remote.setNow(expStart.expiresAt);
    const expiredPoll = await injectRemote(remote.app, "POST", "/api/device-links/poll", {
      body: { requestId: expStart.requestId, pollToken: expStart.pollToken }
    });
    expect(expiredPoll.statusCode).toBe(200);
    expect(expiredPoll.json()).toEqual({ status: "expired" });
    expect(remote.db.prepare("SELECT COUNT(*) AS n FROM device_link_requests").get()).toEqual({ n: 0 });
    expect(remote.db.prepare("SELECT COUNT(*) AS n FROM devices").get()).toEqual({ n: 1 });
  });

  it("POST /api/device-pair доступен удалённо без device-заголовка, проверяет тела и обменивает код одноразово", async () => {
    const remote = makeRemote({ owner: "42" });
    const code = createDevicePairCode(remote.db, "42", NOW);
    const stored = remote.db.prepare("SELECT * FROM device_pair_codes").get() as Record<string, unknown>;
    expect(stored.code_hash).toBe(sha256(code.code.replace("-", "")));
    expect(JSON.stringify(stored)).not.toContain(code.code.replace("-", ""));

    const invalidBodies: { body?: unknown; raw?: string; status: number }[] = [
      { body: [], status: 400 },
      { body: { code: code.code, extra: true }, status: 400 },
      { body: { code: 42, name: "ПК" }, status: 400 },
      { body: { code: code.code, name: 42 }, status: 400 },
      { body: { code: code.code, platform: 42 }, status: 400 },
      { body: { code: "short", name: "ПК" }, status: 400 },
      { body: { code: code.code, name: "   " }, status: 400 },
      { body: { code: code.code, name: "x".repeat(65) }, status: 400 },
      { body: { code: code.code, name: "ПК\nПК" }, status: 400 }
    ];
    for (const item of invalidBodies) {
      const res = await injectRemote(remote.app, "POST", "/api/device-pair", { body: item.body, raw: item.raw });
      expect(res.statusCode, JSON.stringify(item.body ?? item.raw)).toBe(item.status);
      expect(res.json()).toEqual({ error: expect.any(String) });
    }
    // Неудачные попытки не сжигают код.
    expect(remote.db.prepare("SELECT COUNT(*) AS n FROM device_pair_codes").get()).toEqual({ n: 1 });

    const unknown = await injectRemote(remote.app, "POST", "/api/device-pair", {
      body: { code: "ZZZZ-ZZZZ", name: "ПК", platform: "windows" }
    });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toEqual({ error: expect.stringContaining("не найден") });

    const ok = await injectRemote(remote.app, "POST", "/api/device-pair", {
      body: { code: code.code.toLowerCase(), name: "  ПК по коду  ", platform: "win32" }
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers["cache-control"]).toBe("no-store");
    const linked = ok.json() as {
      status: string;
      deviceToken: string;
      device: Record<string, unknown>;
      account: { name: string; username: string | null };
    };
    expect(linked.status).toBe("linked");
    expect(linked.deviceToken).toMatch(DEVICE_TOKEN_RE);
    expect(linked.device).toMatchObject({
      id: expect.stringMatching(DEVICE_ID_RE),
      name: "ПК по коду",
      platform: "windows",
      telegramUserId: "42",
      createdAt: NOW,
      lastSeenAt: NOW,
      lastSyncAt: null
    });
    expect(linked.account).toEqual({ name: "Telegram", username: null });

    const deviceRow = remote.db.prepare("SELECT * FROM devices").get() as Record<string, unknown>;
    expect(deviceRow.token_hash).toBe(sha256(linked.deviceToken));
    expect(JSON.stringify(deviceRow)).not.toContain(linked.deviceToken);
    expect(remote.db.prepare("SELECT COUNT(*) AS n FROM device_pair_codes").get()).toEqual({ n: 0 });

    // Код одноразовый: повторный обмен — 404, устройство остаётся одно.
    const again = await injectRemote(remote.app, "POST", "/api/device-pair", {
      body: { code: code.code, name: "Второй ПК", platform: "windows" }
    });
    expect(again.statusCode).toBe(404);
    expect(again.json()).toEqual({ error: expect.stringContaining("не найден") });
    expect(remote.db.prepare("SELECT COUNT(*) AS n FROM devices").get()).toEqual({ n: 1 });

    // Истёкший код — 410, запись удаляется.
    remote.setNow(NOW + 1_000);
    const expiring = createDevicePairCode(remote.db, "42", NOW + 1_000);
    expect(expiring.expiresAt).toBe(NOW + 1_000 + TELEGRAM_DEVICE_PAIR_TTL_MS);
    remote.setNow(expiring.expiresAt);
    const expired = await injectRemote(remote.app, "POST", "/api/device-pair", {
      body: { code: expiring.code, name: "Поздний ПК", platform: "windows" }
    });
    expect(expired.statusCode).toBe(410);
    expect(expired.json()).toEqual({ error: expect.stringContaining("истёк") });
    expect(remote.db.prepare("SELECT COUNT(*) AS n FROM device_pair_codes").get()).toEqual({ n: 0 });
    expect(remote.db.prepare("SELECT COUNT(*) AS n FROM devices").get()).toEqual({ n: 1 });
  });

  it("POST /api/device-pair ограничивает перебор кода: 429 с Retry-After, окно сбрасывается через 10 минут", async () => {
    const remote = makeRemote({ owner: "42" });
    for (let i = 0; i < 30; i++) {
      const res = await injectRemote(remote.app, "POST", "/api/device-pair", {
        body: { code: "ZZZZ-ZZZZ", name: "ПК", platform: "windows" }
      });
      expect(res.statusCode, `attempt ${i + 1}`).toBe(404);
    }
    const code = createDevicePairCode(remote.db, "42", NOW);
    const blocked = await injectRemote(remote.app, "POST", "/api/device-pair", {
      body: { code: code.code, name: "ПК", platform: "windows" }
    });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.headers["retry-after"]).toMatch(/^\d+$/);
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    expect(blocked.json()).toEqual({ error: expect.stringContaining("Слишком много попыток") });
    // Пока лимит не остыл, даже верный код не обменивается и устройство не создаётся.
    expect(remote.db.prepare("SELECT COUNT(*) AS n FROM devices").get()).toEqual({ n: 0 });
    expect(remote.db.prepare("SELECT COUNT(*) AS n FROM device_pair_codes").get()).toEqual({ n: 1 });

    remote.setNow(NOW + 10 * 60_000);
    const fresh = createDevicePairCode(remote.db, "42", NOW + 10 * 60_000);
    const ok = await injectRemote(remote.app, "POST", "/api/device-pair", {
      body: { code: fresh.code, name: "ПК", platform: "windows" }
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ status: "linked", deviceToken: expect.stringMatching(DEVICE_TOKEN_RE) });
  });
});

describe("Защита маршрутов синхронизации и устройств", () => {
  it("без device-заголовка и с неверным токеном возвращает 403/401, а device пускают только к своим маршрутам", async () => {
    const remote = makeRemote({ owner: "42" });
    const linked = await linkDeviceOverHttp(remote, { name: "ПК Алисы" });

    for (const [method, url, body] of [
      ["GET", "/api/sync", undefined],
      ["POST", "/api/sync", { snapshot: emptySyncSnapshot() }],
      ["GET", "/api/devices", undefined],
      ["DELETE", `/api/devices/${linked.tokenId}`, undefined]
    ] as [string, string, unknown][]) {
      const res = await injectRemote(remote.app, method, url, body === undefined ? {} : { body });
      expect(res.statusCode, `${method} ${url}`).toBe(403);
      expect(res.json()).toEqual({ error: expect.any(String) });
    }

    for (const header of ["short", "A".repeat(43), ["A".repeat(43), "B".repeat(43)]] as (string | string[])[]) {
      const res = await injectRemote(remote.app, "GET", "/api/sync", {
        headers: { [TELEGRAM_DEVICE_TOKEN_HEADER]: header }
      });
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ error: expect.stringContaining("Привязка устройства недействительна") });
    }

    // Валидный device-токен на чужом маршруте получает 403.
    const foreign = await injectRemote(remote.app, "GET", "/api/watchlists", {
      headers: { [TELEGRAM_DEVICE_TOKEN_HEADER]: linked.token }
    });
    expect(foreign.statusCode).toBe(403);
    expect(foreign.json()).toEqual({ error: "Привязанному устройству недоступен этот метод" });

    // Запрос с loopback не становится device-запросом: маршрут /api/sync требует device-заголовок.
    const localWithHeader = await injectLocal(remote.app, "GET", "/api/sync", {
      headers: { [TELEGRAM_DEVICE_TOKEN_HEADER]: linked.token }
    });
    expect(localWithHeader.statusCode).toBe(403);
    expect(localWithHeader.json()).toEqual({ error: "Доступно только привязанному устройству" });
  });

  it("GET /api/subscription и /api/subscription/payments доступны device-токену только своего профиля", async () => {
    const remote = makeRemote({ owner: "42" });
    const alice = await linkDeviceOverHttp(remote, { userId: 42, name: "ПК Алисы" });
    // Пользователь 44 без подписки — проверяем, что device видит именно свой профиль.
    const bob = await linkDeviceOverHttp(remote, { userId: 44, name: "ПК Боба" });

    // Без device-токена и сессии удалённый доступ к подписке по-прежнему закрыт.
    for (const url of ["/api/subscription", "/api/subscription/payments"]) {
      const anon = await injectRemote(remote.app, "GET", url);
      expect(anon.statusCode, url).toBe(401);
    }
    // По device-токену по-прежнему нельзя создавать платежи и читать чужие маршруты.
    for (const [method, url] of [
      ["POST", "/api/subscription/kaspi"],
      ["POST", "/api/subscription/usdt"],
      ["POST", "/api/subscription/usdt/check"],
      ["GET", "/api/watchlists"]
    ] as [string, string][]) {
      const foreign = await injectRemote(remote.app, method, url, {
        headers: { [TELEGRAM_DEVICE_TOKEN_HEADER]: alice.token },
        ...(method === "POST" ? { body: {} } : {})
      });
      expect(foreign.statusCode, `${method} ${url}`).toBe(403);
      expect(foreign.json()).toEqual({ error: "Привязанному устройству недоступен этот метод" });
    }

    const aliceSub = await injectRemote(remote.app, "GET", "/api/subscription", {
      headers: { [TELEGRAM_DEVICE_TOKEN_HEADER]: alice.token }
    });
    expect(aliceSub.statusCode).toBe(200);
    expect(aliceSub.json()).toMatchObject({ plan: "paid", active: true, banned: false });

    const bobSub = await injectRemote(remote.app, "GET", "/api/subscription", {
      headers: { [TELEGRAM_DEVICE_TOKEN_HEADER]: bob.token }
    });
    expect(bobSub.statusCode).toBe(200);
    expect(bobSub.json()).toMatchObject({ plan: "free", active: false, banned: false, expiresAt: null });

    const aliceInvoice = createStarsInvoice(remote.db, "42", { now: NOW + 10 });
    if (!aliceInvoice.ok) throw new Error("unreachable");
    const bobInvoice = createStarsInvoice(remote.db, "44", { now: NOW + 20 });
    if (!bobInvoice.ok) throw new Error("unreachable");

    const alicePayments = await injectRemote(remote.app, "GET", "/api/subscription/payments", {
      headers: { [TELEGRAM_DEVICE_TOKEN_HEADER]: alice.token }
    });
    expect(alicePayments.statusCode).toBe(200);
    expect((alicePayments.json() as { items: { id: number }[] }).items.map((p) => p.id)).toEqual([
      aliceInvoice.invoice.paymentId
    ]);
    const bobPayments = await injectRemote(remote.app, "GET", "/api/subscription/payments", {
      headers: { [TELEGRAM_DEVICE_TOKEN_HEADER]: bob.token }
    });
    expect(bobPayments.statusCode).toBe(200);
    expect((bobPayments.json() as { items: { id: number }[] }).items.map((p) => p.id)).toEqual([
      bobInvoice.invoice.paymentId
    ]);
  });

  it("GET/POST /api/sync синхронизируют только данные владельца device-токена", async () => {
    const remote = makeRemote({ owner: "42" });
    const alice = await linkDeviceOverHttp(remote, { userId: 42, name: "ПК Алисы" });
    const bob = await linkDeviceOverHttp(remote, {
      userId: 43,
      name: "ПК Боба",
      platform: "linux",
      username: "bob_kz",
      firstName: "Боб"
    });
    expect(bob.device.telegramUserId).toBe("43");

    const aliceData = createWatchlist(remote.db, "ноутбук", NOW, { name: "Ноут" }, "42");
    if (!aliceData.ok) throw new Error(aliceData.error);
    createWatchlist(remote.db, "iphone 13", NOW, { name: "Айфон" }, "43");

    const aliceGet = await injectRemote(remote.app, "GET", "/api/sync", {
      headers: { [TELEGRAM_DEVICE_TOKEN_HEADER]: alice.token }
    });
    expect(aliceGet.statusCode).toBe(200);
    const aliceBody = aliceGet.json() as { revision: number; snapshot: SyncSnapshot };
    expect(aliceBody.revision).toBe(0);
    expect(aliceBody.snapshot.watchlists.map((w) => w.query)).toEqual(["ноутбук"]);
    expect(JSON.stringify(aliceBody.snapshot)).not.toContain("iphone 13");

    const bobGet = await injectRemote(remote.app, "GET", "/api/sync", {
      headers: { [TELEGRAM_DEVICE_TOKEN_HEADER]: bob.token }
    });
    expect(bobGet.statusCode).toBe(200);
    const bobBody = bobGet.json() as { revision: number; snapshot: SyncSnapshot };
    expect(bobBody.snapshot.watchlists.map((w) => w.query)).toEqual(["iphone 13"]);

    // POST применяет снимок только к профилю владельца токена и поднимает его ревизию.
    const pushed = await injectRemote(remote.app, "POST", "/api/sync", {
      headers: { [TELEGRAM_DEVICE_TOKEN_HEADER]: bob.token },
      body: { snapshot: snapshotWithWatchlist("планшет", NOW + 50) }
    });
    expect(pushed.statusCode).toBe(200);
    const pushedBody = pushed.json() as { revision: number; snapshot: SyncSnapshot };
    expect(pushedBody.revision).toBe(1);
    expect(pushedBody.snapshot.watchlists.map((w) => w.query).sort()).toEqual(["iphone 13", "планшет"]);
    expect(getWatchlists(remote.db, "43").map((w) => w.query).sort()).toEqual(["iphone 13", "планшет"]);
    expect(getWatchlists(remote.db, "42").map((w) => w.query)).toEqual(["ноутбук"]);

    // У Алисы своя ревизия и свой снимок.
    const aliceAgain = await injectRemote(remote.app, "GET", "/api/sync", {
      headers: { [TELEGRAM_DEVICE_TOKEN_HEADER]: alice.token }
    });
    expect(aliceAgain.json()).toMatchObject({ revision: 0 });
    expect((aliceAgain.json() as { snapshot: SyncSnapshot }).snapshot.watchlists.map((w) => w.query)).toEqual(["ноутбук"]);

    // Настройки уведомлений тоже изолированы по пользователю.
    patchNotificationSettings(remote.db, { filter: "deals" }, "43", NOW + 60);
    expect(getNotificationSettings(remote.db, "43").filter).toBe("deals");
    expect(getNotificationSettings(remote.db, "42").filter).not.toBe("deals");
  });

  it("POST /api/sync валидирует тело и снимок, а слишком большой запрос получает 413", async () => {
    const remote = makeRemote({ owner: "42" });
    const linked = await linkDeviceOverHttp(remote);
    const headers = { [TELEGRAM_DEVICE_TOKEN_HEADER]: linked.token };

    for (const opts of [
      {},
      { body: [] },
      { body: {} },
      { body: { snapshot: emptySyncSnapshot(), extra: 1 } },
      { body: { snapshot: { bad: true } } },
      { body: { snapshot: { ...emptySyncSnapshot(), version: 2 } } }
    ] as RequestOptions[]) {
      const res = await injectRemote(remote.app, "POST", "/api/sync", { headers, ...opts });
      expect(res.statusCode, JSON.stringify(opts)).toBe(400);
      expect(res.json()).toEqual({ error: expect.any(String) });
    }
    expect(getMeta(remote.db, "sync_server_revision")).toBeNull();

    // Маленький снимок проходит и обновляет lastSyncAt устройства.
    const ok = await injectRemote(remote.app, "POST", "/api/sync", {
      headers,
      body: { snapshot: emptySyncSnapshot() }
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ revision: 1, snapshot: emptySyncSnapshot() });
    const devices = await injectRemote(remote.app, "GET", "/api/devices", { headers });
    expect(devices.statusCode).toBe(200);
    expect(devices.json().items[0]).toMatchObject({ id: linked.tokenId, lastSyncAt: NOW });

    // Свыше 2 МиБ: маршрут /api/sync отвечает своим текстом, остальные — общим.
    const oversized = JSON.stringify({ snapshot: "x".repeat(SYNC_MAX_BYTES) });
    const tooLarge = await injectRemote(remote.app, "POST", "/api/sync", {
      headers: { ...headers, "content-type": "application/json" },
      raw: oversized
    });
    expect(tooLarge.statusCode).toBe(413);
    expect(tooLarge.json()).toEqual({ error: "Снимок синхронизации больше 2 МиБ" });

    const tooLargeOther = await injectRemote(remote.app, "POST", "/api/device-links", {
      headers: { "content-type": "application/json" },
      raw: JSON.stringify({ name: "x".repeat(70 * 1024) })
    });
    expect(tooLargeOther.statusCode).toBe(413);
    expect(tooLargeOther.json()).toEqual({ error: "Тело запроса слишком большое" });

    const broken = await injectRemote(remote.app, "POST", "/api/device-links", {
      headers: { "content-type": "application/json" },
      raw: "{\"name\":"
    });
    expect(broken.statusCode).toBe(400);
    expect(broken.json()).toEqual({ error: "Некорректный JSON в теле запроса" });

    const wrongType = await injectRemote(remote.app, "POST", "/api/device-links", {
      headers: { "content-type": "application/xml" },
      raw: "<name>PC</name>"
    });
    expect(wrongType.statusCode).toBe(415);
    expect(wrongType.json()).toEqual({ error: "Неподдерживаемый тип содержимого запроса" });
  });

  it("GET /api/devices показывает только свои устройства, DELETE /api/devices/:id отзывает своё и запрещает чужое", async () => {
    const remote = makeRemote({ owner: "42" });
    const alice = await linkDeviceOverHttp(remote, { userId: 42, name: "ПК Алисы" });
    const bob = await linkDeviceOverHttp(remote, { userId: 43, name: "ПК Боба", platform: "linux" });
    const aliceHeaders = { [TELEGRAM_DEVICE_TOKEN_HEADER]: alice.token };
    const bobHeaders = { [TELEGRAM_DEVICE_TOKEN_HEADER]: bob.token };

    const listAlice = await injectRemote(remote.app, "GET", "/api/devices", { headers: aliceHeaders });
    expect(listAlice.statusCode).toBe(200);
    const aliceItems = listAlice.json().items as Record<string, unknown>[];
    expect(aliceItems).toHaveLength(1);
    expect(aliceItems[0]).toMatchObject({ id: alice.tokenId, name: "ПК Алисы", platform: "windows" });
    expect(aliceItems[0]).not.toHaveProperty("tokenHash");

    const listBob = await injectRemote(remote.app, "GET", "/api/devices", { headers: bobHeaders });
    expect(listBob.json().items).toHaveLength(1);
    expect(listBob.json().items[0]).toMatchObject({ id: bob.tokenId, name: "ПК Боба", platform: "linux" });

    const foreignDelete = await injectRemote(remote.app, "DELETE", `/api/devices/${bob.tokenId}`, {
      headers: aliceHeaders
    });
    expect(foreignDelete.statusCode).toBe(404);
    expect(foreignDelete.json()).toEqual({ error: "Устройство не найдено" });

    const invalidDelete = await injectRemote(remote.app, "DELETE", "/api/devices/not-a-device", {
      headers: aliceHeaders
    });
    expect(invalidDelete.statusCode).toBe(404);

    const ownDelete = await injectRemote(remote.app, "DELETE", `/api/devices/${alice.tokenId}`, {
      headers: aliceHeaders
    });
    expect(ownDelete.statusCode).toBe(200);
    expect(ownDelete.json()).toEqual({ ok: true });

    // Отозванный токен больше не работает, а устройство Боба продолжает работать.
    const revoked = await injectRemote(remote.app, "GET", "/api/sync", { headers: aliceHeaders });
    expect(revoked.statusCode).toBe(401);
    const bobStillLinked = await injectRemote(remote.app, "GET", "/api/sync", { headers: bobHeaders });
    expect(bobStillLinked.statusCode).toBe(200);
    expect(revokeDevice(remote.db, alice.tokenId, "42")).toBe(false);
  });
});

describe("Локальные маршруты пульта", () => {
  const localRoutes: [string, string][] = [
    ["GET", "/api/sync/status"],
    ["POST", "/api/sync/server"],
    ["POST", "/api/sync/pair"],
    ["POST", "/api/sync/link/start"],
    ["POST", "/api/sync/link/poll"],
    ["DELETE", "/api/sync/link"],
    ["POST", "/api/sync/run"]
  ];

  it("удалённые запросы к локальным маршрутам синхронизации запрещены даже с device-заголовком", async () => {
    const remote = makeRemote({ owner: "42" });
    const linked = await linkDeviceOverHttp(remote);
    for (const [method, url] of localRoutes) {
      const res = await injectRemote(remote.app, method, url, {
        headers: { [TELEGRAM_DEVICE_TOKEN_HEADER]: linked.token },
        ...(method === "POST" ? { body: {} } : {})
      });
      expect(res.statusCode, `${method} ${url}`).toBe(403);
      expect(res.json()).toEqual({ error: "Только с локального компьютера" });
    }
  });

  it("статус, адрес сервера и валидация тел локальных маршрутов", async () => {
    const local = makeLocal();
    const status = await injectLocal(local.app, "GET", "/api/sync/status");
    expect(status.statusCode).toBe(200);
    expect(status.json()).toMatchObject({
      serverUrl: null,
      linked: false,
      deviceId: null,
      pending: null,
      revision: 0,
      lastSyncAt: null
    });

    const invalidBodies: [string, string, RequestOptions][] = [
      ["POST", "/api/sync/server", { body: { url: "ftp://sync.example.kz" } }],
      ["POST", "/api/sync/server", { body: { url: "https://sync.example.kz", extra: 1 } }],
      ["POST", "/api/sync/server", { body: [] }],
      ["POST", "/api/sync/link/start", { body: { deviceName: 42 } }],
      ["POST", "/api/sync/link/start", { body: { platform: 42 } }],
      ["POST", "/api/sync/link/start", { body: { extra: true } }],
      ["POST", "/api/sync/link/start", { body: [] }],
      ["POST", "/api/sync/link/start", { raw: "[]", headers: { "content-type": "application/json" } }],
      ["POST", "/api/sync/link/poll", { body: { extra: true } }],
      ["POST", "/api/sync/pair", { body: [] }],
      ["POST", "/api/sync/pair", { body: {} }],
      ["POST", "/api/sync/pair", { body: { code: 42 } }],
      ["POST", "/api/sync/pair", { body: { code: "ABCD-EFGH", url: 42 } }],
      ["POST", "/api/sync/pair", { body: { code: "ABCD-EFGH", deviceName: 42 } }],
      ["POST", "/api/sync/pair", { body: { code: "ABCD-EFGH", platform: 42 } }],
      ["POST", "/api/sync/pair", { body: { code: "ABCD-EFGH", extra: true } }],
      ["POST", "/api/sync/run", { body: { extra: true } }]
    ];
    for (const [method, url, opts] of invalidBodies) {
      const res = await injectLocal(local.app, method, url, opts);
      expect(res.statusCode, `${method} ${url} ${JSON.stringify(opts)}`).toBe(400);
      expect(res.json()).toEqual({ error: expect.any(String) });
    }

    const saved = await injectLocal(local.app, "POST", "/api/sync/server", {
      body: { url: "https://sync.example.kz" }
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().local).toMatchObject({ serverUrl: "https://sync.example.kz", linked: false });

    // Без адреса запуск привязки объясняет, чего не хватает (409).
    const noUrl = makeLocal();
    const startNoUrl = await injectLocal(noUrl.app, "POST", "/api/sync/link/start", { body: { deviceName: "ПК" } });
    expect(startNoUrl.statusCode).toBe(409);
    expect(startNoUrl.json()).toEqual({ error: expect.stringContaining("адрес сервера") });

    // Сеть недоступна: ошибка 502, заявка не сохраняется.
    const offline = await injectLocal(local.app, "POST", "/api/sync/link/start", {
      body: { deviceName: "ПК", platform: "windows" }
    });
    expect(offline.statusCode).toBe(502);
    expect(offline.json()).toEqual({ error: "Не удалось связаться с сервером синхронизации" });
    expect((await injectLocal(local.app, "GET", "/api/sync/status")).json().pending).toBeNull();

    // Синк без привязки — 409.
    const runUnlinked = await injectLocal(local.app, "POST", "/api/sync/run");
    expect(runUnlinked.statusCode).toBe(409);
    expect(runUnlinked.json()).toEqual({ error: expect.stringContaining("привяжите устройство") });
  });

  async function linkLocalOverHttp(local: ReturnType<typeof makeLocal>, remote: ReturnType<typeof makeRemote>) {
    local.setNow(NOW);
    remote.setNow(NOW);
    const saved = await injectLocal(local.app, "POST", "/api/sync/server", { body: { url: REMOTE_URL } });
    expect(saved.statusCode).toBe(200);
    const started = await injectLocal(local.app, "POST", "/api/sync/link/start", {
      body: { deviceName: "Рабочий ПК", platform: "windows" }
    });
    expect(started.statusCode).toBe(200);
    const start = started.json() as { url: string; expiresAt: number };
    expect(start.url).toMatch(/^https:\/\/t\.me\/sweep24_kz_bot\?start=dl_/);
    expect(start.expiresAt).toBe(NOW + TELEGRAM_DEVICE_LINK_TTL_MS);

    const code = new URL(start.url).searchParams.get("start")!.replace(/^dl_/, "");
    const inspected = inspectDeviceLinkCode(remote.db, code, NOW);
    if (inspected.status !== "pending") throw new Error(`Ожидалась заявка: ${inspected.status}`);
    expect(inspected).toMatchObject({ deviceName: "Рабочий ПК", platform: "windows" });
    const confirmed = confirmDeviceLink(remote.db, inspected.requestId, 42, { username: "alice_kz", firstName: "Алиса" }, NOW);
    expect(confirmed.ok).toBe(true);

    const polled = await injectLocal(local.app, "POST", "/api/sync/link/poll", { body: {} });
    expect(polled.statusCode).toBe(200);
    expect(polled.json()).toMatchObject({ status: "linked", local: { linked: true, deviceName: "Рабочий ПК" } });
    return { start, polled: polled.json() };
  }

  it("полный цикл через HTTP: привязка, ручной синк, обновление статуса и отвязка", async () => {
    const remote = makeRemote({ owner: "42" });
    const remoteFetch = injectFetch(remote.app);
    const local = makeLocal(remoteFetch);

    const { start } = await linkLocalOverHttp(local, remote);
    const pendingBefore = await injectLocal(local.app, "GET", "/api/sync/status");
    expect(pendingBefore.json()).toMatchObject({ linked: true, serverUrl: REMOTE_URL, pending: null, revision: 0 });
    expect(start.url).toContain(USERNAME);

    const device = remote.db.prepare("SELECT id, name, platform, last_sync_at AS lastSyncAt FROM devices").get() as
      { id: string; name: string; platform: string; lastSyncAt: number | null };
    expect(device).toMatchObject({ name: "Рабочий ПК", platform: "windows", lastSyncAt: null });

    // Локальные данные пользователя пульта.
    const created = createWatchlist(local.db, "планшет", NOW + 10, { name: "Планшет" });
    if (!created.ok) throw new Error(created.error);
    expect(patchNotificationSettings(local.db, { filter: "deals" }, undefined, NOW + 20).ok).toBe(true);

    const t1 = NOW + 1000;
    local.setNow(t1);
    remote.setNow(t1);
    const run = await injectLocal(local.app, "POST", "/api/sync/run");
    expect(run.statusCode).toBe(200);
    expect(run.json()).toMatchObject({
      status: "ok",
      report: { revision: 1, watchlistCount: 1, listingStateCount: 0, syncedAt: t1 }
    });

    expect(getWatchlists(remote.db, "42").map((w) => w.query)).toEqual(["планшет"]);
    expect(getNotificationSettings(remote.db, "42").filter).toBe("deals");
    expect(remote.db.prepare("SELECT last_sync_at AS lastSyncAt FROM devices").get()).toEqual({ lastSyncAt: t1 });

    const status = await injectLocal(local.app, "GET", "/api/sync/status");
    expect(status.json()).toMatchObject({
      serverUrl: REMOTE_URL,
      linked: true,
      deviceId: device.id,
      accountName: "Алиса",
      accountUsername: "alice_kz",
      lastSyncAt: t1,
      lastAttemptAt: t1,
      revision: 1,
      lastError: null,
      pending: null
    });
    // Токен не попадает в открытом виде в meta локального пульта.
    const token = getSyncDeviceToken(local.db, cipher);
    expect(token).toMatch(DEVICE_TOKEN_RE);
    const metaDump = (local.db.prepare("SELECT value FROM meta").all() as { value: string }[])
      .map((r) => r.value)
      .join("\n");
    expect(metaDump).not.toContain(token);
    expect(getMeta(local.db, "sync.device_id")).toBe(device.id);

    const unlink = await injectLocal(local.app, "DELETE", "/api/sync/link");
    expect(unlink.statusCode).toBe(200);
    expect(unlink.json().local).toMatchObject({ serverUrl: REMOTE_URL, linked: false, deviceId: null, pending: null });
    expect(getMeta(local.db, "sync.device_token_cipher")).toBeNull();

    const runAfterUnlink = await injectLocal(local.app, "POST", "/api/sync/run");
    expect(runAfterUnlink.statusCode).toBe(409);
    expect(runAfterUnlink.json()).toEqual({ error: expect.stringContaining("привяжите устройство") });
  });

  it("отзыв устройства на сервере: ручной синк через HTTP возвращает 401 и очищает привязку", async () => {
    const remote = makeRemote({ owner: "42" });
    const remoteFetch = injectFetch(remote.app);
    const local = makeLocal(remoteFetch);
    await linkLocalOverHttp(local, remote);

    const device = remote.db.prepare("SELECT id FROM devices").get() as { id: string };
    expect(revokeDevice(remote.db, device.id, "42")).toBe(true);

    local.setNow(NOW + 2000);
    remote.setNow(NOW + 2000);
    const res = await injectLocal(local.app, "POST", "/api/sync/run", { body: {} });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: "Привязка устройства отозвана. Привяжите пульт заново." });

    const status = await injectLocal(local.app, "GET", "/api/sync/status");
    expect(status.json()).toMatchObject({
      serverUrl: REMOTE_URL,
      linked: false,
      deviceId: null,
      pending: null,
      lastError: "Привязка устройства отозвана. Привяжите пульт заново.",
      lastAttemptAt: NOW + 2000
    });
    expect(getMeta(local.db, "sync.device_token_cipher")).toBeNull();
  });

  it("истёкшая заявка, созданная через HTTP, при опросе получает expired и очищается", async () => {
    const remote = makeRemote({ owner: "42" });
    const remoteFetch = injectFetch(remote.app);
    const local = makeLocal(remoteFetch);
    local.setNow(NOW);
    remote.setNow(NOW);
    await injectLocal(local.app, "POST", "/api/sync/server", { body: { url: REMOTE_URL } });

    const started = await injectLocal(local.app, "POST", "/api/sync/link/start", { body: { deviceName: "ПК" } });
    expect(started.statusCode).toBe(200);
    const start = started.json() as { expiresAt: number };

    const pendingStatus = await injectLocal(local.app, "GET", "/api/sync/status");
    expect(pendingStatus.json().pending).toEqual({ url: REMOTE_URL, expiresAt: start.expiresAt });
    expect(pendingStatus.json().deviceName).toBe("ПК");

    // До истечения сервер отвечает pending.
    const pendingPoll = await injectLocal(local.app, "POST", "/api/sync/link/poll");
    expect(pendingPoll.json()).toMatchObject({ status: "pending", local: { linked: false } });

    remote.setNow(start.expiresAt);
    local.setNow(NOW + 10);
    const expired = await injectLocal(local.app, "POST", "/api/sync/link/poll");
    expect(expired.statusCode).toBe(200);
    expect(expired.json()).toMatchObject({ status: "expired", local: { linked: false, pending: null } });
    expect(remote.db.prepare("SELECT COUNT(*) AS n FROM device_link_requests").get()).toEqual({ n: 0 });
  });

  it("POST /api/sync/pair обменивает код из бота на привязку, сохраняет адрес и разрешает синк", async () => {
    const remote = makeRemote({ owner: "42" });
    const remoteFetch = injectFetch(remote.app);
    const local = makeLocal(remoteFetch);
    local.setNow(NOW);
    remote.setNow(NOW);
    ensureUserProfile(remote.db, "42", { username: "alice_kz", firstName: "Алиса" }, NOW);
    const pair = createDevicePairCode(remote.db, "42", NOW);

    const res = await injectLocal(local.app, "POST", "/api/sync/pair", {
      body: { code: pair.code, url: REMOTE_URL, deviceName: "  ПК по коду  ", platform: "windows" }
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { status: string; local: Record<string, unknown> };
    expect(body.status).toBe("linked");
    expect(body.local).toMatchObject({
      serverUrl: REMOTE_URL,
      linked: true,
      deviceId: expect.stringMatching(DEVICE_ID_RE),
      deviceName: "ПК по коду",
      platform: "windows",
      accountName: "Алиса",
      accountUsername: "alice_kz",
      linkedAt: NOW,
      lastSyncAt: null,
      lastAttemptAt: null,
      lastError: null,
      revision: 0,
      pending: null
    });

    const token = getSyncDeviceToken(local.db, cipher);
    expect(token).toMatch(DEVICE_TOKEN_RE);
    const metaDump = (local.db.prepare("SELECT value FROM meta").all() as { value: string }[])
      .map((r) => r.value)
      .join("\n");
    expect(metaDump).not.toContain(token);
    expect(getMeta(local.db, "sync.device_id")).toBe(body.local.deviceId);

    const remoteDevice = remote.db.prepare(
      "SELECT telegram_user_id, name, platform, token_hash, last_sync_at AS lastSyncAt FROM devices"
    ).get() as { telegram_user_id: string; name: string; platform: string; token_hash: string; lastSyncAt: number | null };
    expect(remoteDevice).toMatchObject({
      telegram_user_id: "42",
      name: "ПК по коду",
      platform: "windows",
      lastSyncAt: null
    });
    expect(remoteDevice.token_hash).toBe(sha256(token!));
    expect(remote.db.prepare("SELECT COUNT(*) AS n FROM device_pair_codes").get()).toEqual({ n: 0 });

    // Привязка рабочая: ручной синк сразу проходит, а статус возвращает данные устройства.
    const run = await injectLocal(local.app, "POST", "/api/sync/run");
    expect(run.statusCode).toBe(200);
    expect(run.json()).toMatchObject({
      status: "ok",
      report: { revision: 1, watchlistCount: 0, listingStateCount: 0, syncedAt: NOW }
    });
    const status = await injectLocal(local.app, "GET", "/api/sync/status");
    expect(status.json()).toMatchObject({
      serverUrl: REMOTE_URL,
      linked: true,
      deviceName: "ПК по коду",
      accountName: "Алиса",
      lastSyncAt: NOW,
      lastError: null
    });
    expect(remote.db.prepare("SELECT last_sync_at AS lastSyncAt FROM devices").get()).toEqual({ lastSyncAt: NOW });
  });

  it("POST /api/sync/pair принимает ссылку #pair=CODE без поля url и берёт адрес сервера из неё", async () => {
    const remote = makeRemote({ owner: "42" });
    const remoteFetch = injectFetch(remote.app);
    const local = makeLocal(remoteFetch);
    local.setNow(NOW);
    remote.setNow(NOW);
    const pair = createDevicePairCode(remote.db, "42", NOW);
    const link = `${REMOTE_URL}/#pair=${pair.code}`;

    const res = await injectLocal(local.app, "POST", "/api/sync/pair", { body: { code: link } });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { status: string; local: Record<string, unknown> };
    expect(body.status).toBe("linked");
    expect(body.local).toMatchObject({
      serverUrl: REMOTE_URL,
      linked: true,
      deviceName: "Устройство SWEEP",
      platform: "other",
      accountName: "Telegram",
      accountUsername: null,
      pending: null
    });
    expect(remote.db.prepare("SELECT name, platform, telegram_user_id AS userId FROM devices").get()).toEqual({
      name: "Устройство SWEEP",
      platform: "other",
      userId: "42"
    });
    expect(remote.db.prepare("SELECT COUNT(*) AS n FROM device_pair_codes").get()).toEqual({ n: 0 });
  });

  it("POST /api/sync/pair: без адреса 400, повтор кода 404, истёкший код 410, уже привязано 409, сеть 502", async () => {
    const remote = makeRemote({ owner: "42" });
    const remoteFetch = injectFetch(remote.app);
    remote.setNow(NOW);

    // Без сохранённого адреса и без url код не может найти сервер — 400, код на сервере цел.
    const local = makeLocal(remoteFetch);
    local.setNow(NOW);
    const pair = createDevicePairCode(remote.db, "42", NOW);
    const noUrl = await injectLocal(local.app, "POST", "/api/sync/pair", { body: { code: pair.code } });
    expect(noUrl.statusCode).toBe(400);
    expect(noUrl.json()).toEqual({ error: expect.stringContaining("адрес сервера") });
    expect(remote.db.prepare("SELECT COUNT(*) AS n FROM device_pair_codes").get()).toEqual({ n: 1 });

    // Сеть недоступна — 502, код не тратится.
    const offline = makeLocal();
    const offlineRes = await injectLocal(offline.app, "POST", "/api/sync/pair", {
      body: { code: pair.code, url: REMOTE_URL, deviceName: "ПК" }
    });
    expect(offlineRes.statusCode).toBe(502);
    expect(offlineRes.json()).toEqual({ error: "Не удалось связаться с сервером синхронизации" });
    expect(remote.db.prepare("SELECT COUNT(*) AS n FROM device_pair_codes").get()).toEqual({ n: 1 });

    // С тем же кодом и адресом привязка проходит.
    const ok = await injectLocal(local.app, "POST", "/api/sync/pair", {
      body: { code: pair.code, url: REMOTE_URL, deviceName: "ПК", platform: "windows" }
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ status: "linked", local: { linked: true, deviceName: "ПК" } });

    // Уже привязанное устройство не перепривязывается другим кодом — 409, новый код не тратится.
    const next = createDevicePairCode(remote.db, "42", NOW);
    const linked = await injectLocal(local.app, "POST", "/api/sync/pair", {
      body: { code: next.code, url: REMOTE_URL, deviceName: "Второй ПК" }
    });
    expect(linked.statusCode).toBe(409);
    expect(linked.json()).toEqual({ error: "Устройство уже привязано. Сначала отвяжите его." });
    expect(remote.db.prepare("SELECT COUNT(*) AS n FROM device_pair_codes WHERE telegram_user_id = '42'").get())
      .toEqual({ n: 1 });

    // Повтор использованного кода на другом ПК — 404 от сервера.
    const other = makeLocal(remoteFetch);
    other.setNow(NOW);
    const reused = await injectLocal(other.app, "POST", "/api/sync/pair", {
      body: { code: pair.code, url: REMOTE_URL, deviceName: "Другой ПК" }
    });
    expect(reused.statusCode).toBe(404);
    expect(reused.json()).toEqual({ error: expect.stringContaining("не найден") });
    const otherStatus = await injectLocal(other.app, "GET", "/api/sync/status");
    expect(otherStatus.json()).toMatchObject({ serverUrl: REMOTE_URL, linked: false, deviceId: null });

    // Истёкший код — 410 от сервера.
    remote.setNow(NOW + TELEGRAM_DEVICE_PAIR_TTL_MS + 1);
    const late = makeLocal(remoteFetch);
    late.setNow(NOW + TELEGRAM_DEVICE_PAIR_TTL_MS + 1);
    const expired = await injectLocal(late.app, "POST", "/api/sync/pair", {
      body: { code: next.code, url: REMOTE_URL, deviceName: "Поздний ПК" }
    });
    expect(expired.statusCode).toBe(410);
    expect(expired.json()).toEqual({ error: expect.stringContaining("истёк") });
    const lateStatus = await injectLocal(late.app, "GET", "/api/sync/status");
    expect(lateStatus.json()).toMatchObject({ linked: false, deviceId: null });
  });
});
