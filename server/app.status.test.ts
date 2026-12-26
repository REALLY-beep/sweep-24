import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import rootPkg from "../package.json";
import type { AccessStateDTO, DiagnosticsDTO, WebUpdateStatusDTO } from "../shared/types";
import { buildApp } from "./app";
import { openDb, type Db } from "./db";

const RELEASE = {
  tag_name: "v0.6.0",
  name: "SWEEP (24) v0.6.0",
  body: "- обновления",
  html_url: "https://github.com/REALLY-beep/sweep-24/releases/tag/v0.6.0",
  published_at: "2026-12-19T10:00:00Z",
  draft: false,
  prerelease: false,
  assets: [
    {
      name: "SWEEP-24-0.6.0-win32-x64.zip",
      browser_download_url: "https://github.com/REALLY-beep/sweep-24/releases/download/v0.6.0/SWEEP-24-0.6.0-win32-x64.zip",
      size: 1000,
      digest: `sha256:${"c".repeat(64)}`
    },
    {
      name: "SWEEP-24-0.6.0-win32-x64.zip.sha256",
      browser_download_url:
        "https://github.com/REALLY-beep/sweep-24/releases/download/v0.6.0/SWEEP-24-0.6.0-win32-x64.zip.sha256",
      size: 80
    }
  ]
};

function fakeFetch(counter: { calls: number }, body: unknown = RELEASE, status = 200) {
  return async () => {
    counter.calls++;
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  };
}

const apps: { app: FastifyInstance; db: Db }[] = [];
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = ["TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID", "TELEGRAM_ALLOW_DEMO"];

async function makeApp(
  opts: {
    version?: string;
    channel?: Parameters<typeof buildApp>[0]["channel"];
    accessLevel?: Parameters<typeof buildApp>[0]["accessLevel"];
    now?: () => number;
    startedAt?: number;
    updateFetchImpl?: Parameters<typeof buildApp>[0]["updateFetchImpl"];
  } = {}
) {
  const db = openDb(":memory:");
  const app = buildApp({ db, mode: "demo", ...opts });
  await app.ready();
  apps.push({ app, db });
  return app;
}

afterEach(async () => {
  while (apps.length > 0) {
    const entry = apps.pop()!;
    await entry.app.close();
    entry.db.close();
  }
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

for (const key of ENV_KEYS) {
  savedEnv[key] = process.env[key];
  delete process.env[key];
}

describe("API статуса работы", () => {
  it("GET /api/diagnostics возвращает диагностику с версией, режимом и отчётом", async () => {
    const now = 1_800_000_000_000;
    const app = await makeApp({ version: "0.5.0", now: () => now, startedAt: now - 10_000 });
    const res = await app.inject({ method: "GET", url: "/api/diagnostics" });
    expect(res.statusCode).toBe(200);
    const body = res.json() as DiagnosticsDTO;
    expect(body.version).toBe("0.5.0");
    expect(body.mode).toBe("demo");
    expect(body.channel).toBe("public");
    expect(body.access.level).toBe("beta");
    expect(body.access.label).toBe("РЕЛИЗ");
    expect(body.access.version).toBe("0.5.0");
    expect(body.checkedAt).toBe(now);
    expect(body.status).toBe("ok");
    expect(body.ok).toBe(true);
    expect(body.checks.length).toBeGreaterThanOrEqual(7);
    expect(body.checks.find((c) => c.id === "database")?.status).toBe("ok");
    expect(body.checks.find((c) => c.id === "access")?.summary).toBe("РЕЛИЗ · ПУБЛИЧНАЯ СБОРКА");
    expect(body.report).toContain("SWEEP (24) — статус работы");
    expect(body.report).toContain("Версия: 0.5.0");
    expect(body.report).toContain("Канал сборки: public (ПУБЛИЧНАЯ СБОРКА)");
  });

  it("GET /api/access по умолчанию возвращает публичный релиз и открытые реализованные возможности", async () => {
    const app = await makeApp();
    const res = await app.inject({ method: "GET", url: "/api/access" });
    expect(res.statusCode).toBe(200);
    const body = res.json() as AccessStateDTO;
    expect(body).toMatchObject({
      level: "beta",
      label: "РЕЛИЗ",
      title: "Релиз 1.0",
      beta: true,
      channel: rootPkg.channel ?? "public",
      version: rootPkg.version
    });
    expect(body.capabilities).toHaveLength(17);
    expect(body.capabilities.filter((c) => c.enabled)).toHaveLength(14);
    expect(body.capabilities.filter((c) => c.stage === "planned").every((c) => !c.enabled)).toBe(true);
  });

  it("GET /api/access и диагностика показывают переданные режим, канал и версию", async () => {
    const now = 1_800_000_000_000;
    const app = await makeApp({
      version: "0.6.0",
      channel: "personal",
      accessLevel: "pro",
      now: () => now,
      startedAt: now - 5_000
    });
    const accessRes = await app.inject({ method: "GET", url: "/api/access" });
    expect(accessRes.statusCode).toBe(200);
    const access = accessRes.json() as AccessStateDTO;
    expect(access).toMatchObject({
      level: "pro",
      label: "PRO",
      beta: false,
      channel: "personal",
      channelLabel: "ЛИЧНАЯ СБОРКА",
      version: "0.6.0"
    });
    expect(access.capabilities.filter((c) => c.enabled)).toHaveLength(14);
    expect(access.capabilities.find((c) => c.id === "cloud.monitoring")?.enabled).toBe(false);

    const diagRes = await app.inject({ method: "GET", url: "/api/diagnostics" });
    expect(diagRes.statusCode).toBe(200);
    const diag = diagRes.json() as DiagnosticsDTO;
    expect(diag.channel).toBe("personal");
    expect(diag.access.level).toBe("pro");
    expect(diag.access.channelLabel).toBe("ЛИЧНАЯ СБОРКА");
    expect(diag.version).toBe("0.6.0");
    expect(diag.checks.find((c) => c.id === "access")?.summary).toBe("PRO · ЛИЧНАЯ СБОРКА");
    expect(diag.report).toContain("Версия: 0.6.0");
    expect(diag.report).toContain("Канал сборки: personal (ЛИЧНАЯ СБОРКА)");
    expect(diag.report).toContain("Доступ: PRO — Расширенный доступ.");
  });

  it("GET /api/diagnostics не принимает параметры и не делает сетевых запросов", async () => {
    const counter = { calls: 0 };
    const app = await makeApp({ version: "0.5.0", updateFetchImpl: fakeFetch(counter) });
    const res = await app.inject({ method: "GET", url: "/api/diagnostics?foo=bar" });
    expect(res.statusCode).toBe(200);
    expect(counter.calls).toBe(0);
  });

  it("GET /api/updates сообщает о доступном релизе и кэширует ответ", async () => {
    let clock = 1_000_000;
    const counter = { calls: 0 };
    const app = await makeApp({ version: "0.5.0", now: () => clock, updateFetchImpl: fakeFetch(counter) });

    const first = await app.inject({ method: "GET", url: "/api/updates" });
    expect(first.statusCode).toBe(200);
    const body = first.json() as WebUpdateStatusDTO;
    expect(body).toMatchObject({
      currentVersion: "0.5.0",
      latestVersion: "0.6.0",
      updateAvailable: true,
      releaseUrl: "https://github.com/REALLY-beep/sweep-24/releases/tag/v0.6.0",
      releaseNotes: "- обновления",
      error: null,
      canInstall: false,
      source: "github",
      checkedAt: clock
    });
    expect(counter.calls).toBe(1);

    // Повторная принудительная проверка сразу после первой не чаще интервала 10 с
    const tooSoon = await app.inject({ method: "GET", url: "/api/updates?refresh=1" });
    expect(tooSoon.json()).toMatchObject({ source: "cache", checkedAt: 1_000_000 });
    expect(counter.calls).toBe(1);

    clock += 60_000;
    const second = await app.inject({ method: "GET", url: "/api/updates" });
    expect(second.json()).toMatchObject({ source: "cache", checkedAt: 1_000_000, canInstall: false });
    expect(counter.calls).toBe(1);

    clock += 11_000;
    const forced = await app.inject({ method: "GET", url: "/api/updates?refresh=true" });
    expect(forced.json()).toMatchObject({ source: "github", checkedAt: clock });
    expect(counter.calls).toBe(2);
  });

  it("GET /api/updates при версии новее или равной последнему релизу не предлагает обновление", async () => {
    const counter = { calls: 0 };
    const app = await makeApp({ version: "0.6.0", now: () => 1_000_000, updateFetchImpl: fakeFetch(counter) });
    const res = await app.inject({ method: "GET", url: "/api/updates" });
    const body = res.json() as WebUpdateStatusDTO;
    expect(body.currentVersion).toBe("0.6.0");
    expect(body.latestVersion).toBe("0.6.0");
    expect(body.updateAvailable).toBe(false);
    expect(body.canInstall).toBe(false);
    expect(body.error).toBeNull();
  });

  it("GET /api/updates при ошибке GitHub отдаёт понятную ошибку без 500", async () => {
    const counter = { calls: 0 };
    const app = await makeApp({
      version: "0.5.0",
      now: () => 1_000_000,
      updateFetchImpl: fakeFetch(counter, { message: "rate limited" }, 429)
    });
    const res = await app.inject({ method: "GET", url: "/api/updates" });
    expect(res.statusCode).toBe(200);
    const body = res.json() as WebUpdateStatusDTO;
    expect(body.source).toBe("none");
    expect(body.latestVersion).toBeNull();
    expect(body.updateAvailable).toBe(false);
    expect(body.error).toMatch(/ограничил число проверок/);
  });

  it("GET /api/updates проверяет параметр refresh и не раскрывает методы установки", async () => {
    const counter = { calls: 0 };
    const app = await makeApp({ version: "0.5.0", updateFetchImpl: fakeFetch(counter) });
    for (const bad of ["?refresh=maybe", "?refresh=2"]) {
      const res = await app.inject({ method: "GET", url: `/api/updates${bad}` });
      expect(res.statusCode, bad).toBe(400);
    }
    const dup = await app.inject({ method: "GET", url: "/api/updates?refresh=1&refresh=1" });
    expect(dup.statusCode).toBe(400);
    expect(counter.calls).toBe(0);

    for (const [method, url] of [
      ["POST", "/api/updates"],
      ["POST", "/api/updates/apply"],
      ["POST", "/api/updates/download"],
      ["POST", "/api/updates/install"],
      ["POST", "/api/diagnostics/apply"],
      ["POST", "/api/access"],
      ["DELETE", "/api/access"]
    ] as const) {
      const res = await app.inject({ method, url });
      expect(res.statusCode, `${method} ${url}`).toBe(404);
    }
  });
});
