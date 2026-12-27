import { createHash } from "node:crypto";
import type { FastifyInstance, HTTPMethods } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DAY_MS, normalizeTariffSettings } from "../../shared/subscription";
import { DEVICE_TOKEN_RE, TELEGRAM_DEVICE_LINK_TTL_MS } from "../../shared/devices";
import { TELEGRAM_META as K } from "../../shared/telegram";
import { buildApp } from "../app";
import { getMeta, openDb, setMeta, type Db } from "../db";
import { confirmDeviceLink, createDevicePairCode, denyDeviceLink, inspectDeviceLinkCode, revokeDevice } from "./deviceAuth";
import { getNotificationSettings, getNotificationSettingsUpdatedAt, patchNotificationSettings } from "./notifications";
import { createStarsInvoice } from "./payments";
import { DEFAULT_PROFILE_ID, ensureUserProfile } from "./profiles";
import { createWatchlist, deleteWatchlist } from "./queries";
import {
  getSubscriptionMirror,
  getSubscriptionPaymentsMirror,
  saveSubscriptionMirror,
  saveSubscriptionPaymentsMirror,
  SUBSCRIPTION_MIRROR_META_KEY,
  SUBSCRIPTION_PAYMENTS_MIRROR_META_KEY
} from "./subscriptionMirror";
import { getSyncRevision, exportSyncSnapshot } from "./sync";
import {
  SyncClientError,
  createSyncScheduler,
  getSyncDeviceToken,
  getSyncLocalStatus,
  normalizeSyncServerUrl,
  pairSyncDevice,
  pollSyncLink,
  runSyncNow,
  saveSyncServerSettings,
  startSyncLink,
  unlinkSyncDevice
} from "./syncClient";
import type { SecretCipher } from "./telegramConnection";
import {
  activateSubscription,
  banUser,
  getSubscriptionState,
  isPaidActive,
  writeTariffSettings
} from "./subscriptions";

const NOW = 1_800_000_000_000;
const REMOTE_URL = "http://127.0.0.1:4100";
const TELEGRAM_TOKEN = "123456:ABCDEFGHIJ";
const USERNAME = "sweep24_kz_bot";

// Обратимый шифр без открытого текста: проверяем, что секреты не лежат в meta как есть.
const cipher: SecretCipher = {
  encrypt: (plain) => `enc:${Buffer.from(plain, "utf8").toString("base64")}`,
  decrypt: (value) =>
    value.startsWith("enc:") ? Buffer.from(value.slice(4), "base64").toString("utf8") : ""
};

function allMetaValues(db: Db): string[] {
  return (db.prepare("SELECT value FROM meta").all() as { value: string }[]).map((row) => row.value);
}

function insertListing(db: Db, id: string, externalId = id) {
  db.prepare(
    `INSERT INTO listings(id, source, external_id, url, title, description, price, city, condition,
       seller_name, posted_at, caught_at, latency_ms, valuation_json, created_at, favorite)
     VALUES (?, 'olx', ?, ?, ?, '', ?, 'Алматы', 'good', 'Продавец', ?, ?, 0, '{}', ?, 0)`
  ).run(id, externalId, `https://www.olx.kz/d/${externalId}`, `Товар ${id}`, 150_000, NOW - 5000, NOW - 1000, NOW);
}

function injectFetch(app: FastifyInstance): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const parsed = new URL(url);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    // Сервер синхронизации в тестах находится «удалённо»: иначе apiAuth пропустит
    // запрос как локальный и не проверит device-токен.
    const res = await app.inject({
      method: (init?.method ?? "GET") as HTTPMethods,
      url: `${parsed.pathname}${parsed.search}`,
      headers: { ...headers, host: "sync.example.test" },
      remoteAddress: "192.0.2.10",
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

function makeRemote(opts: { configured?: boolean; owner?: string; paid?: boolean } = {}) {
  const db = openDb(":memory:");
  // Платный тариф владельца и Telegram-пользователя 42: синхронизация доступна только paid.
  if (opts.paid !== false) {
    activateSubscription(db, undefined, 30, { now: NOW - 1000 });
    activateSubscription(db, "42", 30, { now: NOW - 1000 });
  }
  if (opts.configured !== false) {
    setMeta(db, K.provider, "personal");
    setMeta(db, K.username, USERNAME);
    setMeta(db, K.token, cipher.encrypt(TELEGRAM_TOKEN));
  }
  if (opts.owner) setMeta(db, K.owner, opts.owner);
  let clock = NOW;
  const app = buildApp({ db, mode: "olx", secretCipher: cipher, now: () => clock });
  return {
    db,
    app,
    fetch: injectFetch(app),
    now: () => clock,
    setNow: (value: number) => {
      clock = value;
    }
  };
}

function startCode(url: string): string {
  return (new URL(url).searchParams.get("start") ?? "").replace(/^dl_/, "");
}

async function confirmRemoteLink(remote: ReturnType<typeof makeRemote>, url: string, userId = 42, at = NOW) {
  const code = startCode(url);
  const inspected = inspectDeviceLinkCode(remote.db, code, at);
  if (inspected.status !== "pending") throw new Error(`Код не ожидает подтверждения: ${inspected.status}`);
  const confirmed = confirmDeviceLink(
    remote.db,
    inspected.requestId,
    userId,
    { username: "alice_kz", firstName: "Алиса" },
    at
  );
  if (!confirmed.ok) throw new Error(`Подтверждение не удалось: ${confirmed.reason}`);
  return inspected;
}

const cleanup: (() => Promise<void> | void)[] = [];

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
      // закрытие тестового стенда не должно маскировать ошибку теста
    }
  }
});

function useRemote(opts: { configured?: boolean; owner?: string; paid?: boolean } = {}) {
  const remote = makeRemote(opts);
  cleanup.push(async () => {
    await remote.app.close();
    remote.db.close();
  });
  return remote;
}

function makeLocal(opts: { paid?: boolean } = {}): Db {
  const db = openDb(":memory:");
  if (opts.paid !== false) activateSubscription(db, undefined, 30, { now: NOW - 1000 });
  cleanup.push(() => db.close());
  return db;
}

const remoteOptions = (remote: ReturnType<typeof makeRemote>, now = NOW + 1000) => ({
  cipher,
  fetchImpl: remote.fetch,
  now: () => now
});

async function linkLocal(
  db: Db,
  remote: ReturnType<typeof makeRemote>,
  opts: { deviceName?: string; platform?: string } = {}
) {
  saveSyncServerSettings(db, REMOTE_URL, { cipher, now: () => NOW });
  const started = await startSyncLink(db, {
    cipher,
    fetchImpl: remote.fetch,
    now: () => NOW,
    deviceName: opts.deviceName ?? "Мой ПК",
    platform: opts.platform ?? "windows"
  });
  const inspected = await confirmRemoteLink(remote, started.url, 42, NOW);
  const polled = await pollSyncLink(db, { cipher, fetchImpl: remote.fetch, now: () => NOW + 500 });
  expect(polled.status).toBe("linked");
  return { started, inspected, polled };
}

describe("normalizeSyncServerUrl", () => {
  it("принимает origin https и http только для этого компьютера", () => {
    expect(normalizeSyncServerUrl("https://sync.example.kz")).toBe("https://sync.example.kz");
    expect(normalizeSyncServerUrl(" https://sync.example.kz/ ")).toBe("https://sync.example.kz");
    expect(normalizeSyncServerUrl("https://sync.example.kz:8443")).toBe("https://sync.example.kz:8443");
    expect(normalizeSyncServerUrl("http://localhost:3000")).toBe("http://localhost:3000");
    expect(normalizeSyncServerUrl("http://127.0.0.1:3000")).toBe("http://127.0.0.1:3000");
    expect(normalizeSyncServerUrl("http://[::1]:3000")).toBe("http://[::1]:3000");
  });

  it("отклоняет путь, параметры, логин, не-local http и мусор", () => {
    const invalid = [
      "",
      "   ",
      42,
      "sync.example.kz",
      "ftp://sync.example.kz",
      "http://sync.example.kz",
      "https://user:pass@sync.example.kz",
      "https://sync.example.kz/api",
      "https://sync.example.kz/?x=1",
      "https://sync.example.kz/#hash",
      "https://sync.example.kz/ path",
      "https://sync.example.kz/\npath"
      ,
      `https://${"a".repeat(510)}.kz`
    ];
    for (const value of invalid) {
      expect(() => normalizeSyncServerUrl(value)).toThrowError(SyncClientError);
      try {
        normalizeSyncServerUrl(value);
      } catch (err) {
        expect((err as SyncClientError).status).toBe(400);
      }
    }
  });
});

describe("Локальные настройки сервера синхронизации", () => {
  it("сохраняет адрес, не сбрасывает его при отвязке и не даёт менять адрес при активной привязке", async () => {
    const local = makeLocal();
    const initial = getSyncLocalStatus(local, cipher);
    expect(initial).toMatchObject({
      serverUrl: null,
      linked: false,
      deviceId: null,
      pending: null,
      revision: 0,
      lastSyncAt: null
    });

    const saved = saveSyncServerSettings(local, " https://sync.example.kz/ ", { cipher, now: () => NOW });
    expect(saved.local.serverUrl).toBe("https://sync.example.kz");
    // Повторное сохранение того же адреса не ошибка.
    expect(saveSyncServerSettings(local, "https://sync.example.kz", { cipher }).local.serverUrl).toBe(
      "https://sync.example.kz"
    );

    const localDb = makeLocal();
    const remote = useRemote({ owner: "42" });
    await linkLocal(localDb, remote);

    expect(() => saveSyncServerSettings(localDb, "https://other.example.kz", { cipher })).toThrowError(
      /Сначала отвяжите устройство/
    );
    try {
      saveSyncServerSettings(localDb, "https://other.example.kz", { cipher });
    } catch (err) {
      expect((err as SyncClientError).status).toBe(409);
    }
    // Адрес можно сохранить тот же.
    expect(saveSyncServerSettings(localDb, REMOTE_URL, { cipher }).local.serverUrl).toBe(REMOTE_URL);

    const unlinked = unlinkSyncDevice(localDb, { cipher, now: () => NOW + 900 });
    expect(unlinked.local).toMatchObject({ serverUrl: REMOTE_URL, linked: false, deviceId: null, lastSyncAt: null });
    expect(getSyncDeviceToken(localDb, cipher)).toBeNull();
    expect(saveSyncServerSettings(localDb, "https://other.example.kz", { cipher }).local.serverUrl).toBe(
      "https://other.example.kz"
    );
  });

  it("без защищённого хранилища не начинает привязку и не запускает синк", async () => {
    const local = makeLocal();
    saveSyncServerSettings(local, REMOTE_URL);
    await expect(startSyncLink(local, { deviceName: "ПК" })).rejects.toMatchObject({
      name: "SyncClientError",
      status: 409
    });
    await expect(pollSyncLink(local)).resolves.toMatchObject({
      status: "expired",
      local: { linked: false }
    });
    await expect(runSyncNow(local)).rejects.toMatchObject({ name: "SyncClientError", status: 409 });

    const status = getSyncLocalStatus(local);
    expect(status).toMatchObject({ serverUrl: REMOTE_URL, linked: false, pending: null });
  });
});

describe("Привязка пульта к серверу синхронизации", () => {
  it("создаёт заявку, хранит poll-секрет только в шифрованном meta, ждёт подтверждения и сохраняет device-токен", async () => {
    const local = makeLocal();
    const remote = useRemote({ owner: "42" });
    saveSyncServerSettings(local, REMOTE_URL, { cipher, now: () => NOW });

    const started = await startSyncLink(local, {
      cipher,
      fetchImpl: remote.fetch,
      now: () => NOW,
      deviceName: "  Рабочий   ПК ",
      platform: "win32"
    });
    expect(started.url).toMatch(/^https:\/\/t\.me\/sweep24_kz_bot\?start=dl_[A-Za-z0-9_-]{32}$/);
    expect(started.expiresAt).toBe(NOW + TELEGRAM_DEVICE_LINK_TTL_MS);

    const code = startCode(started.url);
    const pendingRow = remote.db.prepare("SELECT id, poll_hash, device_name, platform, status FROM device_link_requests")
      .get() as { id: string; poll_hash: string; device_name: string; platform: string; status: string };
    expect(pendingRow).toMatchObject({ device_name: "Рабочий ПК", platform: "windows", status: "pending" });
    const localPending = local.prepare("SELECT value FROM meta WHERE key = 'sync.pending_cipher'").get() as
      | { value: string }
      | undefined;
    expect(localPending?.value).toBeTruthy();
    expect(localPending!.value).not.toContain(code);
    expect(localPending!.value).not.toContain(pendingRow.poll_hash);
    const pendingMetaDump = allMetaValues(local).join("\n");
    expect(pendingMetaDump).not.toContain(code);
    expect(pendingMetaDump).not.toContain("poll");
    expect(local.prepare("SELECT value FROM meta WHERE key = 'sync.device_token_cipher'").get()).toBeUndefined();

    const status = getSyncLocalStatus(local, cipher, NOW);
    expect(status).toMatchObject({
      serverUrl: REMOTE_URL,
      linked: false,
      deviceId: null,
      deviceName: "Рабочий ПК",
      platform: "windows",
      pending: { url: REMOTE_URL, expiresAt: started.expiresAt }
    });

    // До подтверждения опрос возвращает pending и не выдаёт токен.
    const stillPending = await pollSyncLink(local, { cipher, fetchImpl: remote.fetch, now: () => NOW + 100 });
    expect(stillPending).toMatchObject({ status: "pending" });
    expect(stillPending.local.linked).toBe(false);
    expect(getSyncDeviceToken(local, cipher)).toBeNull();

    await confirmRemoteLink(remote, started.url, 42, NOW);

    const linked = await pollSyncLink(local, {
      cipher,
      fetchImpl: remote.fetch,
      now: () => NOW + 500
    });
    expect(linked.status).toBe("linked");
    expect(linked.local).toMatchObject({
      serverUrl: REMOTE_URL,
      linked: true,
      deviceName: "Рабочий ПК",
      platform: "windows",
      accountName: "Алиса",
      accountUsername: "alice_kz",
      linkedAt: NOW + 500,
      lastSyncAt: null,
      pending: null
    });
    expect(linked.local.deviceId).toMatch(/^dev_[A-Za-z0-9_-]{22}$/);

    const token = getSyncDeviceToken(local, cipher);
    expect(token).toMatch(DEVICE_TOKEN_RE);
    const stored = getMeta(local, "sync.device_token_cipher")!;
    expect(stored).not.toContain(token!);
    expect(stored).not.toBe(token);
    expect(getMeta(local, "sync.pending_cipher")).toBeNull();
    expect(allMetaValues(local).join("\n")).not.toContain(token!);

    // После привязки опрос без заявки сообщает linked, а повторная привязка запрещена.
    await expect(pollSyncLink(local, { cipher, fetchImpl: remote.fetch, now: () => NOW + 600 })).resolves.toMatchObject({
      status: "linked",
      local: { linked: true }
    });
    await expect(
      startSyncLink(local, { cipher, fetchImpl: remote.fetch, now: () => NOW + 700, deviceName: "Второй" })
    ).rejects.toMatchObject({ name: "SyncClientError", status: 409 });
  });

  it("отклонённая в Telegram заявка даёт denied и очищает ожидание", async () => {
    const local = makeLocal();
    const remote = useRemote({ owner: "42" });
    saveSyncServerSettings(local, REMOTE_URL, { cipher, now: () => NOW });
    const started = await startSyncLink(local, {
      cipher,
      fetchImpl: remote.fetch,
      now: () => NOW,
      deviceName: "Чужой ПК",
      platform: "linux"
    });
    const code = startCode(started.url);
    const inspected = inspectDeviceLinkCode(remote.db, code, NOW);
    if (inspected.status !== "pending") throw new Error("Ожидалась активная заявка");
    expect(denyDeviceLink(remote.db, inspected.requestId, 42, { username: "alice_kz" }, NOW)).toMatchObject({ ok: true });

    const polled = await pollSyncLink(local, { cipher, fetchImpl: remote.fetch, now: () => NOW + 200 });
    expect(polled.status).toBe("denied");
    expect(polled.local).toMatchObject({ linked: false, pending: null, serverUrl: REMOTE_URL });
    expect(getMeta(local, "sync.device_token_cipher")).toBeNull();
    expect(remote.db.prepare("SELECT COUNT(*) AS n FROM device_link_requests").get()).toEqual({ n: 0 });

    // Следующий опрос без заявки — expired, но можно начать новую привязку.
    await expect(pollSyncLink(local, { cipher, fetchImpl: remote.fetch, now: () => NOW + 300 })).resolves.toMatchObject({
      status: "expired"
    });
    await expect(
      startSyncLink(local, { cipher, fetchImpl: remote.fetch, now: () => NOW + 300, deviceName: "Новый" })
    ).resolves.toHaveProperty("url");
  });

  it("учитывает истечение срока локально, а сетевые ошибки не теряют заявку", async () => {
    const local = makeLocal();
    saveSyncServerSettings(local, REMOTE_URL, { cipher, now: () => NOW });
    const calls = vi.fn<typeof fetch>();

    calls.mockResolvedValueOnce(
      Response.json(
        {
          requestId: "A".repeat(22),
          pollToken: "B".repeat(43),
          url: `https://t.me/${USERNAME}?start=dl_${"C".repeat(32)}`,
          expiresAt: NOW + TELEGRAM_DEVICE_LINK_TTL_MS
        },
        { status: 201 }
      )
    );
    await startSyncLink(local, {
      cipher,
      fetchImpl: calls,
      now: () => NOW,
      deviceName: "ПК",
      platform: "windows"
    });

    // Сетевой сбой: заявка остаётся, ошибка 502.
    calls.mockRejectedValueOnce(new TypeError("fetch failed"));
    await expect(
      pollSyncLink(local, { cipher, fetchImpl: calls, now: () => NOW + 100 })
    ).rejects.toMatchObject({ name: "SyncClientError", status: 502 });
    expect(getMeta(local, "sync.pending_cipher")).not.toBeNull();

    // Сервер вернул 5xx: заявка также сохраняется.
    calls.mockResolvedValueOnce(Response.json({ error: "Сбой" }, { status: 503 }));
    await expect(
      pollSyncLink(local, { cipher, fetchImpl: calls, now: () => NOW + 200 })
    ).rejects.toMatchObject({ name: "SyncClientError", status: 502 });
    expect(getMeta(local, "sync.pending_cipher")).not.toBeNull();

    // Локальное истечение: запрос не отправляется, заявка очищается.
    const beforeExpiry = calls.mock.calls.length;
    const expired = await pollSyncLink(local, {
      cipher,
      fetchImpl: calls,
      now: () => NOW + TELEGRAM_DEVICE_LINK_TTL_MS
    });
    expect(expired.status).toBe("expired");
    expect(expired.local.pending).toBeNull();
    expect(calls.mock.calls.length).toBe(beforeExpiry);
    expect(getMeta(local, "sync.pending_cipher")).toBeNull();
  });

  it("4xx от сервера на опрос снимает заявку и пробрасывает статус", async () => {
    const local = makeLocal();
    saveSyncServerSettings(local, REMOTE_URL, { cipher, now: () => NOW });
    const calls = vi.fn<typeof fetch>();
    calls.mockResolvedValueOnce(
      Response.json(
        {
          requestId: "A".repeat(22),
          pollToken: "B".repeat(43),
          url: `https://t.me/${USERNAME}?start=dl_${"C".repeat(32)}`,
          expiresAt: NOW + TELEGRAM_DEVICE_LINK_TTL_MS
        },
        { status: 201 }
      )
    );
    await startSyncLink(local, { cipher, fetchImpl: calls, now: () => NOW, deviceName: "ПК", platform: "windows" });

    calls.mockResolvedValueOnce(Response.json({ error: "Заявка не найдена" }, { status: 403 }));
    await expect(
      pollSyncLink(local, { cipher, fetchImpl: calls, now: () => NOW + 100 })
    ).rejects.toMatchObject({ name: "SyncClientError", status: 403, message: "Заявка не найдена" });
    expect(getMeta(local, "sync.pending_cipher")).toBeNull();
    expect(getSyncLocalStatus(local, cipher, NOW + 100).pending).toBeNull();
  });

  it("объясняет ошибки до начала привязки: нет адреса, неверное имя, сервер без бота", async () => {
    const local = makeLocal();
    await expect(
      startSyncLink(local, { cipher, fetchImpl: vi.fn<typeof fetch>(), deviceName: "ПК" })
    ).rejects.toMatchObject({ status: 409, message: expect.stringContaining("адрес сервера") });

    const remote = useRemote({ configured: false });
    saveSyncServerSettings(local, REMOTE_URL, { cipher, now: () => NOW });
    await expect(
      startSyncLink(local, { cipher, fetchImpl: remote.fetch, now: () => NOW, deviceName: "ПК" })
    ).rejects.toMatchObject({ status: 409, message: expect.stringContaining("персонального бота") });
    expect(getSyncLocalStatus(local, cipher, NOW).pending).toBeNull();

    const configured = useRemote({ owner: "42" });
    await expect(
      startSyncLink(local, {
        cipher,
        fetchImpl: configured.fetch,
        now: () => NOW,
        deviceName: " ",
        platform: "windows"
      })
    ).rejects.toMatchObject({ status: 400, message: expect.stringContaining("название") });
    await expect(
      startSyncLink(local, {
        cipher,
        fetchImpl: configured.fetch,
        now: () => NOW,
        deviceName: "x".repeat(65),
        platform: "windows"
      })
    ).rejects.toMatchObject({ status: 400 });
  });

  it("при истечении заявки на сервере опрос возвращает expired", async () => {
    const local = makeLocal();
    const remote = useRemote({ owner: "42" });
    saveSyncServerSettings(local, REMOTE_URL, { cipher, now: () => NOW });
    const started = await startSyncLink(local, {
      cipher,
      fetchImpl: remote.fetch,
      now: () => NOW,
      deviceName: "ПК",
      platform: "windows"
    });
    remote.setNow(started.expiresAt);
    const polled = await pollSyncLink(local, { cipher, fetchImpl: remote.fetch, now: () => NOW + 10 });
    expect(polled.status).toBe("expired");
    expect(polled.local.pending).toBeNull();
    expect(remote.db.prepare("SELECT COUNT(*) AS n FROM device_link_requests").get()).toEqual({ n: 0 });
  });
});

describe("Подключение по коду из бота: pairSyncDevice", () => {
  const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

  it("обменивает код на device-токен, сохраняет адрес и очищает следы ожидания", async () => {
    const local = makeLocal();
    const remote = useRemote({ owner: "42" });
    remote.setNow(NOW);
    ensureUserProfile(remote.db, "42", { username: "alice_kz", firstName: "Алиса" }, NOW);
    const pair = createDevicePairCode(remote.db, "42", NOW);

    const res = await pairSyncDevice(local, {
      cipher,
      fetchImpl: remote.fetch,
      now: () => NOW + 500,
      code: pair.code,
      url: `  ${REMOTE_URL}  `,
      deviceName: "  Рабочий   ПК ",
      platform: "win32"
    });
    expect(res.status).toBe("linked");
    expect(res.local).toMatchObject({
      serverUrl: REMOTE_URL,
      linked: true,
      deviceId: expect.stringMatching(/^dev_[A-Za-z0-9_-]{22}$/),
      deviceName: "Рабочий ПК",
      platform: "windows",
      accountName: "Алиса",
      accountUsername: "alice_kz",
      linkedAt: NOW + 500,
      lastSyncAt: null,
      lastAttemptAt: null,
      lastError: null,
      revision: 0,
      pending: null
    });

    const token = getSyncDeviceToken(local, cipher);
    expect(token).toMatch(DEVICE_TOKEN_RE);
    const stored = getMeta(local, "sync.device_token_cipher")!;
    expect(stored).not.toContain(token!);
    expect(allMetaValues(local).join("\n")).not.toContain(token!);
    expect(getMeta(local, "sync.device_id")).toBe(res.local.deviceId);

    const deviceRow = remote.db.prepare(
      "SELECT id, telegram_user_id, name, platform, token_hash FROM devices"
    ).get() as { id: string; telegram_user_id: string; name: string; platform: string; token_hash: string };
    expect(deviceRow).toMatchObject({
      id: res.local.deviceId,
      telegram_user_id: "42",
      name: "Рабочий ПК",
      platform: "windows"
    });
    expect(deviceRow.token_hash).toBe(sha256(token!));
    expect(JSON.stringify(deviceRow)).not.toContain(token!);
    expect(remote.db.prepare("SELECT COUNT(*) AS n FROM device_pair_codes").get()).toEqual({ n: 0 });

    // Локально уже есть привязка: повторный вызов отклоняется до сети (409), токен не меняется.
    await expect(
      pairSyncDevice(local, {
        cipher,
        fetchImpl: remote.fetch,
        now: () => NOW + 600,
        code: pair.code,
        url: REMOTE_URL,
        deviceName: "Второй ПК"
      })
    ).rejects.toMatchObject({ name: "SyncClientError", status: 409 });
  });

  it("принимает код в нижнем регистре и с пробелом, берёт сохранённый адрес без поля url", async () => {
    const local = makeLocal();
    const remote = useRemote({ owner: "42" });
    remote.setNow(NOW);
    const pair = createDevicePairCode(remote.db, "42", NOW);
    saveSyncServerSettings(local, REMOTE_URL, { cipher, now: () => NOW });

    const res = await pairSyncDevice(local, {
      cipher,
      fetchImpl: remote.fetch,
      now: () => NOW + 10,
      code: `  ${pair.code.toLowerCase().replace("-", " ")}  `,
      deviceName: "ПК без URL",
      platform: "linux"
    });
    expect(res.status).toBe("linked");
    expect(res.local).toMatchObject({
      serverUrl: REMOTE_URL,
      linked: true,
      deviceName: "ПК без URL",
      platform: "linux",
      accountName: "Telegram",
      accountUsername: null
    });
    expect(remote.db.prepare("SELECT name, platform FROM devices").get()).toEqual({
      name: "ПК без URL",
      platform: "linux"
    });
  });

  it("берёт адрес сервера из ссылки #pair=CODE и подставляет имя/платформу по умолчанию", async () => {
    const local = makeLocal();
    const remote = useRemote({ owner: "42" });
    remote.setNow(NOW);
    const pair = createDevicePairCode(remote.db, "42", NOW);

    const res = await pairSyncDevice(local, {
      cipher,
      fetchImpl: remote.fetch,
      now: () => NOW + 20,
      code: `${REMOTE_URL}/#pair=${pair.code}`,
      platform: "darwin"
    });
    expect(res.status).toBe("linked");
    expect(res.local).toMatchObject({
      serverUrl: REMOTE_URL,
      linked: true,
      deviceName: "Компьютер macOS",
      platform: "macos",
      accountName: "Telegram",
      accountUsername: null
    });
    expect(remote.db.prepare("SELECT name, platform, telegram_user_id FROM devices").get()).toEqual({
      name: "Компьютер macOS",
      platform: "macos",
      telegram_user_id: "42"
    });
    expect(getSyncDeviceToken(local, cipher)).toMatch(DEVICE_TOKEN_RE);
  });

  it("проверяет шифр, код, адрес и имя до сетевых запросов", async () => {
    const calls = vi.fn<typeof fetch>();
    const local = makeLocal();
    const pair = "ABCD-EFGH";

    await expect(
      pairSyncDevice(local, { fetchImpl: calls, code: pair, url: REMOTE_URL })
    ).rejects.toMatchObject({
      name: "SyncClientError",
      status: 409,
      message: "Защищённое хранилище недоступно: привязка устройства невозможна"
    });

    for (const badCode of ["", "   ", "short", "ABCD-EFG0", 42, null]) {
      await expect(
        pairSyncDevice(local, { cipher, fetchImpl: calls, code: badCode, url: REMOTE_URL, now: () => NOW })
      ).rejects.toMatchObject({
        name: "SyncClientError",
        status: 400,
        message: expect.stringContaining("Введите код из 8 букв и цифр")
      });
    }
    await expect(
      pairSyncDevice(local, { cipher, fetchImpl: calls, code: "ftp://sync.example.kz/#pair=ABCD-EFGH", now: () => NOW })
    ).rejects.toMatchObject({ status: 400 });

    await expect(
      pairSyncDevice(local, { cipher, fetchImpl: calls, code: pair, now: () => NOW })
    ).rejects.toMatchObject({
      name: "SyncClientError",
      status: 400,
      message: "Укажите адрес сервера синхронизации — HTTPS-адрес пульта на телефоне"
    });

    for (const badName of ["x".repeat(65), "ПК\nПК", "[object Object]", 42]) {
      await expect(
        pairSyncDevice(local, {
          cipher,
          fetchImpl: calls,
          code: pair,
          url: "https://sync.example.kz",
          deviceName: badName,
          now: () => NOW
        })
      ).rejects.toMatchObject({ status: 400 });
    }
    await expect(
      pairSyncDevice(local, {
        cipher,
        fetchImpl: calls,
        code: pair,
        url: "ftp://sync.example.kz",
        deviceName: "ПК",
        now: () => NOW
      })
    ).rejects.toMatchObject({
      name: "SyncClientError",
      status: 400,
      message: "Адрес сервера синхронизации должен начинаться с https://"
    });
    await expect(
      pairSyncDevice(local, {
        cipher,
        fetchImpl: calls,
        code: pair,
        url: REMOTE_URL,
        deviceName: "a".repeat(65),
        now: () => NOW
      })
    ).rejects.toMatchObject({
      name: "SyncClientError",
      status: 400,
      message: "Название устройства длиннее 64 символов"
    });
    await expect(
      pairSyncDevice(local, {
        cipher,
        fetchImpl: calls,
        code: pair,
        url: REMOTE_URL,
        deviceName: "ПК\nПК",
        now: () => NOW
      })
    ).rejects.toMatchObject({
      name: "SyncClientError",
      status: 400,
      message: "Название устройства содержит недопустимые символы"
    });
    await expect(
      pairSyncDevice(local, {
        cipher,
        fetchImpl: calls,
        code: pair,
        url: REMOTE_URL,
        deviceName: "[object Object]",
        now: () => NOW
      })
    ).rejects.toMatchObject({ status: 400, message: "Некорректное название устройства" });

    expect(calls).not.toHaveBeenCalled();
    expect(getMeta(local, "sync.device_id")).toBeNull();
    expect(getSyncLocalStatus(local, cipher, NOW)).toMatchObject({ linked: false, pending: null });
  });

  it("не перепривязывает уже связанное устройство, не тратя новый код", async () => {
    const local = makeLocal();
    const remote = useRemote({ owner: "42" });
    remote.setNow(NOW);
    const first = createDevicePairCode(remote.db, "42", NOW);
    await pairSyncDevice(local, {
      cipher,
      fetchImpl: remote.fetch,
      now: () => NOW,
      code: first.code,
      url: REMOTE_URL,
      deviceName: "Первый ПК"
    });

    const second = createDevicePairCode(remote.db, "42", NOW + 1);
    await expect(
      pairSyncDevice(local, {
        cipher,
        fetchImpl: remote.fetch,
        now: () => NOW + 2,
        code: second.code,
        url: REMOTE_URL,
        deviceName: "Второй ПК"
      })
    ).rejects.toMatchObject({
      name: "SyncClientError",
      status: 409,
      message: "Устройство уже привязано. Сначала отвяжите его."
    });
    expect(remote.db.prepare("SELECT COUNT(*) AS n FROM device_pair_codes").get()).toEqual({ n: 1 });
    expect(remote.db.prepare("SELECT COUNT(*) AS n FROM devices").get()).toEqual({ n: 1 });
  });

  it("пробрасывает 400/404/410 сервера, а 5xx, мусор и сеть превращает в 502", async () => {
    const local = makeLocal();
    const remote = useRemote({ owner: "42" });
    remote.setNow(NOW);

    const unknown = await pairSyncDevice(local, {
      cipher,
      fetchImpl: remote.fetch,
      now: () => NOW,
      code: "ZZZZ-ZZZZ",
      url: REMOTE_URL,
      deviceName: "ПК"
    }).catch((err: unknown) => err as SyncClientError);
    expect(unknown).toBeInstanceOf(SyncClientError);
    expect((unknown as SyncClientError).status).toBe(404);
    expect((unknown as SyncClientError).message).toContain("не найден");

    // Истёкший код — 410.
    const expiring = createDevicePairCode(remote.db, "42", NOW);
    remote.setNow(expiring.expiresAt);
    const expired = await pairSyncDevice(local, {
      cipher,
      fetchImpl: remote.fetch,
      now: () => NOW + 1,
      code: expiring.code,
      url: REMOTE_URL,
      deviceName: "ПК"
    }).catch((err: unknown) => err as SyncClientError);
    expect(expired).toMatchObject({ name: "SyncClientError", status: 410 });
    expect((expired as SyncClientError).message).toContain("истёк");
    remote.setNow(NOW);

    const badRequestFetch = vi.fn(async () => Response.json({ error: "Код отклонён сервером" }, { status: 400 }));
    await expect(
      pairSyncDevice(local, { cipher, fetchImpl: badRequestFetch, now: () => NOW, code: "ABCD-EFGH", url: REMOTE_URL, deviceName: "ПК" })
    ).rejects.toMatchObject({ name: "SyncClientError", status: 400, message: "Код отклонён сервером" });

    const serverErrorFetch = vi.fn(async () => new Response("oops", { status: 503 }));
    await expect(
      pairSyncDevice(local, { cipher, fetchImpl: serverErrorFetch, now: () => NOW, code: "ABCD-EFGH", url: REMOTE_URL, deviceName: "ПК" })
    ).rejects.toMatchObject({
      name: "SyncClientError",
      status: 502,
      message: expect.stringContaining("Сервер синхронизации отклонил код (HTTP 503)")
    });

    const invalidShapeFetch = vi.fn(async () => Response.json({ status: "pending" }, { status: 200 }));
    await expect(
      pairSyncDevice(local, { cipher, fetchImpl: invalidShapeFetch, now: () => NOW, code: "ABCD-EFGH", url: REMOTE_URL, deviceName: "ПК" })
    ).rejects.toMatchObject({
      name: "SyncClientError",
      status: 502,
      message: "Сервер синхронизации вернул некорректный ответ привязки"
    });

    const badJsonFetch = vi.fn(async () => new Response("<html>bad gateway</html>", { status: 200 }));
    await expect(
      pairSyncDevice(local, { cipher, fetchImpl: badJsonFetch, now: () => NOW, code: "ABCD-EFGH", url: REMOTE_URL, deviceName: "ПК" })
    ).rejects.toMatchObject({ name: "SyncClientError", status: 502 });

    const networkFetch = vi.fn<typeof fetch>(async () => {
      throw new TypeError("Failed to fetch");
    });
    await expect(
      pairSyncDevice(local, { cipher, fetchImpl: networkFetch, now: () => NOW, code: "ABCD-EFGH", url: REMOTE_URL, deviceName: "ПК" })
    ).rejects.toMatchObject({
      name: "SyncClientError",
      status: 502,
      message: "Не удалось связаться с сервером синхронизации"
    });
    expect(getSyncDeviceToken(local, cipher)).toBeNull();
    expect(getSyncLocalStatus(local, cipher, NOW)).toMatchObject({ serverUrl: REMOTE_URL, linked: false, pending: null });
  });
});

describe("runSyncNow: двусторонняя синхронизация пользовательских данных", () => {
  async function linkedPair() {
    const local = makeLocal();
    const remote = useRemote({ owner: "42" });
    await linkLocal(local, remote);
    return { local, remote };
  }

  it("сливает поиски, настройки и отметки по LWW в обе стороны и обновляет ревизию/статус", async () => {
    const { local, remote } = await linkedPair();
    const localWatch = createWatchlist(local, "iphone 13", NOW);
    if (!localWatch.ok) throw new Error(localWatch.error);
    createWatchlist(remote.db, "ноутбук", NOW + 120, { name: "Ноут" });
    patchNotificationSettings(local, { filter: "deals" }, DEFAULT_PROFILE_ID, NOW + 50);
    patchNotificationSettings(remote.db, { enabled: false, filter: "all" }, DEFAULT_PROFILE_ID, NOW + 100);

    insertListing(local, "lot-1");
    insertListing(remote.db, "lot-1");
    local.prepare("UPDATE listings SET favorite = 1, status = 'new', state_updated_at = ? WHERE id = 'lot-1'")
      .run(NOW + 300);
    remote.db.prepare("UPDATE listings SET favorite = 0, status = 'contacted', state_updated_at = ? WHERE id = 'lot-1'")
      .run(NOW + 100);
    remote.setNow(NOW + 1000);

    const result = await runSyncNow(local, remoteOptions(remote, NOW + 1000));
    expect(result).toEqual({
      status: "ok",
      report: { revision: 1, watchlistCount: 1 + 1, listingStateCount: 1, syncedAt: NOW + 1000 }
    });

    const expectedWatchlists = ["iphone 13", "ноутбук"];
    for (const db of [local, remote.db]) {
      const exported = exportSyncSnapshot(db);
      expect(exported.watchlists.map((w) => w.query).sort()).toEqual(expectedWatchlists);
      expect(exported.watchlists.find((w) => w.query === "ноутбук")).toMatchObject({
        name: "Ноут",
        updatedAt: NOW + 120
      });
      expect(exported.notificationSettings).toMatchObject({
        updatedAt: NOW + 100,
        settings: { enabled: false, filter: "all" }
      });
      expect(exported.listingStates).toEqual([
        { source: "olx", externalId: "lot-1", favorite: true, status: "new", updatedAt: NOW + 300 }
      ]);
    }
    expect(getNotificationSettings(remote.db)).toMatchObject({ enabled: false, filter: "all" });
    expect(getNotificationSettingsUpdatedAt(remote.db)).toBe(NOW + 100);
    expect(getMeta(local, "sync.revision")).toBe("1");
    expect(getSyncRevision(remote.db, "42")).toBe(1);

    const status = getSyncLocalStatus(local, cipher, NOW + 1100);
    expect(status).toMatchObject({
      linked: true,
      lastSyncAt: NOW + 1000,
      lastAttemptAt: NOW + 1000,
      revision: 1,
      lastError: null
    });
    expect(getMeta(local, "sync.revision")).toBe("1");
    const remoteDevice = remote.db.prepare("SELECT last_seen_at AS lastSeenAt, last_sync_at AS lastSyncAt FROM devices")
      .get() as { lastSeenAt: number; lastSyncAt: number };
    expect(remoteDevice.lastSyncAt).toBe(NOW + 1000);
    expect(remoteDevice.lastSyncAt).toBe(remoteDevice.lastSeenAt);

    // Повторный прогон поднимает ревизию и не дублирует данные.
    const second = await runSyncNow(local, remoteOptions(remote, NOW + 2000));
    expect(second.report).toMatchObject({ revision: 2, watchlistCount: 2, listingStateCount: 1 });
    expect(getMeta(local, "sync.revision")).toBe("2");
  });

  it("передаёт удаление поиска (tombstone) на сервер и не воскрешает его на клиенте", async () => {
    const { local, remote } = await linkedPair();
    const created = createWatchlist(local, "планшет", NOW);
    if (!created.ok) throw new Error(created.error);
    deleteWatchlist(local, created.data.watchlist.id, undefined, NOW + 50);

    const result = await runSyncNow(local, remoteOptions(remote, NOW + 1000));
    expect(result.report.watchlistCount).toBe(0);
    for (const db of [local, remote.db]) {
      const exported = exportSyncSnapshot(db);
      expect(exported.watchlists).toEqual([
        {
          key: "планшет",
          query: "планшет",
          name: null,
          active: false,
          notify: false,
          minDiscountPct: null,
          createdAt: NOW + 50,
          updatedAt: NOW + 50,
          deleted: true
        }
      ]);
    }
  });

  it("не дублирует параллельные вызовы runSyncNow для одной базы", async () => {
    const { local, remote } = await linkedPair();
    const inner = remote.fetch;
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => inner(input, init));
    const [first, second] = await Promise.all([
      runSyncNow(local, { cipher, fetchImpl, now: () => NOW + 1000 }),
      runSyncNow(local, { cipher, fetchImpl, now: () => NOW + 1000 })
    ]);
    expect(first).toBe(second);
    // Один прогон = GET подписки + GET платежей + GET снимка + POST снимка.
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    expect(first.report.revision).toBe(1);
  });

  it("при отзыве устройства (401) очищает привязку, сохраняет адрес и пишет ошибку", async () => {
    const { local, remote } = await linkedPair();
    const status = getSyncLocalStatus(local, cipher);
    expect(status.linked).toBe(true);
    expect(revokeDevice(remote.db, status.deviceId!, "42")).toBe(true);

    await expect(runSyncNow(local, remoteOptions(remote, NOW + 1000))).rejects.toMatchObject({
      name: "SyncClientError",
      status: 401,
      message: expect.stringContaining("отозвана")
    });

    const after = getSyncLocalStatus(local, cipher, NOW + 1000);
    expect(after).toMatchObject({
      serverUrl: REMOTE_URL,
      linked: false,
      deviceId: null,
      pending: null,
      lastError: "Привязка устройства отозвана. Привяжите пульт заново.",
      lastAttemptAt: NOW + 1000
    });
    expect(getSyncDeviceToken(local, cipher)).toBeNull();
    expect(getMeta(local, "sync.device_token_cipher")).toBeNull();
    expect(getMeta(local, "sync.last_sync_at")).toBeNull();
    expect(getMeta(local, "sync.revision")).toBeNull();

    // Без повторной привязки синк не запускается.
    await expect(runSyncNow(local, remoteOptions(remote, NOW + 2000))).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining("привяжите устройство")
    });
  });

  it("при временной ошибке сервера сохраняет привязку и запоминает текст ошибки", async () => {
    const { local } = await linkedPair();
    const failing = vi.fn<typeof fetch>(async () => Response.json({ error: "Сервер перегружен" }, { status: 503 }));
    await expect(
      runSyncNow(local, { cipher, fetchImpl: failing, now: () => NOW + 1000 })
    ).rejects.toMatchObject({ name: "SyncClientError", status: 502 });

    const status = getSyncLocalStatus(local, cipher, NOW + 1000);
    expect(status.linked).toBe(true);
    expect(status.lastAttemptAt).toBe(NOW + 1000);
    expect(status.lastError).toContain("временно недоступен");
    expect(status.lastError).not.toContain("Сервер перегружен");
    expect(getSyncDeviceToken(local, cipher)).not.toBeNull();

    // Сетевая ошибка также не отвязывает устройство.
    const offline = vi.fn<typeof fetch>(async () => {
      throw new TypeError("network down");
    });
    await expect(runSyncNow(local, { cipher, fetchImpl: offline, now: () => NOW + 2000 })).rejects.toMatchObject({
      status: 502
    });
    expect(getSyncLocalStatus(local, cipher).linked).toBe(true);
  });

  it("требует привязку и не принимает некорректный ответ сервера", async () => {
    const local = makeLocal();
    await expect(runSyncNow(local, { cipher, fetchImpl: vi.fn<typeof fetch>() })).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining("привяжите устройство")
    });

    const { local: linked } = await linkedPair();
    const malformed = vi.fn<typeof fetch>(async () => Response.json({ revision: 1, snapshot: { bad: true } }));
    await expect(runSyncNow(linked, { cipher, fetchImpl: malformed })).rejects.toMatchObject({ status: 502 });
    expect(getSyncLocalStatus(linked, cipher).lastError).toBe("Некорректный ответ сервера синхронизации");
  });
});

describe("Зеркало серверной подписки для привязанного пульта", () => {
  it("локально бесплатный пульт получает платную подписку, тариф и оба поиска с сервера", async () => {
    const local = makeLocal({ paid: false });
    const remote = useRemote({ owner: "42" });
    await linkLocal(local, remote);
    expect(isPaidActive(local, undefined, NOW + 1000)).toBe(false);

    writeTariffSettings(remote.db, { starsAmount: 777 }, NOW + 50);
    const first = createWatchlist(remote.db, "ноутбук", NOW + 60, {}, "42");
    const second = createWatchlist(remote.db, "iphone 13", NOW + 70, {}, "42");
    if (!first.ok || !second.ok) throw new Error("не удалось создать поиски на сервере");
    const invoice = createStarsInvoice(remote.db, "42", { now: NOW + 80 });
    if (!invoice.ok) throw new Error(invoice.error);

    const result = await runSyncNow(local, remoteOptions(remote, NOW + 1000));
    expect(result.status).toBe("ok");
    expect(result.report.watchlistCount).toBe(2);

    const expiresAt = NOW - 1000 + 30 * DAY_MS;
    expect(isPaidActive(local, undefined, NOW + 1000)).toBe(true);
    expect(getSubscriptionState(local, undefined, NOW + 1000)).toMatchObject({
      plan: "paid",
      active: true,
      banned: false,
      startedAt: NOW - 1000,
      expiresAt,
      price: { stars: 777 },
      tariff: { starsAmount: 777 },
      features: { unlimitedWatchlists: true, sync: true, telegramNotifications: true, digest: true, fastMode: true },
      limits: { maxActiveWatchlists: null, activeWatchlists: 2, totalWatchlists: 2 }
    });
    expect(getSubscriptionMirror(local)).toMatchObject({ banned: false, expiresAt, startedAt: NOW - 1000 });
    expect(getSubscriptionMirror(local)?.tariff.starsAmount).toBe(777);
    expect(getSubscriptionPaymentsMirror(local)?.items).toEqual([
      expect.objectContaining({ provider: "stars", status: "pending", amount: 777, currency: "XTR" })
    ]);
    // Зеркало сохраняется до merge: лимит free не ставит второй поиск на паузу.
    const rows = local.prepare("SELECT active FROM watchlists ORDER BY id").all() as { active: number }[];
    expect(rows.map((row) => row.active)).toEqual([1, 1]);
    expect(getMeta(local, "sync.last_error")).toBeNull();
  });

  it("бесплатный аккаунт на сервере: 402, зеркало перекрывает локальную оплату, снимок не запрашивается", async () => {
    const local = makeLocal();
    const remote = useRemote({ owner: "42", paid: false });
    await linkLocal(local, remote);
    expect(isPaidActive(local, undefined, NOW + 1000)).toBe(true);

    const paths: string[] = [];
    const inner = remote.fetch;
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      paths.push(`${init?.method ?? "GET"} ${url.pathname}`);
      return inner(input, init);
    });

    await expect(runSyncNow(local, { cipher, fetchImpl, now: () => NOW + 1000 })).rejects.toMatchObject({
      name: "SyncClientError",
      status: 402,
      message: "Синхронизация доступна на платном тарифе"
    });
    expect(paths).toEqual(["GET /api/subscription", "GET /api/subscription/payments"]);
    expect(isPaidActive(local, undefined, NOW + 1000)).toBe(false);
    expect(getSubscriptionState(local, undefined, NOW + 1000)).toMatchObject({
      plan: "free",
      active: false,
      banned: false,
      startedAt: null,
      expiresAt: null,
      features: { sync: false, unlimitedWatchlists: false }
    });
    expect(getSubscriptionMirror(local)).toMatchObject({ banned: false, expiresAt: null, startedAt: null });
    expect(getSubscriptionPaymentsMirror(local)?.items).toEqual([]);
    expect(getMeta(local, "sync.last_error")).toBeNull();
    expect(getMeta(local, "sync.last_sync_at")).toBeNull();
  });

  it("бан на сервере отражается в зеркале и запрещает синхронизацию", async () => {
    const local = makeLocal({ paid: false });
    const remote = useRemote({ owner: "42" });
    await linkLocal(local, remote);
    banUser(remote.db, "42", { reason: "Возврат платежа", now: NOW + 100 });

    await expect(runSyncNow(local, remoteOptions(remote, NOW + 1000))).rejects.toMatchObject({
      name: "SyncClientError",
      status: 402
    });
    expect(getSubscriptionState(local, undefined, NOW + 1000)).toMatchObject({
      plan: "free",
      banned: true,
      banReason: "Возврат платежа"
    });
    expect(isPaidActive(local, undefined, NOW + 1000)).toBe(false);
    expect(getSubscriptionMirror(local)).toMatchObject({ banned: true, banReason: "Возврат платежа" });
  });

  it("истёкшая серверная подписка даёт 402 и free в зеркале", async () => {
    const local = makeLocal({ paid: false });
    const remote = useRemote({ owner: "42" });
    await linkLocal(local, remote);
    const later = NOW + 40 * DAY_MS;
    remote.setNow(later);

    await expect(runSyncNow(local, remoteOptions(remote, later))).rejects.toMatchObject({
      name: "SyncClientError",
      status: 402
    });
    const expiresAt = NOW - 1000 + 30 * DAY_MS;
    expect(getSubscriptionState(local, undefined, later)).toMatchObject({
      plan: "free",
      active: false,
      startedAt: NOW - 1000,
      expiresAt
    });
    expect(isPaidActive(local, undefined, later)).toBe(false);
    expect(getSubscriptionMirror(local)).toMatchObject({ expiresAt, banned: false });
  });

  it("старый сервер (403/404 на /api/subscription) — синк по прежней локальной подписке", async () => {
    const legacyFetch = (innerFetch: typeof fetch, status: number, paths: string[]) =>
      vi.fn<typeof fetch>(async (input, init) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        paths.push(`${init?.method ?? "GET"} ${url.pathname}`);
        if (url.pathname === "/api/subscription") {
          return Response.json({ error: "Привязанному устройству недоступен этот метод" }, { status });
        }
        return innerFetch(input, init);
      });

    const local = makeLocal();
    const remote = useRemote({ owner: "42" });
    await linkLocal(local, remote);
    const paths403: string[] = [];
    const result = await runSyncNow(local, {
      cipher,
      fetchImpl: legacyFetch(remote.fetch, 403, paths403),
      now: () => NOW + 1000
    });
    expect(result.status).toBe("ok");
    expect(paths403).toEqual(["GET /api/subscription", "GET /api/sync", "POST /api/sync"]);
    expect(getSubscriptionMirror(local)).toBeNull();
    expect(getSubscriptionPaymentsMirror(local)).toBeNull();
    expect(isPaidActive(local, undefined, NOW + 1000)).toBe(true);

    const freeLocal = makeLocal({ paid: false });
    const freeRemote = useRemote({ owner: "42" });
    await linkLocal(freeLocal, freeRemote);
    const paths404: string[] = [];
    await expect(
      runSyncNow(freeLocal, {
        cipher,
        fetchImpl: legacyFetch(freeRemote.fetch, 404, paths404),
        now: () => NOW + 1000
      })
    ).rejects.toMatchObject({ name: "SyncClientError", status: 402 });
    expect(paths404).toEqual(["GET /api/subscription"]);
    expect(getSubscriptionMirror(freeLocal)).toBeNull();
    expect(isPaidActive(freeLocal, undefined, NOW + 1000)).toBe(false);
  });

  it("отвязка, отзыв устройства, перепривязка и смена адреса очищают зеркало", async () => {
    const local = makeLocal({ paid: false });
    const remote = useRemote({ owner: "42" });
    await linkLocal(local, remote);
    await runSyncNow(local, remoteOptions(remote, NOW + 1000));
    expect(getSubscriptionMirror(local)).not.toBeNull();
    expect(getSubscriptionPaymentsMirror(local)).not.toBeNull();

    unlinkSyncDevice(local, { cipher, now: () => NOW + 1100 });
    expect(getMeta(local, SUBSCRIPTION_MIRROR_META_KEY)).toBeNull();
    expect(getMeta(local, SUBSCRIPTION_PAYMENTS_MIRROR_META_KEY)).toBeNull();
    expect(isPaidActive(local, undefined, NOW + 1100)).toBe(false);

    // Смена адреса сервера не переносит зеркало на другой сервер.
    const stale = {
      syncedAt: NOW,
      startedAt: null,
      expiresAt: NOW + DAY_MS,
      banned: false,
      banReason: null,
      tariff: normalizeTariffSettings(null)
    };
    saveSubscriptionMirror(local, stale);
    saveSubscriptionPaymentsMirror(local, { syncedAt: NOW, items: [] });
    saveSyncServerSettings(local, "https://other.example.kz", { cipher });
    expect(getSubscriptionMirror(local)).toBeNull();
    expect(getSubscriptionPaymentsMirror(local)).toBeNull();

    // Новая привязка также начинается с чистого зеркала.
    saveSubscriptionMirror(local, stale);
    saveSubscriptionPaymentsMirror(local, { syncedAt: NOW, items: [] });
    const pair = createDevicePairCode(remote.db, "42", NOW);
    const paired = await pairSyncDevice(local, {
      cipher,
      fetchImpl: remote.fetch,
      now: () => NOW + 1200,
      code: pair.code,
      url: REMOTE_URL,
      deviceName: "Новый ПК"
    });
    expect(paired.status).toBe("linked");
    expect(getSubscriptionMirror(local)).toBeNull();
    expect(getSubscriptionPaymentsMirror(local)).toBeNull();

    // Отзыв устройства на сервере очищает зеркало вместе с привязкой.
    await runSyncNow(local, remoteOptions(remote, NOW + 1300));
    expect(getSubscriptionMirror(local)).not.toBeNull();
    const status = getSyncLocalStatus(local, cipher);
    expect(revokeDevice(remote.db, status.deviceId!, "42")).toBe(true);
    await expect(runSyncNow(local, remoteOptions(remote, NOW + 1400))).rejects.toMatchObject({ status: 401 });
    expect(getSubscriptionMirror(local)).toBeNull();
    expect(getSubscriptionPaymentsMirror(local)).toBeNull();
    expect(getSyncLocalStatus(local, cipher).linked).toBe(false);
    expect(isPaidActive(local, undefined, NOW + 1400)).toBe(false);
  });
});

describe("createSyncScheduler", () => {
  it("сразу синхронизирует привязанный пульт, поддерживает wake и останавливается без утечки таймера", async () => {
    const local = makeLocal();
    const remote = useRemote({ owner: "42" });
    await linkLocal(local, remote);
    const calls = vi.fn<typeof fetch>(async (input, init) => remote.fetch(input, init));
    const logs: string[] = [];
    let clock = NOW + 1000;
    const scheduler = createSyncScheduler(local, {
      cipher,
      fetchImpl: calls,
      now: () => clock,
      intervalMs: 60_000,
      log: (message) => logs.push(message)
    });
    cleanup.push(() => scheduler.stop());

    scheduler.start();
    await scheduler.whenIdle();
    expect(getMeta(local, "sync.revision")).toBe("1");
    expect(logs[0]).toContain("синхронизировано: ревизия 1");
    expect(calls).toHaveBeenCalledTimes(4);

    clock = NOW + 2000;
    scheduler.wake();
    await scheduler.whenIdle();
    expect(getMeta(local, "sync.revision")).toBe("2");
    expect(calls).toHaveBeenCalledTimes(8);

    scheduler.stop();
    const afterStop = calls.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(calls.mock.calls.length).toBe(afterStop);
  });

  it("не запускает сетевые запросы без привязанного устройства", async () => {
    const local = makeLocal();
    const fetchImpl = vi.fn<typeof fetch>();
    const scheduler = createSyncScheduler(local, { cipher, fetchImpl, intervalMs: 20 });
    cleanup.push(() => scheduler.stop());
    scheduler.start();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(fetchImpl).not.toHaveBeenCalled();
    scheduler.wake();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(fetchImpl).not.toHaveBeenCalled();
    scheduler.stop();
    await scheduler.whenIdle();
  });

  it("синхронизирует локально бесплатный пульт по серверной подписке и не пишет в лог 402", async () => {
    const local = makeLocal({ paid: false });
    const remote = useRemote({ owner: "42" });
    await linkLocal(local, remote);
    const paidCalls = vi.fn<typeof fetch>(async (input, init) => remote.fetch(input, init));
    const paidLogs: string[] = [];
    const paidScheduler = createSyncScheduler(local, {
      cipher,
      fetchImpl: paidCalls,
      now: () => NOW + 1000,
      intervalMs: 60_000,
      log: (message) => paidLogs.push(message)
    });
    cleanup.push(() => paidScheduler.stop());
    paidScheduler.start();
    await paidScheduler.whenIdle();
    expect(getMeta(local, "sync.revision")).toBe("1");
    expect(isPaidActive(local, undefined, NOW + 1000)).toBe(true);
    expect(paidLogs[0]).toContain("синхронизировано: ревизия 1");
    expect(paidCalls).toHaveBeenCalledTimes(4);
    paidScheduler.stop();

    const freeLocal = makeLocal({ paid: false });
    const freeRemote = useRemote({ owner: "42", paid: false });
    await linkLocal(freeLocal, freeRemote);
    const freeCalls = vi.fn<typeof fetch>(async (input, init) => freeRemote.fetch(input, init));
    const freeLogs: string[] = [];
    const freeScheduler = createSyncScheduler(freeLocal, {
      cipher,
      fetchImpl: freeCalls,
      now: () => NOW + 1000,
      intervalMs: 60_000,
      log: (message) => freeLogs.push(message)
    });
    cleanup.push(() => freeScheduler.stop());
    freeScheduler.start();
    await freeScheduler.whenIdle();
    expect(getMeta(freeLocal, "sync.revision")).toBe("0");
    expect(getMeta(freeLocal, "sync.last_sync_at")).toBeNull();
    expect(isPaidActive(freeLocal, undefined, NOW + 1000)).toBe(false);
    expect(freeLogs).toEqual([]);
    // Только GET подписки и истории платежей: к /api/sync пульт не идёт.
    expect(freeCalls).toHaveBeenCalledTimes(2);
    freeScheduler.stop();
  });

  it("не накладывает прогоны: wake во время запроса запускает следующий только после завершения", async () => {
    const local = makeLocal();
    const remote = useRemote({ owner: "42" });
    await linkLocal(local, remote);

    let release!: () => void;
    let active = 0;
    let maxActive = 0;
    let getCount = 0;
    const inner = remote.fetch;
    const gated = (async (input: string | URL | Request, init?: RequestInit) => {
      active++;
      maxActive = Math.max(maxActive, active);
      if ((init?.method ?? "GET") === "GET") {
        getCount++;
        if (getCount === 1) {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
      }
      try {
        return await inner(input, init);
      } finally {
        active--;
      }
    }) as typeof fetch;

    const scheduler = createSyncScheduler(local, {
      cipher,
      fetchImpl: gated,
      now: () => NOW + 1000,
      intervalMs: 60_000
    });
    cleanup.push(() => scheduler.stop());
    scheduler.start();

    const deadline = Date.now() + 2000;
    while (!release && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(getCount).toBe(1);
    scheduler.wake();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(getCount).toBe(1);
    release();
    await scheduler.whenIdle();
    expect(maxActive).toBe(1);
    // Два прогона по три GET (подписка, платежи, снимок) + два POST снимка.
    expect(getCount).toBe(6);
    expect(getMeta(local, "sync.revision")).toBe("2");
    scheduler.stop();
    await scheduler.whenIdle();
  });
});
