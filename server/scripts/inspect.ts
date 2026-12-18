/**
 * Сводка по базе для разработки.
 * По умолчанию читает демо-базу (SWEEP_DEMO_DB из .env или data/sweep-demo.db) —
 * ту же, которую наполняет `npm run seed`. Другую базу можно указать явно:
 *   npm run inspect -- --db data/sweep.db
 *   npm run inspect -- data/sweep.db
 * Несуществующий файл не создаётся: команда подскажет сначала выполнить seed.
 */
import fs from "node:fs";
import path from "node:path";
import { openDb } from "../db";
import { loadDotEnv } from "../runtime";

loadDotEnv(path.join(process.cwd(), ".env"));

const args = process.argv.slice(2);
let dbArg: string | undefined;
const dbFlag = args.indexOf("--db");
if (dbFlag >= 0) {
  const value = args[dbFlag + 1];
  if (!value || value.startsWith("--")) {
    console.error("После --db укажите путь к файлу базы.");
    process.exit(1);
  }
  dbArg = value;
} else {
  dbArg = args.find((a) => !a.startsWith("--"));
}

const dbPath = dbArg ?? process.env.SWEEP_DEMO_DB ?? path.join(process.cwd(), "data", "sweep-demo.db");
if (dbPath !== ":memory:" && !fs.existsSync(dbPath)) {
  console.error(`База не найдена: ${dbPath}. Сначала выполните npm run seed или укажите другой путь через --db.`);
  process.exit(1);
}

const db = openDb(dbPath);
console.log(`База: ${dbPath}`);
const q = (sql: string) => {
  console.log("\n" + sql);
  console.table(db.prepare(sql).all());
};
q("SELECT verdict, COUNT(*) AS n FROM listings GROUP BY verdict");
q("SELECT model_name, city, price, verdict, discount_pct FROM listings WHERE verdict = 'deal' ORDER BY caught_at DESC LIMIT 12");
q("SELECT id, query, matches_total FROM watchlists");
q("SELECT city, COUNT(*) AS n FROM listings GROUP BY city ORDER BY n DESC LIMIT 8");
q("SELECT COUNT(*) AS alerts FROM alerts");
db.close();
