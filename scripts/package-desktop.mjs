/**
 * Упаковка настольного приложения в portable-папку release/SWEEP-24-win32-x64/.
 * Запуск: npm run desktop:package (сначала собирает фронтенд и серверный бандл).
 * На выходе: release/SWEEP-24-win32-x64/SWEEP-24.exe и архив
 * release/SWEEP-24-<версия>-win32-x64.zip рядом с контрольной суммой SHA-256.
 *
 * Упаковка идёт из чистой staging-папки во временном каталоге: в неё попадают только
 * явно разрешённые файлы (main.cjs, preload.cjs, updater.cjs, apply-update.ps1, package.json,
 * icon.ico, build/, dist/), лицензия проекта и THIRD-PARTY-NOTICES.txt. Любая ошибка упаковки
 * или проверки архива завершает скрипт с ненулевым кодом и удаляет недособранный ZIP.
 */

import { packager } from "@electron/packager";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DESKTOP = path.join(ROOT, "desktop");
const OUT = path.join(ROOT, "release");
const NAME = "SWEEP-24";
const EXE = "SWEEP-24.exe";

const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const desktopPkg = JSON.parse(fs.readFileSync(path.join(DESKTOP, "package.json"), "utf8"));
const electronVersion = JSON.parse(fs.readFileSync(path.join(ROOT, "node_modules", "electron", "package.json"), "utf8")).version;

if (rootPkg.version !== desktopPkg.version) {
  throw new Error(
    `Версии package.json (${rootPkg.version}) и desktop/package.json (${desktopPkg.version}) не совпадают — исправьте манифесты перед упаковкой`
  );
}
const DESKTOP_FILES = ["main.cjs", "preload.cjs", "updater.cjs", "apply-update.ps1", "package.json", "icon.ico"];
for (const rel of ["build/server.cjs", "dist/index.html", ...DESKTOP_FILES]) {
  if (!fs.existsSync(path.join(DESKTOP, rel))) {
    throw new Error(`Не найден desktop/${rel}. Сначала выполните: npm run desktop:build`);
  }
}
if (!fs.existsSync(path.join(ROOT, "LICENSE"))) {
  throw new Error("Не найден LICENSE проекта — лицензия обязательна в распространяемой сборке");
}
// PowerShell 5.1 читает скрипты без BOM как ANSI, поэтому helper обновления должен быть строго ASCII.
const helperScript = fs.readFileSync(path.join(DESKTOP, "apply-update.ps1"), "utf8");
if (/[^\x00-\x7F]/.test(helperScript)) {
  throw new Error("desktop/apply-update.ps1 должен содержать только ASCII-символы (совместимость с Windows PowerShell 5.1)");
}

/** Файлы, которые разрешено класть в resources/app упакованного приложения. */
const ALLOWED_APP_FILES = new Set([
  "main.cjs",
  "preload.cjs",
  "updater.cjs",
  "apply-update.ps1",
  "package.json",
  "icon.ico",
  "LICENSE",
  "THIRD-PARTY-NOTICES.txt"
]);
const ALLOWED_APP_DIRS = new Set(["build", "dist"]);

/** Рекурсивно перечисляет файлы папки относительными путями с «/» (для сверки состава сборки). */
function listFilesRecursive(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full, base));
    else if (entry.isFile()) out.push(path.relative(base, full).split(path.sep).join("/"));
  }
  return out.sort();
}

/**
 * Проверяет папку resources/app распакованного/упакованного приложения:
 * только разрешённые файлы в корне, в build/ — строго один server.cjs,
 * в dist/ — ровно те же файлы, что в актуальной сборке desktop/dist.
 */
function validateAppDir(appContentDir, expectedDistFiles) {
  for (const rel of [
    "main.cjs",
    "preload.cjs",
    "updater.cjs",
    "apply-update.ps1",
    "package.json",
    "icon.ico",
    "build/server.cjs",
    "dist/index.html",
    "LICENSE",
    "THIRD-PARTY-NOTICES.txt"
  ]) {
    if (!fs.existsSync(path.join(appContentDir, rel))) {
      throw new Error(`В упакованном приложении отсутствует resources/app/${rel}`);
    }
  }
  for (const entry of fs.readdirSync(appContentDir)) {
    if (!ALLOWED_APP_FILES.has(entry) && !ALLOWED_APP_DIRS.has(entry)) {
      throw new Error(`В resources/app найден неразрешённый файл: ${entry}`);
    }
  }
  const packedBuild = listFilesRecursive(path.join(appContentDir, "build"));
  if (packedBuild.length !== 1 || packedBuild[0] !== "server.cjs") {
    const extra = packedBuild.filter((f) => f !== "server.cjs");
    throw new Error(`В resources/app/build найден неразрешённый файл: ${extra.join(", ") || packedBuild.join(", ")}`);
  }
  const packedDist = listFilesRecursive(path.join(appContentDir, "dist"));
  const packedSet = new Set(packedDist);
  const expectedSet = new Set(expectedDistFiles);
  for (const f of expectedDistFiles) {
    if (!packedSet.has(f)) throw new Error(`В resources/app/dist отсутствует файл сборки: ${f}`);
  }
  for (const f of packedDist) {
    if (!expectedSet.has(f)) throw new Error(`В resources/app/dist найден неразрешённый файл: ${f}`);
  }
}

const LICENSE_FILE_RE = /^(licen[cs]e|copying|notice|ofl)/i;

/**
 * Собирает THIRD-PARTY-NOTICES.txt: перечень production-зависимостей из package-lock.json
 * (они попадают в бандл сервера и интерфейса) и тексты их лицензий из node_modules.
 * Electron и Chromium поставляются со своими LICENSE / LICENSES.chromium.html в корне сборки.
 */
function buildThirdPartyNotices() {
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, "package-lock.json"), "utf8"));
  const entries = [];
  for (const [key, meta] of Object.entries(lock.packages ?? {})) {
    if (!key.startsWith("node_modules/")) continue;
    if (meta.dev || meta.devOptional) continue;
    const dir = path.join(ROOT, key);
    if (!fs.existsSync(dir)) continue;
    const name = key.slice(key.lastIndexOf("node_modules/") + "node_modules/".length);
    const license = Array.isArray(meta.license) ? meta.license.join(" OR ") : meta.license || "UNKNOWN";
    const licenseFiles = fs
      .readdirSync(dir)
      .filter((f) => LICENSE_FILE_RE.test(f) && fs.statSync(path.join(dir, f)).isFile())
      .sort((a, b) => a.localeCompare(b));
    entries.push({ name, version: meta.version ?? "", license, licenseFiles, dir, repository: meta.repository?.url ?? meta.repository ?? "" });
  }
  entries.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));

  const lines = [];
  lines.push("SWEEP (24) — THIRD-PARTY NOTICES");
  lines.push("==================================");
  lines.push("");
  lines.push("This file lists third-party software bundled into the SWEEP (24) desktop build");
  lines.push("(server bundle, web interface and fonts) and reproduces their license texts.");
  lines.push("");
  lines.push("The application itself is licensed under the MIT License — see LICENSE.");
  lines.push("Electron, Chromium and Node.js components are distributed in the root of this");
  lines.push("folder together with their own LICENSE and LICENSES.chromium.html files.");
  lines.push("");
  lines.push("Bundled packages:");
  lines.push("");
  for (const e of entries) {
    lines.push(`  - ${e.name} ${e.version} — ${e.license}${e.repository ? ` — ${e.repository}` : ""}`);
  }
  lines.push("");
  lines.push("======================================================================");
  lines.push("LICENSE TEXTS");
  lines.push("======================================================================");
  for (const e of entries) {
    lines.push("");
    lines.push(`------------------------------------------------------------------------------`);
    lines.push(`${e.name} ${e.version} (${e.license})`);
    lines.push(`------------------------------------------------------------------------------`);
    lines.push("");
    if (e.licenseFiles.length === 0) {
      lines.push("No license text file was shipped in the npm package; the license identifier above");
      lines.push("is taken from the package metadata.");
      continue;
    }
    for (const f of e.licenseFiles) {
      const text = fs.readFileSync(path.join(e.dir, f), "utf8").trim();
      lines.push(`--- ${f} ---`);
      lines.push(text);
      lines.push("");
    }
  }
  lines.push("");
  return lines.join("\n");
}

function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/** Создаёт ZIP с содержимым папки appDir в корне архива. Бросает исключение при любой ошибке. */
function createZip(appDir, zipPath) {
  fs.rmSync(zipPath, { force: true });
  fs.rmSync(`${zipPath}.sha256`, { force: true });
  let res;
  if (process.platform === "win32") {
    const cmd =
      `$ErrorActionPreference = 'Stop'; ` +
      `Compress-Archive -Path ${psQuote(path.join(appDir, "*"))} -DestinationPath ${psQuote(zipPath)} -CompressionLevel Optimal -Force`;
    res = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", cmd], {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024
    });
  } else {
    res = spawnSync("zip", ["-r", "-q", "-9", zipPath, "."], { cwd: appDir, encoding: "utf8" });
  }
  if (res.error) throw new Error(`Не удалось запустить упаковщик ZIP: ${res.error.message}`);
  if (res.status !== 0) {
    throw new Error(`Упаковка ZIP завершилась с кодом ${res.status}: ${(res.stderr || res.stdout || "").trim().slice(0, 800)}`);
  }
  if (!fs.existsSync(zipPath)) throw new Error("ZIP-архив не был создан");
  if (fs.statSync(zipPath).size === 0) throw new Error("ZIP-архив пуст");
}

/** Возвращает список файлов внутри ZIP (пути нормализованы к «/»). */
function listZipEntries(zipPath) {
  let res;
  if (process.platform === "win32") {
    const cmd =
      `$ErrorActionPreference = 'Stop'; ` +
      `Add-Type -AssemblyName System.IO.Compression.FileSystem; ` +
      `$z = [System.IO.Compression.ZipFile]::OpenRead(${psQuote(zipPath)}); ` +
      `try { $z.Entries | ForEach-Object { $_.FullName } } finally { $z.Dispose() }`;
    res = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", cmd], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024
    });
  } else {
    res = spawnSync("unzip", ["-Z1", zipPath], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  }
  if (res.error) throw new Error(`Не удалось прочитать ZIP для проверки: ${res.error.message}`);
  if (res.status !== 0) {
    throw new Error(`Чтение ZIP завершилось с кодом ${res.status}: ${(res.stderr || res.stdout || "").trim().slice(0, 800)}`);
  }
  return res.stdout
    .split(/\r?\n/)
    .map((s) => s.trim().replace(/\\/g, "/").replace(/^\.\//, ""))
    .filter(Boolean);
}

/** Проверяет, что в архиве есть обязательные файлы и нет посторонних файлов в resources/app. */
function validateZip(zipPath) {
  const entries = listZipEntries(zipPath);
  const present = new Set(entries);
  const required = [
    EXE,
    "resources/app/main.cjs",
    "resources/app/preload.cjs",
    "resources/app/updater.cjs",
    "resources/app/apply-update.ps1",
    "resources/app/package.json",
    "resources/app/icon.ico",
    "resources/app/build/server.cjs",
    "resources/app/dist/index.html",
    "resources/app/LICENSE",
    "resources/app/THIRD-PARTY-NOTICES.txt"
  ];
  for (const req of required) {
    if (!present.has(req)) throw new Error(`В ZIP отсутствует обязательный файл: ${req}`);
  }
  const appPrefix = "resources/app/";
  for (const entry of entries) {
    if (!entry.startsWith(appPrefix)) continue;
    const rest = entry.slice(appPrefix.length);
    if (rest === "" || ALLOWED_APP_FILES.has(rest)) continue;
    const firstSegment = rest.split("/")[0];
    if (firstSegment === "build") {
      // В build/ допустим только серверный бандл (и сам каталог как отдельная запись архива)
      if (rest === "build/server.cjs" || rest === "build/") continue;
      throw new Error(`В ZIP найден неразрешённый файл сборки сервера: ${entry}`);
    }
    if (ALLOWED_APP_DIRS.has(firstSegment)) continue;
    throw new Error(`В ZIP найден неразрешённый файл приложения: ${entry}`);
  }
  return entries.length;
}

const zipName = `SWEEP-24-${desktopPkg.version}-win32-x64.zip`;
const zipPath = path.join(OUT, zipName);
const shaPath = `${zipPath}.sha256`;

// Убираем прошлые артефакты до любых проверок, чтобы при сбое preflight не остался устаревший ZIP.
fs.mkdirSync(OUT, { recursive: true });
fs.rmSync(zipPath, { force: true });
fs.rmSync(shaPath, { force: true });

// В desktop/build не должно оставаться ничего, кроме свежего server.cjs.
const desktopBuildDir = path.join(DESKTOP, "build");
const desktopBuildFiles = listFilesRecursive(desktopBuildDir);
if (desktopBuildFiles.length !== 1 || desktopBuildFiles[0] !== "server.cjs") {
  throw new Error(
    `В desktop/build должен находиться только server.cjs, найдено: ${desktopBuildFiles.join(", ") || "пусто"}. Выполните: npm run desktop:build`
  );
}
const expectedDistFiles = listFilesRecursive(path.join(DESKTOP, "dist"));
if (expectedDistFiles.length === 0 || !expectedDistFiles.includes("index.html")) {
  throw new Error("Сборка desktop/dist пуста или не содержит index.html. Выполните: npm run desktop:build");
}

console.log(`[desktop:package] Electron ${electronVersion}, версия приложения ${desktopPkg.version}`);
const started = Date.now();

const staging = fs.mkdtempSync(path.join(os.tmpdir(), "sweep24-package-"));
let appDir;
try {
  for (const file of DESKTOP_FILES) {
    fs.copyFileSync(path.join(DESKTOP, file), path.join(staging, file));
  }
  // Серверная сборка копируется в staging пофайлово: только build/server.cjs.
  fs.mkdirSync(path.join(staging, "build"), { recursive: true });
  fs.copyFileSync(path.join(desktopBuildDir, "server.cjs"), path.join(staging, "build", "server.cjs"));
  fs.cpSync(path.join(DESKTOP, "dist"), path.join(staging, "dist"), { recursive: true });
  fs.copyFileSync(path.join(ROOT, "LICENSE"), path.join(staging, "LICENSE"));
  const notices = buildThirdPartyNotices();
  fs.writeFileSync(path.join(staging, "THIRD-PARTY-NOTICES.txt"), notices, "utf8");

  const appPaths = await packager({
    dir: staging,
    out: OUT,
    name: NAME,
    executableName: "SWEEP-24",
    platform: "win32",
    arch: "x64",
    electronVersion,
    appVersion: desktopPkg.version,
    icon: path.join(DESKTOP, "icon.ico"),
    asar: false,
    overwrite: true,
    prune: false,
    quiet: true,
    win32metadata: {
      CompanyName: "SWEEP (24)",
      FileDescription: "SWEEP (24) — пульт перехвата выгодных объявлений OLX.kz",
      ProductName: "SWEEP (24)",
      InternalName: "SWEEP-24",
      OriginalFilename: "SWEEP-24.exe",
      "requested-execution-level": "asInvoker"
    }
  });
  appDir = appPaths?.[0];
} finally {
  fs.rmSync(staging, { recursive: true, force: true });
}

if (!appDir || !fs.existsSync(appDir)) {
  throw new Error("Electron Packager не вернул папку готового приложения");
}
const exePath = path.join(appDir, EXE);
if (!fs.existsSync(exePath)) {
  throw new Error(`Не найден ${exePath}`);
}

// Проверяем содержимое resources/app до создания архива: только разрешённые файлы,
// в build/ — строго server.cjs, в dist/ — ровно файлы актуальной сборки.
const appContentDir = path.join(appDir, "resources", "app");
validateAppDir(appContentDir, expectedDistFiles);

console.log(`[desktop:package] готово за ${((Date.now() - started) / 1000).toFixed(1)} с: ${appDir}`);
console.log(`[desktop:package] запуск: "${exePath}"`);

// ZIP рядом с папкой — удобно переносить на другой компьютер
try {
  createZip(appDir, zipPath);
  const entryCount = validateZip(zipPath);
  const hash = crypto.createHash("sha256").update(fs.readFileSync(zipPath)).digest("hex").toUpperCase();
  fs.writeFileSync(shaPath, `${hash}  ${zipName}\n`, "utf8");
  console.log(
    `[desktop:package] архив: ${zipPath} (${(fs.statSync(zipPath).size / 1024 / 1024).toFixed(1)} МБ, файлов: ${entryCount})`
  );
  console.log(`[desktop:package] SHA-256: ${hash}`);
  console.log(`[desktop:package] сумма: ${shaPath}`);
} catch (err) {
  fs.rmSync(zipPath, { force: true });
  fs.rmSync(shaPath, { force: true });
  throw err;
}
