import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "./app";
import { getMeta, openDb, setMeta, type Db } from "./db";
import { TELEGRAM_META } from "../shared/telegram";
import type { SecretCipher } from "./services/telegramConnection";
import { activateSubscription } from "./services/subscriptions";
import type { FastModeDTO } from "../shared/types";

const NOW = 1_800_000_000_000;
const TOKEN_FIXTURE = `0:${"fake-test-".repeat(2)}`;
const CIPHER_FIXTURE = "test-ciphertext";
const cipher: SecretCipher = {
  encrypt: () => CIPHER_FIXTURE,
  decrypt: (value) => value === CIPHER_FIXTURE ? TOKEN_FIXTURE : ""
};

function signInitData(userId: number): string {
  const fields: Record<string, string> = {
    auth_date: String(Math.floor(NOW / 1000)),
    query_id: "AAE-test",
    user: JSON.stringify({ id: userId, first_name: "Test" })
  };
  const data = Object.keys(fields).sort().map((key) => `${key}=${fields[key]}`).join("\n");
  const secret = createHmac("sha256", "WebAppData").update(TOKEN_FIXTURE).digest();
  const hash = createHmac("sha256", secret).update(data).digest("hex");
  return Object.entries(fields)
    .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
    .concat(`hash=${hash}`)
    .join("&");
}

async function makeSecureApp(
  onFastModeChanged?: () => void | Promise<void>,
  opts: { paid?: boolean } = {}
) {
  const db = openDb(":memory:");
  setMeta(db, TELEGRAM_META.provider, "personal");
  setMeta(db, TELEGRAM_META.token, CIPHER_FIXTURE);
  setMeta(db, TELEGRAM_META.owner, "101");
  setMeta(db, TELEGRAM_META.chat, "101");
  setMeta(db, TELEGRAM_META.mini, "https://console.example.test/panel");
  // По умолчанию владелец 101 (профиль default) — на платном тарифе.
  if (opts.paid !== false) activateSubscription(db, undefined, 30, { now: NOW - 1000 });
  const app = buildApp({
    db, mode: "olx", version: "0.8.7", secretCipher: cipher, now: () => NOW, onFastModeChanged
  });
  await app.ready();
  return { app, db };
}

const REMOTE = { remoteAddress: "192.0.2.10", headers: { host: "console.example.test" } };

let savedEnv: string | undefined;

beforeEach(() => {
  savedEnv = process.env.OLX_FAST_MODE;
  delete process.env.OLX_FAST_MODE;
});

afterEach(() => {
  if (savedEnv === undefined) delete process.env.OLX_FAST_MODE;
  else process.env.OLX_FAST_MODE = savedEnv;
});

async function makeApp(onFastModeChanged?: () => void | Promise<void>): Promise<{ app: FastifyInstance; db: Db }> {
  const db = openDb(":memory:");
  const app = buildApp({ db, mode: "demo", version: "0.8.7", onFastModeChanged });
  await app.ready();
  return { app, db };
}

describe("API fast-режима", () => {
  it("GET отдаёт состояние, PATCH валидирует тело", async () => {
    const { app, db } = await makeApp();
    try {
      const initial = await app.inject({ method: "GET", url: "/api/fast-mode" });
      expect(initial.statusCode).toBe(200);
      expect(initial.json()).toEqual({ enabled: false } satisfies FastModeDTO);

      const badBodies: unknown[] = [
        [1],
        {},
        { enabled: "true" },
        { enabled: 1 },
        { enabled: null },
        { enabled: true, extra: 1 },
        { on: true }
      ];
      for (const payload of badBodies) {
        const res = await app.inject({ method: "PATCH", url: "/api/fast-mode", payload: payload as object });
        expect(res.statusCode, JSON.stringify(payload)).toBe(400);
        expect((res.json() as { error: string }).error).toBeTruthy();
      }
      const notObject = await app.inject({
        method: "PATCH",
        url: "/api/fast-mode",
        headers: { "content-type": "application/json" },
        payload: JSON.stringify("yes")
      });
      expect(notObject.statusCode).toBe(400);
      expect((await app.inject({ method: "GET", url: "/api/fast-mode" })).json()).toEqual({ enabled: false });
    } finally {
      await app.close();
      db.close();
    }
  });

  it("PATCH включает и выключает fast-режим, сохраняет его и будит runtime", async () => {
    const changed = vi.fn();
    const { app, db } = await makeApp(changed);
    // Включаем платный тариф владельца: только на нём переключение fast-режима доступно.
    activateSubscription(db, undefined, 30, { now: NOW - 1000 });
    try {
      const on = await app.inject({ method: "PATCH", url: "/api/fast-mode", payload: { enabled: true } });
      expect(on.statusCode).toBe(200);
      expect(on.json()).toEqual({ enabled: true } satisfies FastModeDTO);
      expect(changed).toHaveBeenCalledTimes(1);
      expect((await app.inject({ method: "GET", url: "/api/fast-mode" })).json()).toEqual({ enabled: true });

      const off = await app.inject({ method: "PATCH", url: "/api/fast-mode", payload: { enabled: false } });
      expect(off.statusCode).toBe(200);
      expect(off.json()).toEqual({ enabled: false } satisfies FastModeDTO);
      expect(changed).toHaveBeenCalledTimes(2);
    } finally {
      await app.close();
      db.close();
    }
  });

  it("учитывает OLX_FAST_MODE, пока значение не сохранено явно", async () => {
    process.env.OLX_FAST_MODE = "1";
    const { app, db } = await makeApp();
    activateSubscription(db, undefined, 30, { now: NOW - 1000 });
    try {
      expect((await app.inject({ method: "GET", url: "/api/fast-mode" })).json()).toEqual({ enabled: true });
      const off = await app.inject({ method: "PATCH", url: "/api/fast-mode", payload: { enabled: false } });
      expect(off.json()).toEqual({ enabled: false });
      expect((await app.inject({ method: "GET", url: "/api/fast-mode" })).json()).toEqual({ enabled: false });
    } finally {
      await app.close();
      db.close();
    }
  });

  it("в режиме Telegram требует подписанный initData и отклоняет анонимный доступ к fast-режиму", async () => {
    const changed = vi.fn();
    const { app, db } = await makeSecureApp(changed);
    try {
      expect((await app.inject({ ...REMOTE, method: "GET", url: "/api/fast-mode" })).statusCode).toBe(401);
      expect((await app.inject({
        ...REMOTE, method: "PATCH", url: "/api/fast-mode", payload: { enabled: true }
      })).statusCode).toBe(401);
      expect((await app.inject({
        ...REMOTE,
        method: "PATCH",
        url: "/api/fast-mode",
        headers: { ...REMOTE.headers, "x-telegram-init-data": `${signInitData(101)}x` },
        payload: { enabled: true }
      })).statusCode).toBe(401);
      expect(getMeta(db, "fast_mode")).toBeNull();
      expect(changed).not.toHaveBeenCalled();

      const owner = { ...REMOTE.headers, "x-telegram-init-data": signInitData(101) };
      const initial = await app.inject({ ...REMOTE, url: "/api/fast-mode", headers: owner });
      expect(initial.statusCode).toBe(200);
      expect(initial.json()).toEqual({ enabled: false } satisfies FastModeDTO);
      const on = await app.inject({
        ...REMOTE, method: "PATCH", url: "/api/fast-mode", headers: owner, payload: { enabled: true }
      });
      expect(on.statusCode).toBe(200);
      expect(on.json()).toEqual({ enabled: true });
      expect(getMeta(db, "fast_mode")).toBe("1");
      expect(changed).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
      db.close();
    }
  });

  it("Mini App двух платных пользователей видит общий fast-режим, а локальный пульт переключает его без initData", async () => {
    const changed = vi.fn();
    const { app, db } = await makeSecureApp(changed);
    activateSubscription(db, "202", 30, { now: NOW - 1000 });
    try {
      const owner = { ...REMOTE.headers, "x-telegram-init-data": signInitData(101) };
      const friend = { ...REMOTE.headers, "x-telegram-init-data": signInitData(202) };
      const on = await app.inject({
        ...REMOTE, method: "PATCH", url: "/api/fast-mode", headers: owner, payload: { enabled: true }
      });
      expect(on.statusCode).toBe(200);
      const friendSees = await app.inject({ ...REMOTE, url: "/api/fast-mode", headers: friend });
      expect(friendSees.statusCode).toBe(200);
      expect(friendSees.json()).toEqual({ enabled: true });
      expect(String(friendSees.headers["x-sweep-session"])).toMatch(/^202\./);

      const off = await app.inject({
        ...REMOTE, method: "PATCH", url: "/api/fast-mode", headers: friend, payload: { enabled: false }
      });
      expect(off.statusCode).toBe(200);
      expect(off.json()).toEqual({ enabled: false });
      expect((await app.inject({ ...REMOTE, url: "/api/fast-mode", headers: owner })).json()).toEqual({ enabled: false });
      expect(changed).toHaveBeenCalledTimes(2);

      const local = await app.inject({
        remoteAddress: "127.0.0.1",
        headers: { host: "localhost:8790" },
        method: "PATCH",
        url: "/api/fast-mode",
        payload: { enabled: true }
      });
      expect(local.statusCode).toBe(200);
      expect(local.json()).toEqual({ enabled: true });
      expect(changed).toHaveBeenCalledTimes(3);
    } finally {
      await app.close();
      db.close();
    }
  });

  it("на бесплатном тарифе GET всегда false, а PATCH отвечает 402 и не меняет настройку", async () => {
    process.env.OLX_FAST_MODE = "1";
    const changed = vi.fn();
    const { app, db } = await makeApp(changed);
    try {
      // Сырая настройка включена переменной окружения, но без подписки не действует.
      expect((await app.inject({ method: "GET", url: "/api/fast-mode" })).json()).toEqual({ enabled: false });
      const denied = await app.inject({ method: "PATCH", url: "/api/fast-mode", payload: { enabled: true } });
      expect(denied.statusCode).toBe(402);
      expect(denied.json()).toEqual({ error: "Fast-режим доступен на платном тарифе" });
      expect(changed).not.toHaveBeenCalled();
      expect(getMeta(db, "fast_mode")).toBeNull();

      const deniedOff = await app.inject({ method: "PATCH", url: "/api/fast-mode", payload: { enabled: false } });
      expect(deniedOff.statusCode).toBe(402);
      expect(getMeta(db, "fast_mode")).toBeNull();

      // После активации подписки тот же PATCH проходит и сохраняет настройку.
      activateSubscription(db, undefined, 30, { now: NOW - 1000 });
      expect((await app.inject({ method: "GET", url: "/api/fast-mode" })).json()).toEqual({ enabled: true });
      const off = await app.inject({ method: "PATCH", url: "/api/fast-mode", payload: { enabled: false } });
      expect(off.statusCode).toBe(200);
      expect(off.json()).toEqual({ enabled: false });
      expect(changed).toHaveBeenCalledTimes(1);
      expect(getMeta(db, "fast_mode")).toBe("0");
    } finally {
      await app.close();
      db.close();
    }
  });

  it("в Telegram бесплатный пользователь не видит общий fast-режим включённым и получает 402 на переключение", async () => {
    const changed = vi.fn();
    const { app, db } = await makeSecureApp(changed);
    try {
      const owner = { ...REMOTE.headers, "x-telegram-init-data": signInitData(101) };
      const friend = { ...REMOTE.headers, "x-telegram-init-data": signInitData(202) };
      // Владелец на платном тарифе включает общую настройку fast-режима.
      const on = await app.inject({
        ...REMOTE, method: "PATCH", url: "/api/fast-mode", headers: owner, payload: { enabled: true }
      });
      expect(on.statusCode).toBe(200);
      expect(on.json()).toEqual({ enabled: true });

      // Друг 202 без подписки видит fast-режим выключенным и не может его менять.
      const friendGet = await app.inject({ ...REMOTE, url: "/api/fast-mode", headers: friend });
      expect(friendGet.statusCode).toBe(200);
      expect(friendGet.json()).toEqual({ enabled: false });
      const friendPatch = await app.inject({
        ...REMOTE, method: "PATCH", url: "/api/fast-mode", headers: friend, payload: { enabled: true }
      });
      expect(friendPatch.statusCode).toBe(402);
      expect(friendPatch.json()).toEqual({ error: "Fast-режим доступен на платном тарифе" });
      expect(changed).toHaveBeenCalledTimes(1);
      expect((await app.inject({ ...REMOTE, url: "/api/fast-mode", headers: owner })).json()).toEqual({ enabled: true });

      // После оплаты подписки другу доступен тот же общий fast-режим.
      activateSubscription(db, "202", 30, { now: NOW - 1000 });
      expect((await app.inject({ ...REMOTE, url: "/api/fast-mode", headers: friend })).json()).toEqual({ enabled: true });
      const friendOff = await app.inject({
        ...REMOTE, method: "PATCH", url: "/api/fast-mode", headers: friend, payload: { enabled: false }
      });
      expect(friendOff.statusCode).toBe(200);
      expect(friendOff.json()).toEqual({ enabled: false });
      expect(changed).toHaveBeenCalledTimes(2);
    } finally {
      await app.close();
      db.close();
    }
  });
});
