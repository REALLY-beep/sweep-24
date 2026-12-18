import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getMeta, insertListing, openDb, setMeta } from "../db";
import { DB_MODE_META_KEY } from "../domain/seed";
import { buildValuation } from "../domain/valuation";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const TSX_CLI = path.join(ROOT, "node_modules", "tsx", "dist", "cli.mjs");
const SEED_SCRIPT = path.join(ROOT, "server", "scripts", "seed.ts");

function runSeed(args: string[], cwd: string, env: NodeJS.ProcessEnv = {}) {
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env, ...env };
  delete cleanEnv.SWEEP_DEMO_DB;
  delete cleanEnv.SWEEP_DB;
  delete cleanEnv.TELEGRAM_BOT_TOKEN;
  delete cleanEnv.TELEGRAM_CHAT_ID;
  return spawnSync(process.execPath, [TSX_CLI, SEED_SCRIPT, ...args], {
    cwd,
    env: cleanEnv,
    encoding: "utf8",
    timeout: 60_000
  });
}

function writeLiveDb(file: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = openDb(file);
  const valuation = buildValuation(
    {
      modelKey: "iphone-13",
      storageGb: 128,
      price: 150000,
      city: "Алматы",
      condition: "good",
      title: "iPhone 13 128GB",
      description: "Состояние хорошее",
      hasPhoto: true,
      sellerNew: false,
      sellerRating: 4.8,
      sellerListings: 4,
      latencyMs: 8000
    },
    []
  );
  insertListing(db, {
    id: "o-1",
    source: "olx",
    externalId: "seed-guard-1",
    url: "https://www.olx.kz/d/obyavlenie/seed-guard-1.html",
    title: "iPhone 13 128GB",
    description: "Состояние хорошее",
    price: 150000,
    city: "Алматы",
    modelKey: "iphone-13",
    modelName: "iPhone 13",
    brand: "Apple",
    storageGb: 128,
    ramGb: null,
    condition: "good",
    sellerName: "Продавец",
    sellerRating: 4.8,
    sellerListings: 4,
    sellerNew: false,
    hasPhoto: true,
    postedAt: Date.now() - 60_000,
    caughtAt: Date.now() - 30_000,
    latencyMs: 8000,
    valuation
  });
  db.close();
}

describe("CLI-скрипт seed", () => {
  it("по умолчанию пишет в отдельную data/sweep-demo.db в текущей папке", () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "sweep-seed-cli-"));
    try {
      const res = runSeed([], cwd);
      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout).toContain("Демо-база пересобрана");
      const demoFile = path.join(cwd, "data", "sweep-demo.db");
      expect(fs.existsSync(demoFile)).toBe(true);
      expect(fs.existsSync(path.join(cwd, "data", "sweep.db"))).toBe(false);
      const db = openDb(demoFile);
      const n = Number((db.prepare("SELECT COUNT(*) AS n FROM listings WHERE source = 'demo'").get() as { n: number }).n);
      expect(n).toBe(180);
      db.close();
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }, 60_000);

  it("не сбрасывает базу с боевыми объявлениями без --force и сбрасывает с ним", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sweep-seed-guard-"));
    const dbFile = path.join(dir, "sweep.db");
    try {
      writeLiveDb(dbFile);

      const refused = runSeed(["--db", dbFile], dir);
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain("боевые объявления");
      const check1 = openDb(dbFile);
      expect((check1.prepare("SELECT COUNT(*) AS n FROM listings WHERE source = 'olx'").get() as { n: number }).n).toBe(1);
      check1.close();

      const forced = runSeed(["--db", dbFile, "--force"], dir);
      expect(forced.status, forced.stderr).toBe(0);
      expect(forced.stdout).toContain("Демо-база пересобрана");
      const check2 = openDb(dbFile);
      const live = Number((check2.prepare("SELECT COUNT(*) AS n FROM listings WHERE source != 'demo'").get() as { n: number }).n);
      const demo = Number((check2.prepare("SELECT COUNT(*) AS n FROM listings WHERE source = 'demo'").get() as { n: number }).n);
      expect(live).toBe(0);
      expect(demo).toBe(180);
      check2.close();

      const missingValue = runSeed(["--db"], dir);
      expect(missingValue.status).toBe(1);
      expect(missingValue.stderr).toContain("--db");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }, 60_000);

  it("не сбрасывает базу с одним поиском без отметки и сбрасывает с --force", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sweep-seed-unmarked-"));
    const dbFile = path.join(dir, "custom.db");
    try {
      const setup = openDb(dbFile);
      setup
        .prepare("INSERT INTO watchlists(query, parsed_json, active, created_at, matches_total) VALUES ('единственный поиск', '{}', 1, ?, 0)")
        .run(Date.now());
      setup.close();

      const refused = runSeed(["--db", dbFile], dir);
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain("без отметки демо-режима");
      expect(refused.stderr).toContain("--force");
      const check1 = openDb(dbFile);
      expect((check1.prepare("SELECT COUNT(*) AS n FROM watchlists").get() as { n: number }).n).toBe(1);
      expect((check1.prepare("SELECT COUNT(*) AS n FROM listings").get() as { n: number }).n).toBe(0);
      expect(getMeta(check1, DB_MODE_META_KEY)).toBeNull();
      check1.close();

      const forced = runSeed(["--db", dbFile, "--force"], dir);
      expect(forced.status, forced.stderr).toBe(0);
      const check2 = openDb(dbFile);
      expect((check2.prepare("SELECT COUNT(*) AS n FROM listings WHERE source = 'demo'").get() as { n: number }).n).toBe(180);
      expect((check2.prepare("SELECT COUNT(*) AS n FROM watchlists").get() as { n: number }).n).toBe(8);
      expect(getMeta(check2, DB_MODE_META_KEY)).toBe("demo");
      check2.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }, 60_000);

  it("не сбрасывает помеченную olx базу без объявлений и разрешает повторный seed демо-базы", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sweep-seed-marked-"));
    const dbFile = path.join(dir, "live.db");
    try {
      const setup = openDb(dbFile);
      setMeta(setup, DB_MODE_META_KEY, "olx");
      setup.close();

      const refused = runSeed(["--db", dbFile], dir);
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain("боевые данные");
      expect(refused.stderr).toContain("--force");
      const check = openDb(dbFile);
      expect(getMeta(check, DB_MODE_META_KEY)).toBe("olx");
      expect((check.prepare("SELECT COUNT(*) AS n FROM listings").get() as { n: number }).n).toBe(0);
      check.close();

      // Демо-база по умолчанию: повторный запуск без --force допустим
      const first = runSeed([], dir);
      expect(first.status, first.stderr).toBe(0);
      const second = runSeed([], dir);
      expect(second.status, second.stderr).toBe(0);
      const demo = openDb(path.join(dir, "data", "sweep-demo.db"));
      expect(getMeta(demo, DB_MODE_META_KEY)).toBe("demo");
      expect((demo.prepare("SELECT COUNT(*) AS n FROM listings WHERE source = 'demo'").get() as { n: number }).n).toBe(180);
      demo.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }, 120_000);
});
