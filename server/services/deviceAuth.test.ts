import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  DEVICE_ID_RE,
  DEVICE_LINK_CODE_RE,
  DEVICE_LINK_START_PREFIX,
  DEVICE_PAIR_CODE_RE,
  DEVICE_REQUEST_ID_RE,
  DEVICE_TOKEN_RE,
  TELEGRAM_DEVICE_LINK_TTL_MS,
  TELEGRAM_DEVICE_PAIR_TTL_MS
} from "../../shared/devices";
import { TELEGRAM_META as K } from "../../shared/telegram";
import { getMeta, openDb, setMeta, type Db } from "../db";
import {
  DeviceAuthError,
  confirmDeviceLink,
  createDeviceLinkRequest,
  createDevicePairCode,
  denyDeviceLink,
  exchangeDevicePairCode,
  inspectDeviceLinkCode,
  listDevices,
  pollDeviceLink,
  resolveDeviceByToken,
  revokeDevice,
  touchDeviceSync
} from "./deviceAuth";
import { ensureUserProfile } from "./profiles";
import type { SecretCipher } from "./telegramConnection";

const NOW = 1_800_000_000_000;
const TOKEN = "123456:ABCDEFGHIJ";
const USERNAME = "sweep24_kz_bot";

// Шифр не содержит открытый текст: по дампу meta/таблиц нельзя восстановить секрет.
const cipher: SecretCipher = {
  encrypt: (plain) => `enc:${Buffer.from(plain, "utf8").toString("base64")}`,
  decrypt: (value) =>
    value.startsWith("enc:") ? Buffer.from(value.slice(4), "base64").toString("utf8") : ""
};

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

interface SetupOptions {
  owner?: string;
  configured?: boolean;
}

function setup(opts: SetupOptions = {}) {
  const db = openDb(":memory:");
  if (opts.configured !== false) {
    setMeta(db, K.provider, "personal");
    setMeta(db, K.username, USERNAME);
    setMeta(db, K.token, cipher.encrypt(TOKEN));
  }
  if (opts.owner) setMeta(db, K.owner, opts.owner);
  return db;
}

function start(db: Db, opts: { name?: unknown; platform?: unknown; now?: number } = {}) {
  const now = opts.now ?? NOW;
  const created = createDeviceLinkRequest(
    db,
    opts.name === undefined ? "Мой компьютер" : opts.name,
    opts.platform === undefined ? "windows" : opts.platform,
    { secretCipher: cipher, now }
  );
  const startParam = new URL(created.url).searchParams.get("start") ?? "";
  const code = startParam.startsWith(DEVICE_LINK_START_PREFIX)
    ? startParam.slice(DEVICE_LINK_START_PREFIX.length)
    : "";
  return { created, code };
}

function linkDevice(
  db: Db,
  opts: { userId: number; name?: string; platform?: string; username?: string; now?: number } = { userId: 42 }
) {
  const now = opts.now ?? NOW;
  const { created, code } = start(db, { name: opts.name ?? "Пульт", platform: opts.platform ?? "windows", now });
  const inspected = inspectDeviceLinkCode(db, code, now);
  if (inspected.status !== "pending") throw new Error(`Неожиданный статус кода: ${inspected.status}`);
  const confirmed = confirmDeviceLink(
    db,
    inspected.requestId,
    opts.userId,
    { username: opts.username ?? "alice_kz", firstName: "Алиса" },
    now
  );
  if (!confirmed.ok) throw new Error(`Не удалось подтвердить: ${confirmed.reason}`);
  const polled = pollDeviceLink(db, created.requestId, created.pollToken, now);
  if (polled.status !== "linked") throw new Error(`Не удалось привязать: ${polled.status}`);
  return { ...polled, created, code };
}

describe("Привязка устройства: создание заявки", () => {
  it("создаёт одноразовую ссылку и хранит только SHA-256 хеши кода и poll-токена", () => {
    const db = setup();
    const { created, code } = start(db, { name: "  Рабочий   ПК ", platform: "win32" });

    expect(created.requestId).toMatch(DEVICE_REQUEST_ID_RE);
    expect(created.pollToken).toMatch(DEVICE_TOKEN_RE);
    expect(code).toMatch(DEVICE_LINK_CODE_RE);
    expect(created.expiresAt).toBe(NOW + TELEGRAM_DEVICE_LINK_TTL_MS);
    expect(created.url).toBe(`https://t.me/${USERNAME}?start=dl_${code}`);

    const row = db.prepare("SELECT * FROM device_link_requests").get() as Record<string, unknown>;
    expect(row.id).toBe(created.requestId);
    expect(row.code_hash).toBe(sha256(code));
    expect(row.poll_hash).toBe(sha256(created.pollToken));
    expect(row.device_name).toBe("Рабочий ПК");
    expect(row.platform).toBe("windows");
    expect(row.status).toBe("pending");
    const dump = JSON.stringify(row);
    expect(dump).not.toContain(code);
    expect(dump).not.toContain(created.pollToken);
  });

  it("требует настроенного персонального бота и корректного имени", () => {
    const disabled = setup({ configured: false });
    expect(() => start(disabled)).toThrowError(DeviceAuthError);
    try {
      start(disabled);
    } catch (err) {
      expect(err).toBeInstanceOf(DeviceAuthError);
      expect((err as DeviceAuthError).status).toBe(409);
      expect((err as DeviceAuthError).message).toContain("персонального бота");
    }

    const broken = setup();
    setMeta(broken, K.token, "not-a-ciphertext");
    expect(() => start(broken)).toThrowError(/персонального бота/);

    const db = setup();
    for (const name of ["", "   ", "a".repeat(65), "строка\nс переводом", 42]) {
      expect(() => start(db, { name })).toThrowError(DeviceAuthError);
      try {
        start(db, { name });
      } catch (err) {
        expect((err as DeviceAuthError).status).toBe(400);
      }
    }
  });

  it("при создании новой заявки удаляет истёкшие", () => {
    const db = setup();
    const first = start(db, { now: NOW });
    start(db, { name: "Второй", now: NOW + TELEGRAM_DEVICE_LINK_TTL_MS + 1 });
    const ids = (db.prepare("SELECT id FROM device_link_requests").all() as { id: string }[]).map((r) => r.id);
    expect(ids).toHaveLength(1);
    expect(ids[0]).not.toBe(first.created.requestId);
  });
});

describe("Привязка устройства: подтверждение в боте и опрос", () => {
  it("код из deep-link показывает имя/платформу и не раскрывает хеши", () => {
    const db = setup();
    const { created, code } = start(db, { name: "Ноутбук", platform: "darwin" });
    const inspected = inspectDeviceLinkCode(db, code, NOW);
    expect(inspected).toEqual({
      status: "pending",
      requestId: created.requestId,
      deviceName: "Ноутбук",
      platform: "macos",
      expiresAt: created.expiresAt
    });
    expect(inspectDeviceLinkCode(db, "short", NOW)).toEqual({ status: "missing" });
    expect(inspectDeviceLinkCode(db, "A".repeat(32), NOW)).toEqual({ status: "missing" });
  });

  it("до подтверждения poll возвращает pending, неверный poll-токен — 403", () => {
    const db = setup();
    const { created } = start(db);

    expect(pollDeviceLink(db, created.requestId, created.pollToken, NOW)).toEqual({ status: "pending" });

    const wrong = `${"A".repeat(43)}`;
    let error: unknown;
    try {
      pollDeviceLink(db, created.requestId, wrong, NOW);
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(DeviceAuthError);
    expect((error as DeviceAuthError).status).toBe(403);
    // Заявка остаётся доступной с правильным токеном.
    expect(pollDeviceLink(db, created.requestId, created.pollToken, NOW)).toEqual({ status: "pending" });
    expect(() => pollDeviceLink(db, "bad", created.pollToken, NOW)).toThrowError(DeviceAuthError);
    try {
      pollDeviceLink(db, created.requestId, "bad", NOW);
    } catch (err) {
      expect((err as DeviceAuthError).status).toBe(400);
    }
  });

  it("после подтверждения выдаёт device-токен один раз и хранит только его хеш", () => {
    const db = setup();
    const { created, code } = start(db, { name: "Домашний ПК", platform: "windows" });
    const inspected = inspectDeviceLinkCode(db, code, NOW);
    expect(inspected.status).toBe("pending");
    if (inspected.status !== "pending") return;

    const confirmed = confirmDeviceLink(db, inspected.requestId, 42, { username: "alice", firstName: "Алиса" }, NOW);
    expect(confirmed).toEqual({ ok: true, deviceName: "Домашний ПК", platform: "windows" });
    // Повторное подтверждение и осмотр уже обработанной заявки.
    expect(confirmDeviceLink(db, inspected.requestId, 42, {}, NOW)).toEqual({ ok: false, reason: "processed" });
    expect(inspectDeviceLinkCode(db, code, NOW)).toEqual({ status: "processed" });

    const result = pollDeviceLink(db, created.requestId, created.pollToken, NOW);
    expect(result.status).toBe("linked");
    if (result.status !== "linked") return;
    expect(result.deviceToken).toMatch(DEVICE_TOKEN_RE);
    expect(result.device.id).toMatch(DEVICE_ID_RE);
    expect(result.device).toMatchObject({
      name: "Домашний ПК",
      platform: "windows",
      telegramUserId: "42",
      createdAt: NOW,
      lastSeenAt: NOW,
      lastSyncAt: null
    });
    expect(result.account).toEqual({ name: "Алиса", username: "alice" });

    const deviceRow = db.prepare("SELECT * FROM devices WHERE id = ?").get(result.device.id) as Record<string, unknown>;
    expect(deviceRow.token_hash).toBe(sha256(result.deviceToken));
    expect(JSON.stringify(deviceRow)).not.toContain(result.deviceToken);
    expect(db.prepare("SELECT COUNT(*) AS n FROM device_link_requests").get()).toEqual({ n: 0 });

    // Токен нельзя обменять повторно: заявка удалена.
    expect(pollDeviceLink(db, created.requestId, created.pollToken, NOW)).toEqual({ status: "expired" });

    const resolved = resolveDeviceByToken(db, result.deviceToken, NOW + 500);
    expect(resolved).toMatchObject({ id: result.device.id, telegramUserId: "42", lastSeenAt: NOW + 500 });
    // Более раннее время не откатывает last_seen_at.
    expect(resolveDeviceByToken(db, result.deviceToken, NOW - 100)?.lastSeenAt).toBe(NOW + 500);
    expect(resolveDeviceByToken(db, "x".repeat(43), NOW)).toBeNull();
    expect(resolveDeviceByToken(db, 123 as unknown as string, NOW)).toBeNull();
  });

  it("отклонение в боте даёт denied, а после истечения срока — expired", () => {
    const db = setup();
    const deniedStart = start(db, { name: "Чужой ПК" });
    const inspected = inspectDeviceLinkCode(db, deniedStart.code, NOW);
    expect(inspected.status).toBe("pending");
    if (inspected.status !== "pending") return;
    expect(denyDeviceLink(db, inspected.requestId, 43, { username: "bob" }, NOW)).toEqual({
      ok: true,
      deviceName: "Чужой ПК",
      platform: "windows"
    });
    expect(pollDeviceLink(db, deniedStart.created.requestId, deniedStart.created.pollToken, NOW)).toEqual({
      status: "denied"
    });
    expect(pollDeviceLink(db, deniedStart.created.requestId, deniedStart.created.pollToken, NOW)).toEqual({
      status: "expired"
    });
    expect(confirmDeviceLink(db, deniedStart.created.requestId, 43, {}, NOW)).toEqual({ ok: false, reason: "missing" });

    const expiredStart = start(db, { name: "Старый ПК" });
    const expiredAt = expiredStart.created.expiresAt;
    expect(inspectDeviceLinkCode(db, expiredStart.code, expiredAt)).toEqual({ status: "expired" });
    expect(pollDeviceLink(db, expiredStart.created.requestId, expiredStart.created.pollToken, expiredAt)).toEqual({
      status: "expired"
    });
    expect(confirmDeviceLink(db, expiredStart.created.requestId, 43, {}, NOW)).toEqual({ ok: false, reason: "missing" });

    const confirmExpired = start(db, { name: "Просроченный" });
    const row = inspectDeviceLinkCode(db, confirmExpired.code, NOW);
    expect(row.status).toBe("pending");
    if (row.status !== "pending") return;
    expect(confirmDeviceLink(db, row.requestId, 43, {}, expiredAt)).toEqual({ ok: false, reason: "expired" });
    expect(pollDeviceLink(db, confirmExpired.created.requestId, confirmExpired.created.pollToken, NOW)).toEqual({
      status: "expired"
    });
  });

  it("отклоняет некорректные id/пользователя и не создаёт устройство без подтверждения", () => {
    const db = setup();
    const { created, code } = start(db);
    const inspected = inspectDeviceLinkCode(db, code, NOW);
    if (inspected.status !== "pending") return;

    expect(confirmDeviceLink(db, "bad", 42, {}, NOW)).toEqual({ ok: false, reason: "missing" });
    expect(confirmDeviceLink(db, inspected.requestId, 0, {}, NOW)).toEqual({ ok: false, reason: "missing" });
    expect(confirmDeviceLink(db, inspected.requestId, "abc", {}, NOW)).toEqual({ ok: false, reason: "missing" });
    expect(denyDeviceLink(db, "bad", 42, {}, NOW)).toEqual({ ok: false, reason: "missing" });
    expect(denyDeviceLink(db, inspected.requestId, -1, {}, NOW)).toEqual({ ok: false, reason: "missing" });
    expect(db.prepare("SELECT COUNT(*) AS n FROM devices").get()).toEqual({ n: 0 });
    // Ошибочные попытки не сжигают заявку.
    expect(pollDeviceLink(db, created.requestId, created.pollToken, NOW)).toEqual({ status: "pending" });
  });
});

describe("Привязка устройства: список, изоляция и отзыв", () => {
  it("каждый пользователь видит и отзывает только свои устройства", () => {
    const db = setup({ owner: "42" });
    const first = linkDevice(db, { userId: 42, name: "ПК Алисы", username: "alice" });
    const second = linkDevice(db, { userId: 43, name: "ПК Боба", username: "bob" });

    expect(listDevices(db).map((d) => d.id)).toEqual([first.device.id]);
    expect(listDevices(db, "default").map((d) => d.id)).toEqual([first.device.id]);
    expect(listDevices(db, "42").map((d) => d.id)).toEqual([first.device.id]);
    expect(listDevices(db, "43").map((d) => d.id)).toEqual([second.device.id]);
    expect(listDevices(db, "44")).toEqual([]);

    expect(revokeDevice(db, first.device.id, "43")).toBe(false);
    expect(revokeDevice(db, second.device.id, "42")).toBe(false);
    expect(revokeDevice(db, "bad", "43")).toBe(false);
    expect(listDevices(db, "43")).toHaveLength(1);

    expect(revokeDevice(db, second.device.id, "43")).toBe(true);
    expect(listDevices(db, "43")).toEqual([]);
    expect(resolveDeviceByToken(db, second.deviceToken, NOW)).toBeNull();
    expect(resolveDeviceByToken(db, first.deviceToken, NOW)?.id).toBe(first.device.id);
  });

  it("владелец по умолчанию без telegram.owner не видит чужие устройства", () => {
    const db = setup();
    const linked = linkDevice(db, { userId: 42 });
    expect(listDevices(db)).toEqual([]);
    expect(revokeDevice(db, linked.device.id, "default")).toBe(false);
    expect(listDevices(db, "42").map((d) => d.id)).toEqual([linked.device.id]);
  });

  it("touchDeviceSync двигает last_seen_at и last_sync_at только вперёд", () => {
    const db = setup();
    const linked = linkDevice(db, { userId: 42 });
    touchDeviceSync(db, linked.device.id, NOW + 1000);
    let [device] = listDevices(db, "42");
    expect(device.lastSeenAt).toBe(NOW + 1000);
    expect(device.lastSyncAt).toBe(NOW + 1000);

    touchDeviceSync(db, linked.device.id, NOW + 500);
    [device] = listDevices(db, "42");
    expect(device.lastSeenAt).toBe(NOW + 1000);
    expect(device.lastSyncAt).toBe(NOW + 1000);

    touchDeviceSync(db, linked.device.id, NOW + 2000);
    [device] = listDevices(db, "42");
    expect(device.lastSeenAt).toBe(NOW + 2000);
    expect(device.lastSyncAt).toBe(NOW + 2000);
  });

  it("после подтверждения другим пользователем аккаунт определяется по его профилю", () => {
    const db = setup();
    const linked = linkDevice(db, { userId: 77, username: "carol", name: "Пульт Кэрол" });
    expect(linked.account).toEqual({ name: "Алиса", username: "carol" });
    expect(getMeta(db, K.owner)).toBeNull();
  });
});

describe("Подключение по коду из бота: device_pair_codes", () => {
  function pairCodes(db: Db) {
    return db.prepare("SELECT * FROM device_pair_codes").all() as {
      id: string;
      code_hash: string;
      telegram_user_id: string;
      created_at: number;
      expires_at: number;
    }[];
  }

  it("создаёт код формата XXXX-XXXX, хранит только его SHA-256 и выдаёт TTL 10 минут", () => {
    const db = setup();
    const created = createDevicePairCode(db, "42", NOW);
    expect(created.code).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    expect(created.code.replace("-", "")).toMatch(DEVICE_PAIR_CODE_RE);
    expect(created.expiresAt).toBe(NOW + TELEGRAM_DEVICE_PAIR_TTL_MS);

    const rows = pairCodes(db);
    expect(rows).toHaveLength(1);
    expect(rows[0].code_hash).toBe(sha256(created.code.replace("-", "")));
    expect(rows[0].telegram_user_id).toBe("42");
    expect(rows[0].created_at).toBe(NOW);
    expect(rows[0].expires_at).toBe(created.expiresAt);
    expect(JSON.stringify(rows)).not.toContain(created.code.replace("-", ""));
    expect(JSON.stringify(rows)).not.toContain(created.code);
  });

  it("отклоняет некорректного пользователя и убирает истёкшие коды при создании нового", () => {
    const db = setup();
    for (const bad of ["", "0", "abc", "1".repeat(17), "-1", null, undefined]) {
      expect(() => createDevicePairCode(db, bad, NOW)).toThrowError(DeviceAuthError);
      try {
        createDevicePairCode(db, bad, NOW);
      } catch (err) {
        expect((err as DeviceAuthError).status).toBe(400);
      }
    }
    expect(pairCodes(db)).toHaveLength(0);

    const first = createDevicePairCode(db, "42", NOW);
    createDevicePairCode(db, "43", NOW + 1);
    expect(pairCodes(db)).toHaveLength(2);

    // В момент NOW + TTL код пользователя 42 уже истёк (expires_at <= now) и удаляется.
    const at = NOW + TELEGRAM_DEVICE_PAIR_TTL_MS;
    createDevicePairCode(db, "44", at);
    const rows = pairCodes(db);
    expect(rows.map((r) => r.telegram_user_id).sort()).toEqual(["43", "44"]);
    expect(rows.find((r) => r.telegram_user_id === "44")?.expires_at).toBe(at + TELEGRAM_DEVICE_PAIR_TTL_MS);
    expect(JSON.stringify(rows)).not.toContain(sha256(first.code.replace("-", "")));
  });

  it("новый код пользователя заменяет прежний и сжигает его", () => {
    const db = setup();
    const old = createDevicePairCode(db, "42", NOW);
    const fresh = createDevicePairCode(db, "42", NOW + 1000);
    expect(fresh.code).not.toBe(old.code);
    expect(pairCodes(db)).toHaveLength(1);

    expect(() => exchangeDevicePairCode(db, old.code, "ПК", "windows", NOW + 2000)).toThrowError(
      /Код не найден или уже использован/
    );
    const linked = exchangeDevicePairCode(db, fresh.code, "ПК", "windows", NOW + 2000);
    expect(linked.status).toBe("linked");
    expect(pairCodes(db)).toHaveLength(0);
  });

  it("обменивает код на device-токен, принимает нижний регистр и пробелы, хранит только хеш токена", () => {
    const db = setup();
    ensureUserProfile(db, "42", { username: "alice_kz", firstName: "Алиса" }, NOW);
    const created = createDevicePairCode(db, "42", NOW);
    const raw = created.code.replace("-", " ");
    const linked = exchangeDevicePairCode(db, `  ${raw.toLowerCase()}  `, "  Домашний   ПК ", "win32", NOW + 500);

    expect(linked.status).toBe("linked");
    expect(linked.deviceToken).toMatch(DEVICE_TOKEN_RE);
    expect(linked.device.id).toMatch(DEVICE_ID_RE);
    expect(linked.device).toMatchObject({
      name: "Домашний ПК",
      platform: "windows",
      telegramUserId: "42",
      createdAt: NOW + 500,
      lastSeenAt: NOW + 500,
      lastSyncAt: null
    });
    expect(linked.account).toEqual({ name: "Алиса", username: "alice_kz" });

    const deviceRow = db.prepare("SELECT * FROM devices WHERE id = ?").get(linked.device.id) as Record<string, unknown>;
    expect(deviceRow.token_hash).toBe(sha256(linked.deviceToken));
    expect(JSON.stringify(deviceRow)).not.toContain(linked.deviceToken);
    expect(pairCodes(db)).toHaveLength(0);

    // Код одноразовый, токен рабочий.
    expect(() => exchangeDevicePairCode(db, created.code, "Ещё ПК", "windows", NOW + 600)).toThrowError(
      /Код не найден или уже использован/
    );
    expect(resolveDeviceByToken(db, linked.deviceToken, NOW + 600)?.id).toBe(linked.device.id);
    expect(db.prepare("SELECT COUNT(*) AS n FROM devices").get()).toEqual({ n: 1 });
  });

  it("берёт имя и платформу по умолчанию, а аккаунт — из профиля или подставляет Telegram", () => {
    const db = setup();
    const first = createDevicePairCode(db, "42", NOW);
    const anonymous = exchangeDevicePairCode(db, first.code, undefined, undefined, NOW);
    expect(anonymous.device).toMatchObject({ name: "Устройство SWEEP", platform: "other", telegramUserId: "42" });
    expect(anonymous.account).toEqual({ name: "Telegram", username: null });

    ensureUserProfile(db, "43", { username: "bob_kz" }, NOW);
    const second = createDevicePairCode(db, "43", NOW);
    const byPlatform = exchangeDevicePairCode(db, second.code, undefined, "darwin", NOW);
    expect(byPlatform.device).toMatchObject({ name: "Компьютер macOS", platform: "macos", telegramUserId: "43" });
    expect(byPlatform.account).toEqual({ name: "@bob_kz", username: "bob_kz" });
    expect(resolveDeviceByToken(db, anonymous.deviceToken, NOW)?.id).toBe(anonymous.device.id);
  });

  it("возвращает 400 на неверный код/имя, 404 на неизвестный код и 410 на истёкший", () => {
    const db = setup();
    const created = createDevicePairCode(db, "42", NOW);

    for (const badCode of ["", "short", "ABCD-EFG0", "ABCD-EFG", "ABCD-EFGHI", 42, null]) {
      expect(() => exchangeDevicePairCode(db, badCode, "ПК", "windows", NOW)).toThrowError(DeviceAuthError);
      try {
        exchangeDevicePairCode(db, badCode, "ПК", "windows", NOW);
      } catch (err) {
        expect((err as DeviceAuthError).status).toBe(400);
      }
    }
    for (const badName of ["", "   ", 42, "a".repeat(65), "строка\nс переводом", "[object Object]"]) {
      expect(() => exchangeDevicePairCode(db, created.code, badName, "windows", NOW)).toThrowError(DeviceAuthError);
      try {
        exchangeDevicePairCode(db, created.code, badName, "windows", NOW);
      } catch (err) {
        expect((err as DeviceAuthError).status).toBe(400);
      }
    }
    // Ошибочные попытки не сжигают код.
    expect(pairCodes(db)).toHaveLength(1);

    const unknown = "ZZZZ-ZZZZ";
    expect(() => exchangeDevicePairCode(db, unknown, "ПК", "windows", NOW)).toThrowError(DeviceAuthError);
    try {
      exchangeDevicePairCode(db, unknown, "ПК", "windows", NOW);
    } catch (err) {
      expect((err as DeviceAuthError).status).toBe(404);
    }

    const expiresAt = NOW + TELEGRAM_DEVICE_PAIR_TTL_MS;
    let expiredError: unknown;
    try {
      exchangeDevicePairCode(db, created.code, "ПК", "windows", expiresAt);
    } catch (err) {
      expiredError = err;
    }
    expect(expiredError).toBeInstanceOf(DeviceAuthError);
    expect((expiredError as DeviceAuthError).status).toBe(410);
    expect((expiredError as DeviceAuthError).message).toMatch(/истёк/);
    expect(pairCodes(db)).toHaveLength(0);
    expect(db.prepare("SELECT COUNT(*) AS n FROM devices").get()).toEqual({ n: 0 });
    // Повторный обмен истёкшего кода уже не 410, а 404.
    try {
      exchangeDevicePairCode(db, created.code, "ПК", "windows", expiresAt + 1);
    } catch (err) {
      expect((err as DeviceAuthError).status).toBe(404);
    }
  });

  it("сжигает все коды после успешного обмена и не зависит от привязки владельца", () => {
    const db = setup({ owner: "42" });
    const stale = createDevicePairCode(db, "42", NOW);
    const fresh = createDevicePairCode(db, "42", NOW + 10);
    expect(stale.code).not.toBe(fresh.code);
    const linked = exchangeDevicePairCode(db, fresh.code, "ПК владельца", "windows", NOW + 100);

    expect(linked.device.telegramUserId).toBe("42");
    expect(listDevices(db).map((d) => d.id)).toEqual([linked.device.id]);
    expect(pairCodes(db)).toHaveLength(0);
    expect(() => exchangeDevicePairCode(db, stale.code, "ПК", "windows", NOW + 200)).toThrowError(/не найден/);
  });
});
