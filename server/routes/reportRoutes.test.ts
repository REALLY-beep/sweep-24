import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import type { HTTPMethods, InjectOptions } from "fastify";
import { buildApp } from "../app";
import { openDb, setMeta, type Db } from "../db";
import { TELEGRAM_META } from "../../shared/telegram";
import { LISTING_REPORT_LIMITS } from "../../shared/reports";
import type { SecretCipher } from "../services/telegramConnection";
import { ensureUserProfile } from "../services/profiles";
import { listAdminAudit } from "../services/admin";

const NOW = 1_800_000_000_000;
const OWNER = "101";
const TOKEN_FIXTURE = "0:fake-test-token";
const CIPHER_FIXTURE = "test-ciphertext";

const cipher: SecretCipher = {
  encrypt: () => CIPHER_FIXTURE,
  decrypt: (value) => (value === CIPHER_FIXTURE ? TOKEN_FIXTURE : "")
};

function signInitData(userId: number): string {
  const fields: Record<string, string> = {
    auth_date: String(Math.floor(NOW / 1000)),
    query_id: "AAE-test",
    user: JSON.stringify({ id: userId, first_name: "Test" })
  };
  const data = Object.keys(fields)
    .sort()
    .map((key) => `${key}=${fields[key]}`)
    .join("\n");
  const secret = createHmac("sha256", "WebAppData").update(TOKEN_FIXTURE).digest();
  const hash = createHmac("sha256", secret).update(data).digest("hex");
  return Object.entries(fields)
    .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
    .concat(`hash=${hash}`)
    .join("&");
}

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    try {
      await fn?.();
    } catch {
      // Закрытие стенда не должно маскировать ошибку теста.
    }
  }
});

function addListing(db: Db, id: string, title: string): void {
  db.prepare(
    `INSERT INTO listings (
       id, source, external_id, url, title, description, price, currency, city, category,
       condition, seller_name, posted_at, caught_at, latency_ms, valuation_json,
       favorite, status, is_repost, created_at
     ) VALUES (?, 'olx', ?, ?, ?, 'Описание', 250000, 'KZT', 'Алматы', 'phones',
               'good', 'Айгуль', ?, ?, 900000, '{}', 0, 'new', 0, ?)`
  ).run(
    id,
    id,
    `https://www.olx.kz/d/obyavlenie/${id}.html`,
    title,
    NOW - 3600000,
    NOW - 600000,
    NOW - 600000
  );
}

interface OwnerMessage {
  chat_id: string;
  text: string;
  reply_markup?: {
    inline_keyboard: { text: string; url?: string; web_app?: { url: string } }[][];
  };
}

function telegramStub(fail = false) {
  const sent: OwnerMessage[] = [];
  const fetchImpl = (async (_input: unknown, init?: RequestInit) => {
    if (fail) throw new Error("Telegram недоступен");
    sent.push(JSON.parse(String(init?.body ?? "{}")) as OwnerMessage);
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;
  return { sent, fetchImpl };
}

async function makeApp(opts: { telegramFail?: boolean } = {}) {
  const telegram = telegramStub(opts.telegramFail);
  const db = openDb(":memory:");
  setMeta(db, TELEGRAM_META.provider, "personal");
  setMeta(db, TELEGRAM_META.token, CIPHER_FIXTURE);
  setMeta(db, TELEGRAM_META.owner, OWNER);
  setMeta(db, TELEGRAM_META.chat, OWNER);
  setMeta(db, TELEGRAM_META.mini, "https://console.example.test/panel");
  ensureUserProfile(db, "202", { chatId: "202", username: "alice", firstName: "Алиса" }, NOW - 5000);
  ensureUserProfile(db, "303", { chatId: "303", username: "bob", firstName: "Боб" }, NOW - 4000);
  addListing(db, "lot-1", "iPhone 13 Pro 256 ГБ");
  addListing(db, "lot-2", "MacBook Air M1");
  const app = buildApp({
    db,
    mode: "olx",
    version: "1.0.0",
    secretCipher: cipher,
    telegramFetchImpl: telegram.fetchImpl,
    now: () => NOW
  });
  await app.ready();
  cleanups.push(async () => {
    await app.close();
    db.close();
  });
  return { app, db, sent: telegram.sent };
}

function local(
  method: HTTPMethods,
  url: string,
  payload?: unknown,
  headers: Record<string, string> = {}
): InjectOptions {
  return {
    remoteAddress: "127.0.0.1",
    method,
    url,
    headers: { host: "localhost:8790", ...headers },
    ...(payload !== undefined ? { payload: payload as object } : {})
  };
}

function localOwner(method: HTTPMethods, url: string, payload?: unknown): InjectOptions {
  return local(method, url, payload, { "x-telegram-init-data": signInitData(101) });
}

function remote(
  method: HTTPMethods,
  url: string,
  opts: { userId?: number; payload?: unknown } = {}
): InjectOptions {
  const headers: Record<string, string> = { host: "console.example.test" };
  if (opts.userId !== undefined) headers["x-telegram-init-data"] = signInitData(opts.userId);
  return {
    remoteAddress: "192.0.2.10",
    method,
    url,
    headers,
    ...(opts.payload !== undefined ? { payload: opts.payload as object } : {})
  };
}

describe("Маршруты жалоб пользователя", () => {
  it("доступны локально и из Telegram, валидируют тело, не раскрывают чужие жалобы и уведомляют владельца", async () => {
    const { app, sent } = await makeApp();

    // Удалённый пользователь без Telegram-подписи — 401 (Mini App настроен).
    const noAuth = await app.inject(
      remote("POST", "/api/listings/lot-1/report", { payload: { reason: "spam" } })
    );
    expect(noAuth.statusCode).toBe(401);
    expect(noAuth.json()).toEqual({ error: "Откройте пульт заново через Telegram" });
    expect(
      (await app.inject(remote("GET", "/api/listings/lot-1/report"))).statusCode
    ).toBe(401);

    const badBodies: unknown[] = [
      undefined,
      [],
      {},
      { reason: "bogus" },
      { reason: 42 },
      { reason: "spam", extra: 1 },
      { reason: "spam", comment: 42 }
    ];
    for (const payload of badBodies) {
      const res = await app.inject(local("POST", "/api/listings/lot-1/report", payload));
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect(sent).toEqual([]);
    expect(
      (
        await app.inject(
          local("POST", "/api/listings/missing/report", { reason: "spam" })
        )
      ).statusCode
    ).toBe(404);
    expect(
      (
        await app.inject(
          local("POST", "/api/listings/lot-1/report", {
            reason: "spam",
            comment: "x".repeat(LISTING_REPORT_LIMITS.commentMax + 1)
          })
        )
      ).statusCode
    ).toBe(400);

    const owner = await app.inject(
      local("POST", "/api/listings/lot-1/report", {
        reason: "scam",
        comment: "Просят предоплату"
      })
    );
    expect(owner.statusCode).toBe(200);
    const ownerBody = owner.json() as {
      created: boolean;
      report: Record<string, unknown>;
    };
    expect(ownerBody.created).toBe(true);
    expect(ownerBody.report).toMatchObject({
      listingId: "lot-1",
      userId: "default",
      telegramUserId: OWNER,
      reason: "scam",
      comment: "Просят предоплату",
      status: "open",
      listing: { id: "lot-1", title: "iPhone 13 Pro 256 ГБ" }
    });
    const ownerReportId = ownerBody.report.id;

    // Жалоба доставлена владельцу в Telegram с кнопками лота и админки.
    expect(sent).toHaveLength(1);
    expect(sent[0].chat_id).toBe(OWNER);
    expect(sent[0].text).toContain("Новая жалоба на объявление");
    expect(sent[0].text).toContain("iPhone 13 Pro 256 ГБ");
    expect(sent[0].text).toContain("Мошенничество или обман");
    expect(sent[0].text).toContain("Комментарий: Просят предоплату");
    expect(sent[0].text).toContain("Автор: ID 101");
    expect(sent[0].text).not.toContain(TOKEN_FIXTURE);
    const ownerButtons = sent[0].reply_markup?.inline_keyboard.flat() ?? [];
    expect(ownerButtons).toContainEqual({
      text: "🔗 Открыть объявление",
      url: "https://www.olx.kz/d/obyavlenie/lot-1.html"
    });
    expect(ownerButtons).toContainEqual({
      text: "🛠 Жалобы в админке",
      web_app: { url: "https://console.example.test/admin?tab=reports" }
    });

    // Тот же владелец через Telegram попадает в тот же профиль default и обновляет свою жалобу.
    const ownerTelegram = await app.inject(
      remote("POST", "/api/listings/lot-1/report", {
        userId: 101,
        payload: { reason: "duplicate", comment: "Обновлено" }
      })
    );
    expect(ownerTelegram.statusCode).toBe(200);
    expect(ownerTelegram.json()).toMatchObject({
      created: false,
      report: {
        id: ownerReportId,
        userId: "default",
        telegramUserId: OWNER,
        reason: "duplicate",
        comment: "Обновлено"
      }
    });
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ chat_id: OWNER });
    expect(sent[1].text).toContain("Жалоба обновлена");
    expect(sent[1].text).toContain("Дубликат объявления");
    expect(sent[1].text).toContain("Комментарий: Обновлено");

    // Пользователь 202 создаёт отдельную жалобу и видит только её.
    const alice = await app.inject(
      remote("POST", "/api/listings/lot-1/report", {
        userId: 202,
        payload: { reason: "spam", comment: "Реклама" }
      })
    );
    expect(alice.statusCode).toBe(200);
    const aliceBody = alice.json() as { created: boolean; report: Record<string, unknown> };
    expect(aliceBody.created).toBe(true);
    expect(aliceBody.report).toMatchObject({
      userId: "202",
      telegramUserId: "202",
      username: "alice",
      firstName: "Алиса",
      reason: "spam",
      comment: "Реклама",
      status: "open",
      listing: { id: "lot-1", title: "iPhone 13 Pro 256 ГБ" }
    });
    expect(aliceBody.report.id).not.toBe(ownerReportId);
    expect(sent).toHaveLength(3);
    expect(sent[2].chat_id).toBe(OWNER);
    expect(sent[2].text).toContain("Новая жалоба на объявление");
    expect(sent[2].text).toContain("Спам или реклама");
    expect(sent[2].text).toContain("Автор: @alice (ID 202)");
    expect(sent[2].text).not.toContain(TOKEN_FIXTURE);

    const aliceGet = await app.inject(remote("GET", "/api/listings/lot-1/report", { userId: 202 }));
    expect(aliceGet.statusCode).toBe(200);
    expect(aliceGet.json()).toMatchObject({
      report: { id: aliceBody.report.id, userId: "202", reason: "spam" }
    });
    const bobGet = await app.inject(remote("GET", "/api/listings/lot-1/report", { userId: 303 }));
    expect(bobGet.statusCode).toBe(200);
    expect(bobGet.json()).toEqual({ report: null });
    const ownerGet = await app.inject(local("GET", "/api/listings/lot-1/report"));
    expect(ownerGet.statusCode).toBe(200);
    expect(ownerGet.json()).toMatchObject({
      report: { id: ownerReportId, userId: "default", reason: "duplicate" }
    });
    const missingGet = await app.inject(local("GET", "/api/listings/missing/report"));
    expect(missingGet.statusCode).toBe(200);
    expect(missingGet.json()).toEqual({ report: null });
    // Чтение своих жалоб не шлёт повторных уведомлений.
    expect(sent).toHaveLength(3);
  });

  it("сбой Telegram не отменяет сохранение жалобы и возвращает 200", async () => {
    const { app, db, sent } = await makeApp({ telegramFail: true });
    const res = await app.inject(
      local("POST", "/api/listings/lot-1/report", { reason: "irrelevant", comment: "Не тот товар" })
    );
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      created: true,
      report: { listingId: "lot-1", reason: "irrelevant", status: "open" }
    });
    expect(sent).toEqual([]);
    expect(
      db.prepare("SELECT COUNT(*) AS n FROM listing_reports WHERE listing_id = 'lot-1'").get()
    ).toEqual({ n: 1 });
  });
});

describe("Админские маршруты жалоб", () => {
  const ADMIN_ROUTES: [HTTPMethods, string][] = [
    ["GET", "/api/admin/reports"],
    ["POST", "/api/admin/reports/1/resolve"],
    ["POST", "/api/admin/reports/1/dismiss"]
  ];

  it("доступны только владельцу; локальный пульт без Telegram получает 401, чужой пользователь — 403", async () => {
    const { app, db } = await makeApp();
    for (const [method, url] of ADMIN_ROUTES) {
      const noAuthLocal = await app.inject(local(method, url));
      expect(noAuthLocal.statusCode, `local ${method} ${url}`).toBe(401);
      expect(noAuthLocal.json()).toEqual({ error: "Требуется вход через Telegram" });

      const noAuthRemote = await app.inject(remote(method, url));
      expect(noAuthRemote.statusCode, `remote ${method} ${url}`).toBe(401);
      expect(noAuthRemote.json()).toEqual({ error: "Откройте пульт заново через Telegram" });

      const strangerLocal = await app.inject(
        local(method, url, undefined, { "x-telegram-init-data": signInitData(202) })
      );
      expect(strangerLocal.statusCode, `local user ${method} ${url}`).toBe(403);
      expect(strangerLocal.json()).toEqual({ error: "Доступ только для администратора" });

      const strangerRemote = await app.inject(
        remote(method, url, { userId: 202, ...(method === "POST" ? { payload: {} } : {}) })
      );
      expect(strangerRemote.statusCode, `remote user ${method} ${url}`).toBe(403);
      expect(strangerRemote.json()).toEqual({ error: "Доступ только для администратора" });
    }
    expect(listAdminAudit(db)).toEqual([]);
  });

  it("список фильтрует, ищет и валидирует параметры; решения меняют статус и пишут аудит", async () => {
    const { app, db } = await makeApp();
    const alice = await app.inject(
      remote("POST", "/api/listings/lot-1/report", {
        userId: 202,
        payload: { reason: "scam", comment: "Просят предоплату" }
      })
    );
    const bob = await app.inject(
      remote("POST", "/api/listings/lot-2/report", {
        userId: 303,
        payload: { reason: "spam", comment: "Реклама магазина" }
      })
    );
    const aliceId = (alice.json() as { report: { id: number } }).report.id;
    const bobId = (bob.json() as { report: { id: number } }).report.id;
    expect(alice.statusCode).toBe(200);
    expect(bob.statusCode).toBe(200);

    const all = await app.inject(localOwner("GET", "/api/admin/reports?status=all"));
    expect(all.statusCode).toBe(200);
    expect(all.json()).toMatchObject({
      total: 2,
      openCount: 2,
      limit: 50,
      offset: 0,
      items: [
        {
          id: bobId,
          listingId: "lot-2",
          userId: "303",
          username: "bob",
          reason: "spam",
          status: "open",
          listing: { id: "lot-2", title: "MacBook Air M1", price: 250000, city: "Алматы" }
        },
        {
          id: aliceId,
          listingId: "lot-1",
          userId: "202",
          username: "alice",
          reason: "scam",
          status: "open",
          comment: "Просят предоплату",
          listing: { id: "lot-1", title: "iPhone 13 Pro 256 ГБ" }
        }
      ]
    });

    const open = await app.inject(localOwner("GET", "/api/admin/reports"));
    expect(open.statusCode).toBe(200);
    expect(open.json()).toMatchObject({ total: 2, openCount: 2, limit: 50, offset: 0 });
    expect((await app.inject(localOwner("GET", "/api/admin/reports?status=open"))).json()).toMatchObject({
      total: 2
    });
    expect((await app.inject(localOwner("GET", "/api/admin/reports?status=resolved"))).json()).toMatchObject({
      total: 0,
      openCount: 2
    });
    expect((await app.inject(localOwner("GET", "/api/admin/reports?status=all&limit=1&offset=1"))).json()).toMatchObject({
      total: 2,
      items: [{ id: aliceId }],
      limit: 1,
      offset: 1
    });

    const searchCases: [string, number[]][] = [
      ["iphone", [aliceId]],
      ["macbook", [bobId]],
      ["@bob", [bobId]],
      ["предоплату", [aliceId]],
      [encodeURIComponent("реклама"), [bobId]],
      [encodeURIComponent("спам"), [bobId]]
    ];
    for (const [query, ids] of searchCases) {
      const res = await app.inject(localOwner("GET", `/api/admin/reports?query=${query}`));
      expect(res.statusCode, query).toBe(200);
      expect(
        (res.json() as { items: { id: number }[] }).items.map((item) => item.id),
        query
      ).toEqual(ids);
    }

    const badQueries: [string, string][] = [
      ["status=bogus", "Неизвестный статус жалобы"],
      ["limit=0", "Параметр limit вне допустимого диапазона (1..200)"],
      ["offset=-1", "Параметр offset должен быть целым неотрицательным числом"],
      ["limit=1&limit=2", "Параметр limit должен быть указан один раз строкой"],
      ["status=open&status=all", "Параметр status должен быть указан один раз строкой"],
      [
        `query=${"a".repeat(LISTING_REPORT_LIMITS.adminQueryMax + 1)}`,
        `Поисковая строка длиннее ${LISTING_REPORT_LIMITS.adminQueryMax} символов`
      ]
    ];
    for (const [query, error] of badQueries) {
      const res = await app.inject(localOwner("GET", `/api/admin/reports?${query}`));
      expect(res.statusCode, query).toBe(400);
      expect((res.json() as { error: string }).error, query).toBe(error);
    }

    const badIdCases: [string, number, string][] = [
      ["abc/resolve", 400, "Некорректный идентификатор жалобы"],
      ["0/resolve", 400, "Некорректный идентификатор жалобы"],
      ["01/dismiss", 400, "Некорректный идентификатор жалобы"],
      ["999999/dismiss", 404, "Жалоба не найдена"]
    ];
    for (const [suffix, status, error] of badIdCases) {
      const res = await app.inject(localOwner("POST", `/api/admin/reports/${suffix}`, {}));
      expect(res.statusCode, suffix).toBe(status);
      expect(res.json(), suffix).toEqual({ error });
    }
    for (const payload of [[], { note: "нельзя" }]) {
      const res = await app.inject(
        localOwner("POST", `/api/admin/reports/${aliceId}/resolve`, payload)
      );
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(res.json()).toEqual({
        error: "Тело запроса должно быть пустым или JSON-объектом без полей"
      });
    }
    expect(listAdminAudit(db)).toHaveLength(0);

    const resolved = await app.inject(localOwner("POST", `/api/admin/reports/${aliceId}/resolve`, {}));
    expect(resolved.statusCode).toBe(200);
    expect(resolved.json()).toMatchObject({
      report: {
        id: aliceId,
        status: "resolved",
        reviewedBy: OWNER,
        reviewedAt: NOW
      }
    });
    expect(listAdminAudit(db, 1)[0]).toMatchObject({
      adminUserId: OWNER,
      action: "report.resolve",
      targetType: "listing_report",
      targetId: String(aliceId),
      createdAt: NOW
    });
    expect(JSON.parse(listAdminAudit(db, 1)[0].details!)).toEqual({
      listingId: "lot-1",
      userId: "202",
      reason: "scam",
      previousStatus: "open"
    });

    // Повторное решение идемпотентно и не добавляет запись в аудит.
    const repeated = await app.inject(localOwner("POST", `/api/admin/reports/${aliceId}/resolve`));
    expect(repeated.statusCode).toBe(200);
    expect(listAdminAudit(db)).toHaveLength(1);

    // Отклонение второго лота; фильтры отражают новые статусы.
    const dismissed = await app.inject(localOwner("POST", `/api/admin/reports/${bobId}/dismiss`));
    expect(dismissed.statusCode).toBe(200);
    expect(dismissed.json()).toMatchObject({
      report: { id: bobId, status: "dismissed", reviewedBy: OWNER }
    });
    expect(listAdminAudit(db, 1)[0]).toMatchObject({
      action: "report.dismiss",
      targetId: String(bobId)
    });
    expect((await app.inject(localOwner("GET", "/api/admin/reports?status=open"))).json()).toMatchObject({
      total: 0,
      openCount: 0
    });
    expect((await app.inject(localOwner("GET", "/api/admin/reports?status=resolved"))).json()).toMatchObject({
      total: 1,
      openCount: 0,
      items: [{ id: aliceId, status: "resolved" }]
    });
    expect((await app.inject(localOwner("GET", "/api/admin/reports?status=dismissed"))).json()).toMatchObject({
      total: 1,
      items: [{ id: bobId, status: "dismissed" }]
    });

    // Повторная жалоба пользователя переоткрывает решённую запись, и она снова видна админу.
    const reopened = await app.inject(
      remote("POST", "/api/listings/lot-1/report", {
        userId: 202,
        payload: { reason: "duplicate", comment: "Проблема осталась" }
      })
    );
    expect(reopened.statusCode).toBe(200);
    expect(reopened.json()).toMatchObject({
      created: false,
      report: { id: aliceId, status: "open", reason: "duplicate", reviewedAt: null, reviewedBy: null }
    });
    expect((await app.inject(localOwner("GET", "/api/admin/reports?status=open"))).json()).toMatchObject({
      total: 1,
      openCount: 1,
      items: [{ id: aliceId, status: "open", reason: "duplicate" }]
    });
  });
});
