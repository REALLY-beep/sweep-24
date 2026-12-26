/**
 * Сборка Windows-установщика SWEEP (24) из уже упакованной portable-папки
 * release/SWEEP-24-win32-x64/ с помощью Inno Setup 6 (ISCC.exe).
 *
 * Запуск: npm run desktop:installer (сначала выполняет desktop:package).
 * На выходе: release/SWEEP-24-Setup-<версия>.exe и рядом контрольная сумма
 * SHA-256 в файле .sha256 (формат «<HASH>  <имя>\n», как у portable ZIP).
 *
 * Установщик per-user (PrivilegesRequired=lowest) ставит приложение в
 * %LOCALAPPDATA%\Programs\SWEEP 24, а свои uninstall-файлы держит вне {app}
 * (%LOCALAPPDATA%\SWEEP 24 Installer), чтобы папка установки оставалась точной
 * копией portable-сборки и встроенное автообновление продолжало работать.
 *
 * Перед компиляцией проверяются манифесты и состав release/SWEEP-24-win32-x64,
 * после компиляции — PE-заголовок MZ, размер, версия в ресурсах exe и SHA-256.
 * Любая ошибка завершает скрипт с ненулевым кодом и удаляет недособранные файлы.
 */

import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "release");
const APP_DIR = path.join(OUT, "SWEEP-24-win32-x64");
const ISS_FILE = path.join(ROOT, "scripts", "installer.iss");
const EXE_NAME = "SWEEP-24.exe";
const MIN_INSTALLER_BYTES = 10 * 1024 * 1024;

const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const desktopPkg = JSON.parse(fs.readFileSync(path.join(ROOT, "desktop", "package.json"), "utf8"));

if (rootPkg.version !== desktopPkg.version) {
  throw new Error(
    `Версии package.json (${rootPkg.version}) и desktop/package.json (${desktopPkg.version}) не совпадают — исправьте манифесты перед сборкой установщика`
  );
}
const version = rootPkg.version;
if (!/^\d+\.\d+\.\d+(?:\.\d+)?$/.test(version)) {
  throw new Error(
    `Версия ${version} не подходит для ресурсов Windows-установщика: ожидается числовая версия вида X.Y.Z или X.Y.Z.W`
  );
}
if (process.platform !== "win32") {
  throw new Error("Сборка Windows-установщика (Inno Setup ISCC.exe) возможна только на Windows");
}

const setupName = `SWEEP-24-Setup-${version}.exe`;
const setupPath = path.join(OUT, setupName);
const shaPath = `${setupPath}.sha256`;

// Убираем прошлые артефакты до проверок, чтобы при сбое не остался устаревший установщик.
fs.mkdirSync(OUT, { recursive: true });
fs.rmSync(setupPath, { force: true });
fs.rmSync(shaPath, { force: true });

if (!fs.existsSync(ISS_FILE)) {
  throw new Error(`Не найден скрипт установщика: ${ISS_FILE}`);
}
if (!fs.existsSync(APP_DIR)) {
  throw new Error(
    `Не найдена portable-сборка ${APP_DIR}. Сначала выполните: npm run desktop:package`
  );
}

const requiredAppFiles = [
  EXE_NAME,
  "locales",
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
for (const rel of requiredAppFiles) {
  const full = path.join(APP_DIR, rel);
  if (!fs.existsSync(full)) {
    throw new Error(
      `В portable-сборке отсутствует ${rel}. Сначала выполните: npm run desktop:package`
    );
  }
}
if (fs.readdirSync(path.join(APP_DIR, "locales")).length === 0) {
  throw new Error("Папка locales в portable-сборке пуста. Сначала выполните: npm run desktop:package");
}
const packagedPkgPath = path.join(APP_DIR, "resources", "app", "package.json");
let packagedPkg;
try {
  packagedPkg = JSON.parse(fs.readFileSync(packagedPkgPath, "utf8"));
} catch (err) {
  throw new Error(`Не удалось прочитать ${packagedPkgPath}: ${err.message}`);
}
if (packagedPkg.version !== version) {
  throw new Error(
    `Папка ${path.relative(ROOT, APP_DIR)} устарела: внутри версия ${packagedPkg.version}, а манифесты — ${version}. Выполните: npm run desktop:package`
  );
}

/** Ищет ISCC.exe: ISCC_PATH, стандартные каталоги Inno Setup и PATH. */
function findIscc() {
  const candidates = [];
  if (process.env.ISCC_PATH) candidates.push(process.env.ISCC_PATH);
  const localAppData = process.env.LOCALAPPDATA;
  const programFiles = process.env.ProgramFiles;
  const programFilesX86 = process.env["ProgramFiles(x86)"];
  const programW6432 = process.env.ProgramW6432;
  for (const base of [localAppData && path.join(localAppData, "Programs"), programFilesX86, programFiles, programW6432]) {
    if (!base) continue;
    for (const dir of ["Inno Setup 7", "Inno Setup 6"]) {
      candidates.push(path.join(base, dir, "ISCC.exe"));
    }
  }
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  const lookup = spawnSync("where.exe", ["ISCC.exe"], { encoding: "utf8", windowsHide: true });
  if (!lookup.error && lookup.status === 0) {
    const found = lookup.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line && fs.existsSync(line));
    if (found) return found;
  }
  throw new Error(
    "Не найден Inno Setup (ISCC.exe). Установите Inno Setup 6+ (https://jrsoftware.org/isdl.php) или укажите путь в переменной окружения ISCC_PATH"
  );
}

function runPowerShell(command, extraEnv = {}) {
  return spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], {
    cwd: ROOT,
    env: { ...process.env, ...extraEnv },
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024
  });
}

function versionParts(raw) {
  const match = String(raw ?? "").trim().match(/^(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?$/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4] ?? 0)];
}

/** Читает ресурс версии готового установщика через FileVersionInfo (PowerShell). */
function readVersionInfo(exePath) {
  const command =
    "$v = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($env:SWEEP_SETUP_EXE); " +
    "[pscustomobject]@{ FileVersion = $v.FileVersion; ProductVersion = $v.ProductVersion; " +
    "ProductName = $v.ProductName; FileDescription = $v.FileDescription } | ConvertTo-Json -Compress";
  const res = runPowerShell(command, { SWEEP_SETUP_EXE: exePath });
  if (res.error) {
    throw new Error(`Не удалось проверить ресурс версии установщика: ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Error(
      `Не удалось прочитать ресурс версии установщика (код ${res.status}): ${(res.stderr || res.stdout || "").trim().slice(0, 800)}`
    );
  }
  try {
    return JSON.parse(res.stdout.trim());
  } catch {
    throw new Error(`Неожиданный ответ при проверке версии установщика: ${res.stdout.trim().slice(0, 300)}`);
  }
}

const iscc = findIscc();
console.log(`[desktop:installer] версия ${version}; компилятор: ${iscc}`);
console.log("[desktop:installer] компиляция scripts/installer.iss ...");
const started = Date.now();

try {
  const compile = spawnSync(iscc, ["/Qp", `/DAppVersion=${version}`, ISS_FILE], {
    cwd: ROOT,
    stdio: "inherit",
    windowsHide: true
  });
  if (compile.error) {
    throw new Error(`Не удалось запустить ISCC.exe: ${compile.error.message}`);
  }
  if (compile.status !== 0) {
    throw new Error(`Компиляция установщика завершилась с кодом ${compile.status}`);
  }

  if (!fs.existsSync(setupPath)) {
    throw new Error(`ISCC завершился успешно, но файл установщика не найден: ${setupPath}`);
  }
  const size = fs.statSync(setupPath).size;
  if (size < MIN_INSTALLER_BYTES) {
    throw new Error(
      `Установщик подозрительно мал: ${(size / 1024 / 1024).toFixed(2)} МБ (ожидается не меньше ${MIN_INSTALLER_BYTES / 1024 / 1024} МБ)`
    );
  }

  // PE-заголовок: установщик обязан быть Windows-исполняемым файлом.
  const fd = fs.openSync(setupPath, "r");
  let header;
  try {
    header = Buffer.alloc(2);
    fs.readSync(fd, header, 0, 2, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (header[0] !== 0x4d || header[1] !== 0x5a) {
    throw new Error(`Файл ${setupName} не является PE-исполняемым (ожидался заголовок MZ)`);
  }

  // Inno Setup дополняет строковые поля ресурса версии пробелами до фиксированной длины.
  const field = (value) => String(value ?? "").trim();
  const info = readVersionInfo(setupPath);
  const fileVersion = field(info.FileVersion);
  const productVersion = field(info.ProductVersion);
  const productName = field(info.ProductName);
  const expected = versionParts(version);
  const fileParts = versionParts(fileVersion);
  const productParts = versionParts(productVersion);
  const same = (a, b) => a && b && a.every((part, i) => part === b[i]);
  if (!same(fileParts, expected) || !same(productParts, expected)) {
    throw new Error(
      `Версия в ресурсах установщика не совпадает с ${version}: FileVersion=${fileVersion}, ProductVersion=${productVersion}`
    );
  }
  if (productName !== "SWEEP (24)") {
    throw new Error(`Неожиданное имя продукта в ресурсах установщика: ${productName}`);
  }

  const hash = crypto.createHash("sha256").update(fs.readFileSync(setupPath)).digest("hex").toUpperCase();
  const shaContent = `${hash}  ${setupName}\n`;
  fs.writeFileSync(shaPath, shaContent, "utf8");
  if (fs.readFileSync(shaPath, "utf8") !== shaContent) {
    throw new Error("Не удалось проверить запись файла контрольной суммы установщика");
  }

  console.log(
    `[desktop:installer] готово за ${((Date.now() - started) / 1000).toFixed(1)} с: ${setupPath} (${(size / 1024 / 1024).toFixed(1)} МБ)`
  );
  console.log(`[desktop:installer] версия в ресурсах: ${fileVersion} / ${productVersion}`);
  console.log(`[desktop:installer] SHA-256: ${hash}`);
  console.log(`[desktop:installer] сумма: ${shaPath}`);
} catch (err) {
  fs.rmSync(setupPath, { force: true });
  fs.rmSync(shaPath, { force: true });
  throw err;
}
