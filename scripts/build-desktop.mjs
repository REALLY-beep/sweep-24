/**
 * Сборка настольного приложения:
 *  1) esbuild собирает серверное ядро (Fastify + SQLite + домен) в один desktop/build/server.cjs;
 *  2) свежая сборка фронтенда из dist/ копируется в desktop/dist/.
 * После этого приложение запускается через `npm run desktop:start` или упаковывается `npm run desktop:package`.
 */

import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DESKTOP = path.join(ROOT, "desktop");
const BUILD_DEST = path.join(DESKTOP, "build");
const DIST_SRC = path.join(ROOT, "dist");
const DIST_DEST = path.join(DESKTOP, "dist");

if (!fs.existsSync(path.join(DIST_SRC, "index.html"))) {
  console.error("dist/index.html не найден. Сначала выполните: npm run build");
  process.exit(1);
}

fs.rmSync(DIST_DEST, { recursive: true, force: true });
fs.cpSync(DIST_SRC, DIST_DEST, { recursive: true });
// Чистим папку серверной сборки целиком: в ней должен остаться только свежий server.cjs,
// иначе старые бандлы или отладочные файлы могут попасть в упакованное приложение.
fs.rmSync(BUILD_DEST, { recursive: true, force: true });

const result = await build({
  entryPoints: [path.join(ROOT, "server", "runtime.ts")],
  outfile: path.join(BUILD_DEST, "server.cjs"),
  bundle: true,
  platform: "node",
  target: "node24",
  format: "cjs",
  packages: "bundle",
  legalComments: "none",
  logLevel: "warning",
  banner: { js: "/* SWEEP (24) — bundled server runtime (Fastify + node:sqlite) */" }
});

if (result.errors.length > 0) {
  console.error("esbuild: ошибки сборки сервера");
  process.exit(1);
}

const serverBuildEntries = fs.readdirSync(BUILD_DEST);
if (serverBuildEntries.length !== 1 || serverBuildEntries[0] !== "server.cjs") {
  console.error(`desktop/build должен содержать только server.cjs, найдено: ${serverBuildEntries.join(", ") || "пусто"}`);
  process.exit(1);
}
const serverStat = fs.statSync(path.join(BUILD_DEST, "server.cjs"));
console.log(`[desktop:build] server.cjs ${(serverStat.size / 1024).toFixed(0)} КБ, dist/ скопирован (${fs.readdirSync(DIST_DEST).length} файлов)`);
