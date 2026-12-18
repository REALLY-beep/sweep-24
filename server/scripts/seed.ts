/**
 * Пересборка демо-базы для локальной разработки.
 *
 * По умолчанию команда пишет в отдельную базу data/sweep-demo.db и читает .env
 * (как и сервер), поэтому не пересекается с боевой data/sweep.db.
 * Если в выбранной базе есть боевые объявления OLX, сброс требует явного --force:
 *   npm run seed -- --force --db data/sweep.db
 */
import path from "node:path";
import { openDb } from "../db";
import { seedDemo } from "../domain/seed";
import { loadDotEnv } from "../runtime";

loadDotEnv(path.join(process.cwd(), ".env"));

const args = process.argv.slice(2);
const force = args.includes("--force");
const dbFlag = args.indexOf("--db");
const dbArg = dbFlag >= 0 ? args[dbFlag + 1] : undefined;
if (dbFlag >= 0 && (!dbArg || dbArg.startsWith("--"))) {
  console.error("После --db укажите путь к файлу базы.");
  process.exit(1);
}
const dbPath = dbArg ?? process.env.SWEEP_DEMO_DB ?? path.join(process.cwd(), "data", "sweep-demo.db");
const db = openDb(dbPath);
try {
  const res = seedDemo(db, Date.now(), undefined, { allowDestroyLive: force });
  console.log(`Демо-база пересобрана (${dbPath}): ${res.listings} объявлений, ${res.watchlists} поисков, ${res.alerts} алертов.`);
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
} finally {
  db.close();
}
