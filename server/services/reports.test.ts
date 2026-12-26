import { describe, expect, it } from "vitest";
import {
  cleanReportComment,
  createOrUpdateListingReport,
  getListingReportForUser,
  listAdminReports,
  adminResolveReport
} from "./reports";
import { openDb, setMeta, type Db } from "../db";
import { TELEGRAM_META } from "../../shared/telegram";
import { ensureUserProfile } from "./profiles";
import { listAdminAudit } from "./admin";

const NOW = 1_800_000_000_000;
const OWNER = "101";

function makeDb(): Db {
  const db = openDb(":memory:");
  setMeta(db, TELEGRAM_META.owner, OWNER);
  ensureUserProfile(db, OWNER, { chatId: OWNER, username: "owner", firstName: "Владелец" }, NOW - 5000);
  ensureUserProfile(db, "202", { chatId: "202", username: "alice", firstName: "Алиса" }, NOW - 4000);
  ensureUserProfile(db, "303", { chatId: "303", username: "bob", firstName: "Боб" }, NOW - 3000);
  return db;
}

function addListing(
  db: Db,
  id = "lot-1",
  overrides: Partial<{
    title: string;
    price: number;
    city: string;
    url: string;
    sellerName: string;
    source: string;
  }> = {}
): void {
  const title = overrides.title ?? "iPhone 13 128 ГБ";
  const price = overrides.price ?? 250_000;
  const city = overrides.city ?? "Алматы";
  const url = overrides.url ?? `https://www.olx.kz/d/obyavlenie/${id}.html`;
  const sellerName = overrides.sellerName ?? "Айгуль";
  const source = overrides.source ?? "olx";
  db.prepare(
    `INSERT INTO listings (
       id, source, external_id, url, title, description, price, currency, city, category,
       condition, seller_name, posted_at, caught_at, latency_ms, valuation_json,
       favorite, status, is_repost, created_at
     ) VALUES (?, ?, ?, ?, ?, 'Описание', ?, 'KZT', ?, 'phones', 'good', ?, ?, ?, 900000, '{}', 0, 'new', 0, ?)`
  ).run(id, source, id, url, title, price, city, sellerName, NOW - 3600000, NOW - 600000, NOW - 600000);
}

describe("Сервис жалоб: создание, обновление и изоляция", () => {
  it("валидирует причину, комментарий и существование объявления", () => {
    const db = makeDb();
    addListing(db);

    expect(createOrUpdateListingReport(db, { listingId: "lot-1", userId: "202", reason: "bogus", now: NOW })).toEqual({
      ok: false,
      status: 400,
      error: "Укажите причину жалобы из списка"
    });
    expect(
      createOrUpdateListingReport(db, {
        listingId: "lot-1",
        userId: "202",
        reason: "spam",
        comment: "x".repeat(501),
        now: NOW
      })
    ).toEqual({ ok: false, status: 400, error: "Комментарий длиннее 500 символов" });
    expect(
      createOrUpdateListingReport(db, {
        listingId: "missing",
        userId: "202",
        reason: "spam",
        comment: "текст",
        now: NOW
      })
    ).toEqual({ ok: false, status: 404, error: "Объявление не найдено" });

    expect(cleanReportComment(undefined)).toEqual({ ok: true, value: null });
    expect(cleanReportComment(null)).toEqual({ ok: true, value: null });
    expect(cleanReportComment(42)).toEqual({ ok: false, error: "Комментарий должен быть строкой" });
    expect(cleanReportComment("  \u0000 привет\n\t мир  ")).toEqual({ ok: true, value: "привет мир" });
    expect(cleanReportComment("   ")).toEqual({ ok: true, value: null });
  });

  it("создаёт жалобу с данными автора и лота, повтор обновляет ту же запись, а не плодит дубли", () => {
    const db = makeDb();
    addListing(db, "lot-1", {
      title: "Samsung Galaxy S22",
      price: 199_990,
      city: "Астана",
      sellerName: "Данияр"
    });

    const first = createOrUpdateListingReport(db, {
      listingId: "lot-1",
      userId: "202",
      reason: "scam",
      comment: "  Просят предоплату\u0000 на карту  ",
      now: NOW
    });
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error("unreachable");
    expect(first.created).toBe(true);
    expect(first.report).toMatchObject({
      listingId: "lot-1",
      userId: "202",
      telegramUserId: "202",
      username: "alice",
      firstName: "Алиса",
      reason: "scam",
      comment: "Просят предоплату на карту",
      status: "open",
      createdAt: NOW,
      updatedAt: NOW,
      reviewedAt: null,
      reviewedBy: null,
      listing: {
        id: "lot-1",
        title: "Samsung Galaxy S22",
        price: 199_990,
        city: "Астана",
        url: "https://www.olx.kz/d/obyavlenie/lot-1.html",
        source: "olx",
        sellerName: "Данияр"
      }
    });
    expect(Number.isInteger(first.report.id)).toBe(true);

    const second = createOrUpdateListingReport(db, {
      listingId: "lot-1",
      userId: "202",
      reason: "irrelevant",
      comment: "   ",
      now: NOW + 1000
    });
    expect(second.ok).toBe(true);
    if (!second.ok) throw new Error("unreachable");
    expect(second.created).toBe(false);
    expect(second.report).toMatchObject({
      id: first.report.id,
      reason: "irrelevant",
      comment: null,
      status: "open",
      createdAt: NOW,
      updatedAt: NOW + 1000
    });
    expect(db.prepare("SELECT COUNT(*) AS n FROM listing_reports").get()).toEqual({ n: 1 });
  });

  it("изолирует жалобы пользователей и показывает владельцу его профиль default", () => {
    const db = makeDb();
    addListing(db, "lot-1");
    addListing(db, "lot-2");

    const alice = createOrUpdateListingReport(db, {
      listingId: "lot-1",
      userId: "202",
      reason: "spam",
      now: NOW
    });
    const bob = createOrUpdateListingReport(db, {
      listingId: "lot-1",
      userId: "303",
      reason: "other",
      comment: "Не тот город",
      now: NOW + 100
    });
    const ownerAsRawId = createOrUpdateListingReport(db, {
      listingId: "lot-1",
      userId: OWNER,
      reason: "duplicate",
      now: NOW + 200
    });
    expect(alice.ok && bob.ok && ownerAsRawId.ok).toBe(true);
    if (!alice.ok || !bob.ok || !ownerAsRawId.ok) throw new Error("unreachable");

    // Владелец по числовому Telegram id пишется в общий профиль default.
    expect(ownerAsRawId.report.userId).toBe("default");
    expect(ownerAsRawId.report.telegramUserId).toBe(OWNER);
    expect(ownerAsRawId.report.username).toBe("owner");
    expect(alice.report.id).not.toBe(bob.report.id);
    expect(alice.report.id).not.toBe(ownerAsRawId.report.id);

    expect(getListingReportForUser(db, "lot-1", "202")?.reason).toBe("spam");
    expect(getListingReportForUser(db, "lot-1", "303")?.reason).toBe("other");
    expect(getListingReportForUser(db, "lot-1", "default")?.reason).toBe("duplicate");
    expect(getListingReportForUser(db, "lot-1", OWNER)?.reason).toBe("duplicate");
    expect(getListingReportForUser(db, "lot-2", "202")).toBeNull();
    expect(getListingReportForUser(db, "missing", "202")).toBeNull();
    expect(db.prepare("SELECT COUNT(*) AS n FROM listing_reports").get()).toEqual({ n: 3 });
  });
});

describe("Сервис жалоб: админский список и решения", () => {
  it("фильтрует по статусу, ищет по лоту/автору/комментарию/подписям и пагинирует", () => {
    const db = makeDb();
    addListing(db, "lot-1", { title: "iPhone 13 Pro", city: "Алматы" });
    addListing(db, "lot-2", { title: "MacBook Air M1", city: "Астана" });

    const first = createOrUpdateListingReport(db, {
      listingId: "lot-1",
      userId: "202",
      reason: "scam",
      comment: "Требует перевод",
      now: NOW
    });
    const second = createOrUpdateListingReport(db, {
      listingId: "lot-2",
      userId: "303",
      reason: "spam",
      comment: "Реклама магазина",
      now: NOW + 1000
    });
    if (!first.ok || !second.ok) throw new Error("unreachable");

    const resolved = adminResolveReport(db, {
      adminUserId: OWNER,
      reportId: first.report.id,
      decision: "resolve",
      now: NOW + 2000
    });
    expect(resolved.ok).toBe(true);

    const all = listAdminReports(db);
    expect(all.total).toBe(2);
    expect(all.openCount).toBe(1);
    expect(all.items.map((item) => item.id)).toEqual([second.report.id, first.report.id]);
    expect(all.items[0].listing).toMatchObject({ title: "MacBook Air M1", city: "Астана" });

    const open = listAdminReports(db, { status: "open" });
    expect(open.items.map((item) => item.id)).toEqual([second.report.id]);
    expect(open.openCount).toBe(1);
    const resolvedList = listAdminReports(db, { status: "resolved" });
    expect(resolvedList.items.map((item) => item.id)).toEqual([first.report.id]);
    expect(resolvedList.openCount).toBe(1);
    expect(listAdminReports(db, { status: "all" }).total).toBe(2);

    const queries: [string, number[]][] = [
      ["iphone", [first.report.id]],
      ["macbook", [second.report.id]],
      ["@alice", [first.report.id]],
      ["боб", [second.report.id]],
      ["перевод", [first.report.id]],
      ["спам", [second.report.id]],
      ["решена", [first.report.id]],
      ["default", []]
    ];
    for (const [query, ids] of queries) {
      const res = listAdminReports(db, { query });
      expect(res.items.map((item) => item.id), query).toEqual(ids);
      expect(res.total, query).toBe(ids.length);
      expect(res.openCount, query).toBe(1);
    }

    const page = listAdminReports(db, { limit: 1, offset: 1 });
    expect(page.total).toBe(2);
    expect(page.items.map((item) => item.id)).toEqual([first.report.id]);
    expect(page.limit).toBe(1);
    expect(page.offset).toBe(1);
    expect(listAdminReports(db, { limit: 999, offset: -5 })).toMatchObject({ limit: 200, offset: 0 });
  });

  it("решение админа меняет статус, пишет аудит и идемпотентно при повторе; новая жалоба переоткрывает запись", () => {
    const db = makeDb();
    addListing(db, "lot-1");
    const created = createOrUpdateListingReport(db, {
      listingId: "lot-1",
      userId: "202",
      reason: "scam",
      comment: "Обман",
      now: NOW
    });
    if (!created.ok) throw new Error("unreachable");
    const id = created.report.id;

    const resolved = adminResolveReport(db, {
      adminUserId: OWNER,
      reportId: id,
      decision: "resolve",
      now: NOW + 1000
    });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) throw new Error("unreachable");
    expect(resolved.report).toMatchObject({
      id,
      status: "resolved",
      reviewedAt: NOW + 1000,
      reviewedBy: OWNER,
      updatedAt: NOW + 1000
    });
    const audits = listAdminAudit(db);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      adminUserId: OWNER,
      action: "report.resolve",
      targetType: "listing_report",
      targetId: String(id),
      createdAt: NOW + 1000
    });
    expect(JSON.parse(audits[0].details!)).toEqual({
      listingId: "lot-1",
      userId: "202",
      reason: "scam",
      previousStatus: "open"
    });

    // Повтор того же решения ничего не меняет и не плодит аудит.
    const again = adminResolveReport(db, {
      adminUserId: OWNER,
      reportId: id,
      decision: "resolve",
      now: NOW + 2000
    });
    expect(again.ok).toBe(true);
    if (!again.ok) throw new Error("unreachable");
    expect(again.report.reviewedAt).toBe(NOW + 1000);
    expect(listAdminAudit(db)).toHaveLength(1);

    const dismiss = adminResolveReport(db, {
      adminUserId: OWNER,
      reportId: id,
      decision: "dismiss",
      now: NOW + 3000
    });
    expect(dismiss.ok).toBe(true);
    if (!dismiss.ok) throw new Error("unreachable");
    expect(dismiss.report).toMatchObject({
      status: "dismissed",
      reviewedAt: NOW + 3000,
      reviewedBy: OWNER
    });
    expect(listAdminAudit(db, 1)[0]).toMatchObject({
      action: "report.dismiss",
      targetId: String(id)
    });
    expect(JSON.parse(listAdminAudit(db, 1)[0].details!)).toMatchObject({ previousStatus: "resolved" });

    // Повторная жалоба того же пользователя переоткрывает закрытую запись.
    const reopened = createOrUpdateListingReport(db, {
      listingId: "lot-1",
      userId: "202",
      reason: "duplicate",
      comment: "Снова актуально",
      now: NOW + 4000
    });
    expect(reopened.ok).toBe(true);
    if (!reopened.ok) throw new Error("unreachable");
    expect(reopened.created).toBe(false);
    expect(reopened.report).toMatchObject({
      id,
      reason: "duplicate",
      comment: "Снова актуально",
      status: "open",
      createdAt: NOW,
      updatedAt: NOW + 4000,
      reviewedAt: null,
      reviewedBy: null
    });
    expect(listAdminAudit(db)).toHaveLength(2);
  });

  it("отклоняет некорректные входы решения", () => {
    const db = makeDb();
    expect(adminResolveReport(db, { adminUserId: OWNER, reportId: 0, decision: "resolve" })).toEqual({
      ok: false,
      status: 400,
      error: "Некорректный идентификатор жалобы"
    });
    expect(
      adminResolveReport(db, {
        adminUserId: OWNER,
        reportId: 1,
        decision: "nope" as "resolve"
      })
    ).toEqual({ ok: false, status: 400, error: "Некорректное решение по жалобе" });
    expect(adminResolveReport(db, { adminUserId: OWNER, reportId: 999, decision: "dismiss" })).toEqual({
      ok: false,
      status: 404,
      error: "Жалоба не найдена"
    });
  });
});
