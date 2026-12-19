/**
 * SWEEP (24) — мягкое автообновление portable-сборки Windows.
 *
 * Модуль не зависит от Electron и тестируется обычным Node.js: main.cjs передаёт ему
 * fetch (electron net.fetch), пути и колбэки. Схема:
 *   1) check()    — запрос последнего стабильного релиза GitHub (без токенов);
 *   2) download() — потоковая загрузка ZIP, сверка размера, digest GitHub и файла .sha256,
 *                   безопасная распаковка через apply-update.ps1 во временную папку рядом
 *                   с приложением и проверка структуры будущей сборки;
 *   3) apply()    — согласованная резервная копия базы, запуск независимого PowerShell-helper
 *                   и штатное завершение приложения; helper переименовывает старую папку в
 *                   резервную, ставит новую на её место и ждёт подтверждения запуска;
 *   4) confirmStarted() — новая версия после загрузки пульта подтверждает старт; helper
 *                   завершает транзакцию, после чего старая папка (если в ней не было
 *                   пользовательских файлов) и резервная копия базы удаляются. Если новая
 *                   версия не подтвердила запуск, helper сам возвращает старую папку и базу.
 *
 * Данные пользователя (%APPDATA%/SWEEP 24) при обновлении не перемещаются и не теряются.
 */

"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");

const REPO = "REALLY-beep/sweep-24";
const RELEASES_PAGE = `https://github.com/${REPO}/releases`;
const LATEST_API = `https://api.github.com/repos/${REPO}/releases/latest`;
const BACKUP_PREFIX = "https://github.com/" + REPO + "/releases/download/";
const USER_AGENT = "SWEEP-24-updater";
const CHECK_TTL_MS = 10 * 60_000;
const CHECK_TIMEOUT_MS = 12_000;
const CHECKSUM_TIMEOUT_MS = 15_000;
const CONNECT_TIMEOUT_MS = 30_000;
const PREPARE_TIMEOUT_MS = 180_000;
const MAX_DOWNLOAD_BYTES = 600 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 800 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 6000;
const DEFAULT_CONFIRM_TIMEOUT_SEC = 45;
const DEFAULT_OLD_PROCESS_TIMEOUT_SEC = 60;
const LAUNCHER_TIMEOUT_MS = 20_000;
const DEFAULT_HELPER_CONFIRM_TIMEOUT_MS = 15_000;
const DEFAULT_CONFIRM_CLEANUP_DELAY_MS = 800;
const DOWNLOAD_VOLUME_RESERVE = 40 * 1024 * 1024;
const MIN_STAGING_FREE = 700 * 1024 * 1024;
const RELEASE_NOTES_LIMIT = 3000;
const EXE_NAME = "SWEEP-24.exe";
const DB_FILES = ["sweep.db", "sweep-demo.db"];

const APP_ROOT_FILES = new Set([
  "main.cjs",
  "preload.cjs",
  "updater.cjs",
  "apply-update.ps1",
  "package.json",
  "icon.ico",
  "LICENSE",
  "THIRD-PARTY-NOTICES.txt"
]);
const APP_ROOT_DIRS = new Set(["build", "dist"]);
const REQUIRED_APP_FILES = [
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
];

class CancelledError extends Error {}

function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function readJsonFile(file) {
  try {
    if (!fs.existsSync(file)) return null;
    const raw = stripBom(fs.readFileSync(file, "utf8"));
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, file);
}

function removeQuiet(target) {
  try {
    fs.rmSync(target, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

function isDir(target) {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function isFile(target) {
  try {
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
}

function isInsideDir(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function formatMb(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(0)} МБ`;
}

function errorMessage(err, fallback) {
  if (err instanceof Error && err.message) return err.message;
  const text = String(err ?? "").trim();
  return text || fallback;
}

/* ─────────── SemVer и разбор релиза ─────────── */

function parseStableVersion(raw) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(raw ?? "").trim());
  if (!m) return null;
  const parts = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (parts.some((n) => !Number.isSafeInteger(n) || n < 0)) return null;
  return parts;
}

function compareVersions(a, b) {
  const pa = parseStableVersion(a);
  const pb = parseStableVersion(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

function isNewerVersion(candidate, current) {
  return compareVersions(candidate, current) > 0;
}

function expectedZipName(version) {
  return `SWEEP-24-${version}-win32-x64.zip`;
}

function isAllowedAssetUrl(url) {
  if (typeof url !== "string") return false;
  try {
    const u = new URL(url);
    return u.protocol === "https:" && u.hostname === "github.com" && u.pathname.startsWith(new URL(BACKUP_PREFIX).pathname);
  } catch {
    return false;
  }
}

function normalizeRelease(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("GitHub вернул некорректный ответ при проверке обновлений.");
  }
  if (raw.draft === true || raw.prerelease === true) {
    throw new Error("Последний релиз на GitHub — черновик или пререлиз; стабильного обновления пока нет.");
  }
  const tag = typeof raw.tag_name === "string" ? raw.tag_name.trim() : "";
  const version = parseStableVersion(tag);
  if (!version) throw new Error("В последнем релизе GitHub нет стабильной версии вида vX.Y.Z.");
  const versionText = `${version[0]}.${version[1]}.${version[2]}`;
  const zipName = expectedZipName(versionText);
  const sumName = `${zipName}.sha256`;

  const assets = Array.isArray(raw.assets) ? raw.assets : [];
  const findAsset = (name) => assets.find((a) => a && typeof a === "object" && a.name === name) ?? null;
  const pickAsset = (asset) => {
    if (!asset) return { name: null, url: null, size: null, digest: null };
    const url = isAllowedAssetUrl(asset.browser_download_url) ? asset.browser_download_url : null;
    if (!url) return { name: null, url: null, size: null, digest: null };
    const size =
      typeof asset.size === "number" && Number.isFinite(asset.size) && asset.size > 0 && asset.size <= MAX_DOWNLOAD_BYTES
        ? Math.floor(asset.size)
        : null;
    const digestRaw = typeof asset.digest === "string" ? asset.digest.trim().toLowerCase() : "";
    const digest = /^sha256:[0-9a-f]{64}$/.test(digestRaw) ? digestRaw.slice("sha256:".length) : null;
    return { name: asset.name, url, size, digest };
  };
  const zip = pickAsset(findAsset(zipName));
  const sum = pickAsset(findAsset(sumName));

  const notesRaw = typeof raw.body === "string" ? raw.body.replace(/\r\n/g, "\n").trim() : "";
  const notes = notesRaw.length > RELEASE_NOTES_LIMIT ? `${notesRaw.slice(0, RELEASE_NOTES_LIMIT).trimEnd()}…` : notesRaw;
  const publishedRaw = typeof raw.published_at === "string" ? raw.published_at : null;
  const publishedAt = publishedRaw && !Number.isNaN(Date.parse(publishedRaw)) ? new Date(publishedRaw).toISOString() : null;

  let releaseUrl = `https://github.com/${REPO}/releases/tag/${encodeURIComponent(tag)}`;
  if (typeof raw.html_url === "string") {
    try {
      const u = new URL(raw.html_url);
      if (u.protocol === "https:" && u.hostname === "github.com" && u.pathname.startsWith(`/${REPO}/releases/tag/`)) {
        releaseUrl = u.toString();
      }
    } catch {
      // оставляем каноническую ссылку
    }
  }

  return {
    version: versionText,
    tag,
    name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : `SWEEP (24) v${versionText}`,
    url: releaseUrl,
    publishedAt,
    notes,
    assetName: zip.name,
    assetSize: zip.size,
    assetDigest: zip.digest,
    downloadUrl: zip.url,
    checksumAssetName: sum.name,
    checksumUrl: sum.url,
    checksumSize: sum.size
  };
}

function hasUsableAsset(release) {
  if (!release || !release.downloadUrl || !release.assetSize) return false;
  return Boolean(release.assetDigest || release.checksumUrl);
}

function psSingleQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * Готовит -EncodedCommand для короткоживущего PowerShell-лаунчера.
 *
 * Запускать powershell.exe напрямую с detached: true нельзя: Windows PowerShell 5.1
 * без консоли (DETACHED_PROCESS) молча завершается с кодом 0, не выполнив скрипт.
 * Поэтому лаунчер (обычный скрытый процесс) через Start-Process (ShellExecuteEx)
 * поднимает независимый скрытый помощник, который переживает выход приложения и
 * получает собственный рабочий каталог и окружение.
 */
function buildSwitchLauncher(helperPath, manifestPath, workingDir) {
  const script = [
    `$helper = ${psSingleQuote(helperPath)}`,
    `$manifest = ${psSingleQuote(manifestPath)}`,
    `$workDir = ${psSingleQuote(workingDir)}`,
    "$argList = @('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File', ('\"' + $helper + '\"'), '-Action', 'Switch', '-Manifest', ('\"' + $manifest + '\"'))",
    "Start-Process -FilePath 'powershell.exe' -ArgumentList $argList -WorkingDirectory $workDir -WindowStyle Hidden | Out-Null"
  ].join("; ");
  return Buffer.from(script, "utf16le").toString("base64");
}

function parseChecksumFile(text, expectedName) {
  const lines = stripBom(String(text ?? ""))
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return { ok: false, error: "Файл контрольной суммы .sha256 пуст." };
  const m = /^([0-9a-fA-F]{64})(?:\s+\*?(.+?))?\s*$/.exec(lines[0]);
  if (!m) return { ok: false, error: "Файл контрольной суммы .sha256 имеет неверный формат." };
  const name = m[2] ? m[2].trim().replace(/^\.\//, "") : null;
  if (name && name !== expectedName) {
    return { ok: false, error: "Имя архива в файле .sha256 не совпадает с именем скачанного ZIP." };
  }
  return { ok: true, hash: m[1].toLowerCase() };
}

/* ─────────── Проверка структуры и поддержки ─────────── */

function isKnownTopLevel(name) {
  const lower = name.toLowerCase();
  const fixed = new Set([
    "locales",
    "resources",
    EXE_NAME.toLowerCase(),
    "license",
    "licenses.chromium.html",
    "version",
    "icudtl.dat",
    "resources.pak",
    "snapshot_blob.bin",
    "v8_context_snapshot.bin",
    "ffmpeg.dll",
    "d3dcompiler_47.dll",
    "dxcompiler.dll",
    "electron_wer.dll",
    "vk_swiftshader.dll",
    "vk_swiftshader_icd.json",
    "vulkan-1.dll",
    "libegl.dll",
    "libglesv2.dll"
  ]);
  if (fixed.has(lower)) return true;
  return (
    /^chrome_\d+_percent\.pak$/.test(lower) ||
    /^d3dcompiler_\d+\.dll$/.test(lower) ||
    /^vulkan-\d+\.dll$/.test(lower) ||
    /^vk_swiftshader.*\.(dll|json)$/.test(lower)
  );
}

/**
 * Есть ли в папке установленной версии что-то, чего не было в исходной portable-сборке.
 * Если да, резервную папку нельзя удалять автоматически после успешного обновления.
 */
function hasUserExtras(installDir) {
  let entries;
  try {
    entries = fs.readdirSync(installDir, { withFileTypes: true });
  } catch {
    return true;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isFile()) return true;
    if (!isKnownTopLevel(entry.name)) return true;
  }
  try {
    const resources = fs.readdirSync(path.join(installDir, "resources"), { withFileTypes: true });
    for (const entry of resources) {
      if (entry.name === "app" && entry.isDirectory()) {
        const appEntries = fs.readdirSync(path.join(installDir, "resources", "app"), { withFileTypes: true });
        for (const appEntry of appEntries) {
          if (appEntry.isFile() && APP_ROOT_FILES.has(appEntry.name)) continue;
          if (appEntry.isDirectory() && APP_ROOT_DIRS.has(appEntry.name)) continue;
          return true;
        }
      } else if (entry.name === "default_app.asar" && entry.isFile()) {
        continue;
      } else {
        return true;
      }
    }
  } catch {
    return true;
  }
  return false;
}

function listTree(dir, base = dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`В распакованной сборке найден симлинк: ${path.relative(base, full)}`);
    if (entry.isDirectory()) listTree(full, base, out);
    else if (entry.isFile()) out.push(path.relative(base, full).split(path.sep).join("/"));
  }
  return out;
}

/** Проверяет, что распакованная новая версия действительно является полной сборкой SWEEP (24) нужной версии. */
function validatePreparedApp(stagingDir, expectedVersion) {
  if (!isDir(stagingDir)) throw new Error("Папка подготовленного обновления не найдена.");
  const exe = path.join(stagingDir, EXE_NAME);
  if (!isFile(exe)) throw new Error(`В архиве обновления нет ${EXE_NAME}.`);
  const appDir = path.join(stagingDir, "resources", "app");
  if (!isDir(appDir)) throw new Error("В архиве обновления нет папки resources/app.");
  for (const rel of REQUIRED_APP_FILES) {
    if (!isFile(path.join(appDir, rel))) throw new Error(`В архиве обновления отсутствует обязательный файл: ${rel}.`);
  }
  let pkg;
  try {
    pkg = JSON.parse(stripBom(fs.readFileSync(path.join(appDir, "package.json"), "utf8")));
  } catch {
    throw new Error("В архиве обновления повреждён resources/app/package.json.");
  }
  if (!pkg || pkg.name !== "sweep-24-desktop") throw new Error("Архив обновления содержит чужой package.json.");
  if (pkg.version !== expectedVersion) {
    throw new Error(`Версия в архиве (${String(pkg.version)}) не совпадает с версией релиза (${expectedVersion}).`);
  }
  for (const entry of fs.readdirSync(appDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error(`В resources/app найден симлинк: ${entry.name}`);
    if (entry.isDirectory() && APP_ROOT_DIRS.has(entry.name)) continue;
    if (entry.isFile() && APP_ROOT_FILES.has(entry.name)) continue;
    throw new Error(`В resources/app найден неразрешённый файл: ${entry.name}`);
  }
  const buildFiles = listTree(path.join(appDir, "build"));
  if (buildFiles.length !== 1 || buildFiles[0] !== "server.cjs") {
    throw new Error("В resources/app/build должны находиться только server.cjs.");
  }
  const distFiles = listTree(path.join(appDir, "dist"));
  if (!distFiles.includes("index.html")) throw new Error("В resources/app/dist отсутствует index.html.");
  // Корневые элементы staging: exe, resources и остальные файлы Electron; симлинков быть не должно.
  for (const entry of fs.readdirSync(stagingDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error(`В архиве обновления найден симлинк: ${entry.name}`);
  }
  return true;
}

/** Проверяет, поддерживается ли автоматическая установка в данной конфигурации. */
function checkSupport(opts) {
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const isPackaged = Boolean(opts.isPackaged);
  const installDir = path.resolve(opts.installDir);
  const userData = path.resolve(opts.userData);
  if (platform !== "win32") {
    return { supported: false, reason: "Автоматическое обновление доступно только в настольной версии для Windows." };
  }
  if (arch !== "x64") {
    return { supported: false, reason: "Автоматическое обновление поддерживается только для сборки Windows x64." };
  }
  if (!isPackaged) {
    return { supported: false, reason: "Автообновление работает только в установленной настольной версии, не в режиме разработки." };
  }
  if (
    path.resolve(installDir) === userData ||
    isInsideDir(installDir, userData) ||
    path.resolve(userData).toLowerCase().startsWith(`${installDir.toLowerCase()}${path.sep}`)
  ) {
    return {
      supported: false,
      reason: "Папка данных находится внутри папки программы — автоматическая замена небезопасна. Скачайте новую версию вручную с GitHub."
    };
  }
  if (!opts.helperSourcePath || !isFile(opts.helperSourcePath)) {
    return { supported: false, reason: "В сборке отсутствует помощник обновления. Скачайте новую версию вручную с GitHub." };
  }
  const parentDir = path.dirname(installDir);
  const probe = path.join(parentDir, `.sweep-write-test-${process.pid}-${crypto.randomBytes(4).toString("hex")}`);
  try {
    fs.writeFileSync(probe, "ok", { encoding: "utf8", flag: "wx" });
  } catch {
    return {
      supported: false,
      reason: "Нет прав на запись рядом с папкой программы. Скачайте новую версию вручную с GitHub и распакуйте её в доступное место."
    };
  } finally {
    try {
      fs.rmSync(probe, { force: true });
    } catch {
      // необязательный пробный файл
    }
  }
  return { supported: true, reason: null };
}

function fetchWithTimeout(fetchImpl, url, init, timeoutMs, timeoutMessage, externalSignal) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  timer.unref?.();
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }
  return Promise.resolve()
    .then(() => fetchImpl(url, { ...init, signal: controller.signal }))
    .catch((err) => {
      if (externalSignal && externalSignal.aborted) throw new CancelledError("cancelled");
      if (timedOut) throw new Error(timeoutMessage);
      throw new Error(errorMessage(err, timeoutMessage));
    })
    .finally(() => {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    });
}

async function fetchLatestRelease(fetchImpl, timeoutMs) {
  const res = await fetchWithTimeout(
    fetchImpl,
    LATEST_API,
    {
      method: "GET",
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": USER_AGENT
      }
    },
    timeoutMs,
    "GitHub не ответил вовремя. Проверьте подключение к интернету и повторите попытку."
  );
  if (!res.ok) {
    if (res.status === 404) throw new Error("На GitHub пока нет опубликованных релизов SWEEP (24).");
    if (res.status === 403 || res.status === 429) {
      const remaining = res.headers.get("x-ratelimit-remaining");
      if (res.status === 429 || remaining === "0") {
        throw new Error("GitHub временно ограничил число проверок обновлений. Повторите попытку через несколько минут.");
      }
      throw new Error("GitHub временно отклонил проверку обновлений. Повторите попытку позже.");
    }
    throw new Error(`GitHub вернул ошибку HTTP ${res.status} при проверке обновлений.`);
  }
  let raw;
  try {
    raw = await res.json();
  } catch {
    throw new Error("GitHub вернул некорректный ответ при проверке обновлений.");
  }
  return normalizeRelease(raw);
}

function ensureFreeSpace(dir, requiredBytes, label) {
  try {
    const st = fs.statfsSync(dir);
    const free = Number(st.bavail) * Number(st.bsize);
    if (Number.isFinite(free) && free > 0 && free < requiredBytes) {
      throw new Error(
        `Недостаточно свободного места для ${label}: нужно около ${formatMb(requiredBytes)}, свободно ${formatMb(free)}.`
      );
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("Недостаточно свободного места")) throw err;
    // statfs недоступен на некоторых ФС — не блокируем обновление
  }
}

function readLastResult(file) {
  const raw = readJsonFile(file);
  if (
    raw &&
    (raw.status === "success" || raw.status === "rolled-back" || raw.status === "failed") &&
    typeof raw.fromVersion === "string" &&
    typeof raw.toVersion === "string"
  ) {
    return {
      status: raw.status,
      fromVersion: raw.fromVersion,
      toVersion: raw.toVersion,
      at: typeof raw.at === "number" ? raw.at : 0,
      message: typeof raw.message === "string" ? raw.message : "",
      backupKept: Boolean(raw.backupKept)
    };
  }
  return null;
}

/* ─────────── Обновлятор ─────────── */

function createUpdater(options) {
  const currentVersion = String(options.currentVersion ?? "0.0.0");
  const userData = path.resolve(options.userData);
  const installDir = path.resolve(options.installDir);
  const parentDir = path.dirname(installDir);
  const helperSourcePath = path.resolve(options.helperSourcePath);
  const fetchImpl = options.fetchImpl;
  const log = options.log ?? (() => {});
  const onState = options.onState ?? (() => {});
  const now = options.now ?? (() => Date.now());
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const isPackaged = options.isPackaged ?? false;
  const powershellPath = options.powershellPath ?? "powershell.exe";
  const requestQuit = options.requestQuit ?? (() => {});
  const prepareDbBackup = options.prepareDbBackup ?? (async () => {});
  const processId = options.processId ?? process.pid;
  const confirmTimeoutSec = options.confirmTimeoutSec ?? DEFAULT_CONFIRM_TIMEOUT_SEC;
  const oldProcessTimeoutSec = options.oldProcessTimeoutSec ?? DEFAULT_OLD_PROCESS_TIMEOUT_SEC;
  const helperConfirmTimeoutMs = options.helperConfirmTimeoutMs ?? DEFAULT_HELPER_CONFIRM_TIMEOUT_MS;
  const confirmCleanupDelayMs = options.confirmCleanupDelayMs ?? DEFAULT_CONFIRM_CLEANUP_DELAY_MS;
  const spawnImpl = options.spawnImpl ?? spawn;

  const updatesDir = path.join(userData, "updates");
  fs.mkdirSync(updatesDir, { recursive: true });

  const transactionPath = path.join(updatesDir, "transaction.json");
  const switchResultPath = path.join(updatesDir, "switch-result.json");
  const switchManifestPath = path.join(updatesDir, "switch-manifest.json");
  const prepareResultPath = path.join(updatesDir, "prepare-result.json");
  const prepareManifestPath = path.join(updatesDir, "prepare-manifest.json");
  const confirmPath = path.join(updatesDir, "update-confirm.json");
  const lastResultPath = path.join(updatesDir, "last-result.json");
  const helperLogPath = path.join(updatesDir, "updater.log");
  const helperCopyPath = path.join(updatesDir, "apply-update.ps1");

  const support = options.support ?? checkSupport({ platform, arch, isPackaged, installDir, userData, helperSourcePath });

  let releaseMeta = null;
  let checkedAt = null;
  let transaction = null;
  let pendingConfirmId = null;
  let checkPromise = null;
  let downloadPromise = null;
  let opSeq = 0;
  let cancelRequested = false;
  let abortController = null;
  let activeChild = null;
  let lastProgressEmit = 0;

  const state = {
    phase: "idle",
    supported: support.supported,
    currentVersion,
    latestVersion: null,
    updateAvailable: false,
    releaseUrl: null,
    releaseName: null,
    releaseNotes: null,
    publishedAt: null,
    assetName: null,
    receivedBytes: 0,
    totalBytes: 0,
    percent: null,
    checkedAt: null,
    error: null,
    message: null,
    blockedReason: support.reason,
    lastResult: readLastResult(lastResultPath)
  };

  function publicState() {
    const busy = ["checking", "downloading", "verifying", "preparing", "applying"].includes(state.phase);
    const canCheck = !busy;
    const canDownload =
      support.supported &&
      state.phase === "available" &&
      state.updateAvailable &&
      hasUsableAsset(releaseMeta);
    const canCancel = ["downloading", "verifying", "preparing"].includes(state.phase) && !cancelRequested;
    const canApply =
      support.supported &&
      state.phase === "ready" &&
      Boolean(transaction && transaction.phase === "prepared" && transaction.newVersion === state.latestVersion);
    return {
      ...state,
      percent: state.totalBytes > 0 ? Math.min(100, Math.round((state.receivedBytes / state.totalBytes) * 1000) / 10) : state.percent,
      canCheck,
      canDownload,
      canCancel,
      canApply
    };
  }

  function emit(force = true) {
    if (!force) {
      const t = now();
      if (t - lastProgressEmit < 120) return;
      lastProgressEmit = t;
    } else {
      lastProgressEmit = now();
    }
    try {
      onState(publicState());
    } catch (err) {
      log(`[updater] ошибка отправки состояния: ${errorMessage(err, "неизвестно")}`);
    }
  }

  function setState(patch, force = true) {
    Object.assign(state, patch);
    emit(force);
  }

  function applyReleaseState(rel, at) {
    state.latestVersion = rel.version;
    state.updateAvailable = isNewerVersion(rel.version, currentVersion);
    state.releaseUrl = rel.url;
    state.releaseName = rel.name;
    state.releaseNotes = rel.notes;
    state.publishedAt = rel.publishedAt;
    state.assetName = rel.assetName;
    state.checkedAt = typeof at === "number" ? at : checkedAt;
  }

  function applyTransactionState(tx) {
    state.latestVersion = tx.newVersion;
    state.updateAvailable = isNewerVersion(tx.newVersion, currentVersion);
    state.releaseUrl = tx.releaseUrl ?? RELEASES_PAGE;
    state.releaseName = tx.releaseName ?? null;
    state.releaseNotes = tx.releaseNotes ?? null;
    state.publishedAt = tx.publishedAt ?? null;
    state.assetName = tx.assetName ?? null;
    state.checkedAt = typeof tx.updatedAt === "number" ? tx.updatedAt : null;
    state.receivedBytes = 0;
    state.totalBytes = 0;
    state.percent = null;
  }

  function safeStaging(tx) {
    return (
      typeof tx.stagingDir === "string" &&
      path.dirname(path.resolve(tx.stagingDir)) === parentDir &&
      path.basename(path.resolve(tx.stagingDir)).startsWith(".sweep-update-") &&
      isInsideDir(parentDir, tx.stagingDir)
    );
  }

  function safeBackup(tx) {
    return (
      typeof tx.backupDir === "string" &&
      path.dirname(path.resolve(tx.backupDir)) === parentDir &&
      path.basename(path.resolve(tx.backupDir)).startsWith(".sweep-backup-") &&
      isInsideDir(parentDir, tx.backupDir)
    );
  }

  function safeDbBackup(tx) {
    return (
      typeof tx.dbBackupDir === "string" &&
      path.dirname(path.resolve(tx.dbBackupDir)) === updatesDir &&
      path.basename(path.resolve(tx.dbBackupDir)).startsWith("db-backup-") &&
      isInsideDir(updatesDir, tx.dbBackupDir)
    );
  }

  function removeTransactionScratch() {
    for (const file of [
      transactionPath,
      switchResultPath,
      switchManifestPath,
      prepareResultPath,
      prepareManifestPath,
      confirmPath
    ]) {
      try {
        fs.rmSync(file, { force: true });
      } catch {
        // необязательный служебный файл
      }
    }
  }

  function cleanupTransactionArtifacts(tx, opts = {}) {
    if (!tx) return;
    if (opts.removeStaging !== false && safeStaging(tx)) removeQuiet(tx.stagingDir);
    if (opts.removeBackup && safeBackup(tx)) removeQuiet(tx.backupDir);
    if (opts.removeDbBackup && safeDbBackup(tx)) removeQuiet(tx.dbBackupDir);
    if (opts.removeZip && typeof tx.assetName === "string" && /^SWEEP-24-[\w.-]+-win32-x64\.zip$/.test(tx.assetName)) {
      try {
        fs.rmSync(path.join(updatesDir, tx.assetName), { force: true });
      } catch {
        // ignore
      }
    }
    if (opts.removeScratch !== false) removeTransactionScratch();
  }

  function writeLastResult(result) {
    state.lastResult = result;
    try {
      writeJsonAtomic(lastResultPath, result);
    } catch (err) {
      log(`[updater] не удалось сохранить итог обновления: ${errorMessage(err, "неизвестно")}`);
    }
  }

  function discardPrepared() {
    if (!transaction) return;
    const tx = transaction;
    transaction = null;
    cleanupTransactionArtifacts(tx, { removeStaging: true, removeBackup: false, removeDbBackup: false, removeScratch: true });
    if (isFile(transactionPath)) {
      try {
        fs.rmSync(transactionPath, { force: true });
      } catch {
        // ignore
      }
    }
  }

  /* ─────────── Восстановление после перезапуска ─────────── */

  function recoverFromDisk() {
    const saved = readJsonFile(transactionPath);
    if (!saved || typeof saved.id !== "string" || typeof saved.newVersion !== "string" || typeof saved.oldVersion !== "string") {
      try {
        fs.rmSync(transactionPath, { force: true });
      } catch {
        // ignore
      }
      return;
    }

    if (saved.phase === "prepared") {
      const stillValid =
        currentVersion === saved.oldVersion &&
        isNewerVersion(saved.newVersion, currentVersion) &&
        !isNewerVersion(currentVersion, saved.newVersion) &&
        safeStaging(saved) &&
        isDir(saved.stagingDir) &&
        safeBackup(saved) &&
        !isDir(saved.backupDir);
      if (stillValid) {
        try {
          validatePreparedApp(saved.stagingDir, saved.newVersion);
          transaction = saved;
          applyTransactionState(saved);
          state.phase = "ready";
          state.error = null;
          state.message = `Обновление ${saved.newVersion} готово к установке.`;
          log(`[updater] найдено подготовленное обновление ${saved.newVersion}`);
          return;
        } catch (err) {
          log(`[updater] подготовленное обновление повреждено: ${errorMessage(err, "неизвестно")}`);
        }
      }
      cleanupTransactionArtifacts(saved, { removeStaging: true, removeBackup: false, removeDbBackup: false, removeScratch: true });
      removeQuiet(transactionPath);
      state.phase = "idle";
      return;
    }

    if (saved.phase === "applying") {
      const result = readJsonFile(switchResultPath);
      const resultForTx = result && result.id === saved.id ? result : null;
      if (currentVersion === saved.newVersion) {
        // Запущена новая версия: подтверждение отправит main после загрузки пульта.
        transaction = saved;
        pendingConfirmId = saved.id;
        applyTransactionState(saved);
        state.phase = "applying";
        state.message = "Подтверждаем запуск обновления…";
        log(`[updater] запущена новая версия ${currentVersion}, ожидаем подтверждения интерфейса`);
        return;
      }
      if (currentVersion === saved.oldVersion) {
        const stage = resultForTx ? String(resultForTx.stage ?? "") : "";
        const rolledBack = stage === "rolled-back";
        const reason = resultForTx && typeof resultForTx.error === "string" && resultForTx.error ? resultForTx.error : null;
        const backupExists = safeBackup(saved) && isDir(saved.backupDir);
        let text;
        if (rolledBack) {
          text = `Обновление ${saved.newVersion} не установлено — автоматически восстановлена версия ${saved.oldVersion}.`;
        } else if (backupExists) {
          text = `Обновление ${saved.newVersion} не установлено. Работает версия ${saved.oldVersion}; резервная папка сохранена рядом с программой.${reason ? ` Причина: ${reason.slice(0, 240)}` : ""}`;
        } else {
          text = `Обновление ${saved.newVersion} не установлено. Работает версия ${saved.oldVersion}.${reason ? ` Причина: ${reason.slice(0, 240)}` : ""}`;
        }
        const lastResult = {
          status: rolledBack ? "rolled-back" : "failed",
          fromVersion: saved.oldVersion,
          toVersion: saved.newVersion,
          at: now(),
          message: text,
          backupKept: backupExists
        };
        writeLastResult(lastResult);
        log(`[updater] восстановление после обновления: ${text}`);
        const removeDbBackup =
          !backupExists || stage === "rolled-back" || stage === "failed-before-backup" || stage === "old-process-alive" || stage === "failed";
        cleanupTransactionArtifacts(saved, {
          removeStaging: true,
          removeBackup: false,
          removeDbBackup,
          removeScratch: true
        });
        removeQuiet(transactionPath);
        state.phase = "idle";
        state.latestVersion = null;
        state.updateAvailable = false;
        state.releaseUrl = null;
        state.releaseName = null;
        state.releaseNotes = null;
        state.publishedAt = null;
        state.assetName = null;
        state.checkedAt = null;
        state.error = null;
        state.message = "Проверьте обновления, чтобы повторить попытку.";
        return;
      }
      // Запущена неизвестная версия — не трогаем резервные папки, только фиксируем факт.
      const lastResult = {
        status: "failed",
        fromVersion: saved.oldVersion,
        toVersion: saved.newVersion,
        at: now(),
        message: `Состояние обновления не определено: запущена версия ${currentVersion}.`
      };
      writeLastResult(lastResult);
      transaction = null;
      removeQuiet(transactionPath);
      state.phase = "idle";
      return;
    }

    // Неизвестная фаза транзакции — считаем её устаревшей.
    cleanupTransactionArtifacts(saved, { removeStaging: false, removeBackup: false, removeDbBackup: false, removeScratch: true });
    removeQuiet(transactionPath);
  }

  recoverFromDisk();

  /* ─────────── Проверка обновлений ─────────── */

  async function check(arg) {
    const refresh = Boolean(arg && arg.refresh === true);
    if (["downloading", "verifying", "preparing", "applying"].includes(state.phase)) return publicState();
    if (checkPromise) return checkPromise;
    const t = now();
    if (
      !refresh &&
      checkedAt != null &&
      releaseMeta &&
      t - checkedAt < CHECK_TTL_MS &&
      ["up-to-date", "available", "ready"].includes(state.phase)
    ) {
      return publicState();
    }

    checkPromise = (async () => {
      const prevPhase = state.phase;
      setState({ phase: "checking", error: null, message: "Проверяем обновления на GitHub…" });
      try {
        const rel = await fetchLatestRelease(fetchImpl, options.checkTimeoutMs ?? CHECK_TIMEOUT_MS);
        const at = now();
        releaseMeta = rel;
        checkedAt = at;
        const available = isNewerVersion(rel.version, currentVersion);
        applyReleaseState(rel, at);
        if (available) {
          if (transaction && transaction.phase === "prepared" && transaction.newVersion === rel.version) {
            applyTransactionState(transaction);
            setState({ phase: "ready", error: null, message: `Обновление ${rel.version} готово к установке.` });
          } else {
            if (transaction && transaction.phase === "prepared") discardPrepared();
            const usable = hasUsableAsset(rel);
            setState({
              phase: "available",
              error: null,
              receivedBytes: 0,
              totalBytes: rel.assetSize ?? 0,
              percent: null,
              message: usable
                ? `Доступна версия ${rel.version}.`
                : `Доступна версия ${rel.version}, но в релизе нет проверенного ZIP-архива для автообновления — скачайте вручную с GitHub.`
            });
          }
        } else {
          if (transaction && transaction.phase === "prepared") discardPrepared();
          setState({
            phase: "up-to-date",
            error: null,
            receivedBytes: 0,
            totalBytes: 0,
            percent: null,
            message: "У вас последняя версия."
          });
        }
      } catch (err) {
        const message = errorMessage(err, "Не удалось проверить обновления на GitHub.");
        log(`[updater] проверка обновлений: ${message}`);
        if (prevPhase === "ready" && transaction && transaction.phase === "prepared") {
          setState({ phase: "ready", error: message, message: `Обновление ${transaction.newVersion} готово к установке.` });
        } else {
          setState({ phase: "error", error: message, message });
        }
      }
      return publicState();
    })();
    try {
      return await checkPromise;
    } finally {
      checkPromise = null;
    }
  }

  /* ─────────── Скачивание, проверка и подготовка ─────────── */

  function throwIfCancelled(token) {
    if (cancelRequested || token !== opSeq) throw new CancelledError("cancelled");
  }

  async function verifyChecksums(rel, computedHex, signal, token) {
    let verified = false;
    if (rel.assetDigest) {
      if (rel.assetDigest.toLowerCase() !== computedHex) {
        throw new Error("Контрольная сумма SHA-256 из GitHub не совпадает со скачанным архивом. Установка отменена.");
      }
      verified = true;
    }
    if (rel.checksumUrl) {
      throwIfCancelled(token);
      const res = await fetchWithTimeout(
        fetchImpl,
        rel.checksumUrl,
        { method: "GET", headers: { "User-Agent": USER_AGENT, Accept: "text/plain" } },
        options.checksumTimeoutMs ?? CHECKSUM_TIMEOUT_MS,
        "Не удалось получить файл контрольной суммы .sha256 с GitHub.",
        signal
      );
      if (!res.ok) throw new Error(`Не удалось получить файл контрольной суммы .sha256 (HTTP ${res.status}).`);
      const text = await res.text();
      if (text.length > 8192) throw new Error("Файл контрольной суммы .sha256 имеет неожиданный размер.");
      const parsed = parseChecksumFile(text, rel.assetName);
      if (!parsed.ok) throw new Error(parsed.error);
      if (parsed.hash !== computedHex) {
        throw new Error("Контрольная сумма из файла .sha256 не совпадает со скачанным архивом. Установка отменена.");
      }
      verified = true;
    }
    if (!verified) throw new Error("В релизе нет контрольной суммы SHA-256 — автоматическая установка запрещена.");
  }

  function runPrepareHelper(manifestPath, signal, token) {
    return new Promise((resolve, reject) => {
      const args = [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        helperSourcePath,
        "-Action",
        "Prepare",
        "-Manifest",
        manifestPath
      ];
      // Не наследуем рабочий каталог приложения: если оно запущено из папки установки,
      // унаследованный cwd не даст помощнику переименовать эту папку при переключении.
      const child = spawnImpl(powershellPath, args, {
        cwd: updatesDir,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"]
      });
      activeChild = child;
      let stderr = "";
      child.stdout.on("data", () => {});
      child.stderr.on("data", (chunk) => {
        if (stderr.length < 4000) stderr += String(chunk);
      });
      let settled = false;
      const timeoutMs = options.prepareTimeoutMs ?? PREPARE_TIMEOUT_MS;
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // ignore
        }
      }, timeoutMs);
      timer.unref?.();
      const onAbort = () => {
        try {
          child.kill();
        } catch {
          // ignore
        }
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
      const finish = (fn) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        if (activeChild === child) activeChild = null;
        fn();
      };
      child.once("error", (err) => {
        finish(() => reject(new Error(`Не удалось запустить помощник распаковки: ${errorMessage(err, "неизвестная ошибка")}`)));
      });
      child.once("close", (code) => {
        if (cancelRequested || token !== opSeq) {
          finish(() => reject(new CancelledError("cancelled")));
          return;
        }
        if (code === 0) {
          finish(() => resolve());
        } else {
          const tail = stderr.trim() ? `: ${stderr.trim().slice(0, 300)}` : "";
          finish(() => reject(new Error(`Распаковка архива обновления завершилась с ошибкой (код ${code}${tail}).`)));
        }
      });
    });
  }

  async function runDownload(token, rel) {
    let zipPath = null;
    let partPath = null;
    let stagingDir = null;
    try {
      zipPath = path.join(updatesDir, rel.assetName);
      partPath = `${zipPath}.part`;
      removeQuiet(partPath);
      removeQuiet(zipPath);
      removeQuiet(prepareResultPath);
      removeQuiet(prepareManifestPath);
      removeQuiet(switchResultPath);

      ensureFreeSpace(updatesDir, rel.assetSize + DOWNLOAD_VOLUME_RESERVE, "загрузки обновления");
      ensureFreeSpace(parentDir, Math.max(MIN_STAGING_FREE, rel.assetSize * 3), "распаковки обновления");

      setState(
        {
          phase: "downloading",
          receivedBytes: 0,
          totalBytes: rel.assetSize,
          percent: 0,
          error: null,
          message: `Скачиваем обновление ${rel.version}…`
        },
        true
      );

      let connectTimer = setTimeout(() => abortController?.abort(), options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS);
      connectTimer.unref?.();
      let res;
      try {
        res = await fetchImpl(rel.downloadUrl, {
          method: "GET",
          headers: { "User-Agent": USER_AGENT, Accept: "application/octet-stream" },
          signal: abortController.signal
        });
      } catch (err) {
        if (cancelRequested) throw new CancelledError("cancelled");
        throw new Error(`Не удалось скачать архив обновления: ${errorMessage(err, "сетевая ошибка")}`);
      } finally {
        clearTimeout(connectTimer);
      }
      throwIfCancelled(token);
      if (!res.ok) throw new Error(`GitHub вернул ошибку HTTP ${res.status} при скачивании обновления.`);
      const lengthHeader = res.headers.get("content-length");
      if (lengthHeader && /^\d+$/.test(lengthHeader.trim()) && Number(lengthHeader) !== rel.assetSize) {
        throw new Error("Размер архива на GitHub не совпадает с заявленным в релизе. Загрузка отменена.");
      }
      if (!res.body || typeof res.body.getReader !== "function") {
        throw new Error("Сервер не передал содержимое архива обновления.");
      }

      const hash = crypto.createHash("sha256");
      const reader = res.body.getReader();
      const file = fs.createWriteStream(partPath, { flags: "wx" });
      let received = 0;
      let fileError = null;
      file.on("error", (err) => {
        fileError = err;
      });
      try {
        while (true) {
          throwIfCancelled(token);
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
          received += chunk.length;
          if (received > rel.assetSize || received > MAX_DOWNLOAD_BYTES) {
            throw new Error("Скачанный архив оказался больше заявленного размера. Загрузка отменена.");
          }
          hash.update(chunk);
          if (!file.write(chunk)) {
            await new Promise((resolve) => file.once("drain", resolve));
          }
          if (fileError) throw fileError;
          setState({ receivedBytes: received, totalBytes: rel.assetSize }, false);
        }
      } catch (err) {
        try {
          await reader.cancel();
        } catch {
          // поток уже закрыт
        }
        await new Promise((resolve) => file.end(resolve));
        throw err;
      }
      await new Promise((resolve, reject) => {
        file.end((err) => (err ? reject(err) : resolve()));
      });
      throwIfCancelled(token);
      if (received !== rel.assetSize) {
        throw new Error(`Загрузка прервалась: получено ${formatMb(received)} из ${formatMb(rel.assetSize)}. Повторите попытку.`);
      }
      const computedHex = hash.digest("hex");

      setState(
        {
          phase: "verifying",
          receivedBytes: received,
          totalBytes: rel.assetSize,
          percent: 100,
          message: "Проверяем контрольную сумму SHA-256…"
        },
        true
      );
      await verifyChecksums(rel, computedHex, abortController.signal, token);
      throwIfCancelled(token);

      fs.renameSync(partPath, zipPath);
      partPath = null;

      setState({
        phase: "preparing",
        percent: null,
        message: "Распаковываем и готовим обновление…"
      });

      const id = `u-${now().toString(36)}-${crypto.randomBytes(4).toString("hex")}`;
      stagingDir = path.join(parentDir, `.sweep-update-${id}`);
      const backupDir = path.join(parentDir, `.sweep-backup-${id}`);
      const dbBackupDir = path.join(updatesDir, `db-backup-${id}`);
      if (fs.existsSync(stagingDir) || fs.existsSync(backupDir)) {
        throw new Error("Не удалось выбрать свободную временную папку рядом с программой.");
      }
      writeJsonAtomic(prepareManifestPath, {
        id,
        zipPath,
        stagingDir,
        logPath: helperLogPath,
        resultFile: prepareResultPath,
        maxEntries: MAX_ZIP_ENTRIES,
        maxTotalBytes: MAX_UNPACKED_BYTES
      });
      await runPrepareHelper(prepareManifestPath, abortController.signal, token);
      throwIfCancelled(token);
      const prep = readJsonFile(prepareResultPath);
      if (!prep || prep.ok !== true || prep.stage !== "prepared") {
        const detail = prep && prep.error ? `: ${String(prep.error).slice(0, 300)}` : "";
        throw new Error(`Не удалось распаковать архив обновления${detail}`);
      }
      validatePreparedApp(stagingDir, rel.version);
      throwIfCancelled(token);

      const at = now();
      transaction = {
        id,
        phase: "prepared",
        oldVersion: currentVersion,
        newVersion: rel.version,
        installDir,
        stagingDir,
        backupDir,
        exeName: EXE_NAME,
        keepBackup: hasUserExtras(installDir),
        dbBackupDir,
        releaseUrl: rel.url,
        releaseName: rel.name,
        releaseNotes: rel.notes,
        publishedAt: rel.publishedAt,
        assetName: rel.assetName,
        createdAt: at,
        updatedAt: at
      };
      writeJsonAtomic(transactionPath, transaction);
      removeQuiet(zipPath);
      zipPath = null;
      removeQuiet(prepareManifestPath);
      removeQuiet(prepareResultPath);
      log(`[updater] обновление ${rel.version} подготовлено (${id})`);
      setState(
        {
          phase: "ready",
          receivedBytes: rel.assetSize,
          totalBytes: rel.assetSize,
          percent: 100,
          error: null,
          message: `Обновление ${rel.version} готово к установке.`
        },
        true
      );
    } catch (err) {
      removeQuiet(partPath);
      removeQuiet(zipPath);
      if (stagingDir) removeQuiet(stagingDir);
      removeQuiet(prepareManifestPath);
      removeQuiet(prepareResultPath);
      if (err instanceof CancelledError || cancelRequested || token !== opSeq) {
        log("[updater] загрузка или подготовка обновления отменена");
        if (token === opSeq) {
          setState({
            phase: "available",
            error: null,
            receivedBytes: 0,
            totalBytes: rel.assetSize,
            percent: null,
            message: "Загрузка отменена. Обновление можно скачать снова."
          });
        }
      } else {
        const message = errorMessage(err, "Не удалось скачать обновление.");
        log(`[updater] ошибка загрузки или подготовки: ${message}`);
        if (token === opSeq) {
          setState({
            phase: "error",
            error: message,
            message,
            receivedBytes: 0,
            totalBytes: rel.assetSize,
            percent: null
          });
        }
      }
    }
  }

  function download() {
    if (!support.supported) {
      setState({ error: support.reason, message: support.reason });
      return Promise.resolve(publicState());
    }
    if (downloadPromise) return downloadPromise;
    if (state.phase !== "available" || !releaseMeta || !state.updateAvailable) return Promise.resolve(publicState());
    if (!hasUsableAsset(releaseMeta)) {
      const message = "В релизе нет проверенного ZIP-архива для автообновления — скачайте новую версию вручную с GitHub.";
      setState({ phase: "error", error: message, message });
      return Promise.resolve(publicState());
    }
    const token = ++opSeq;
    cancelRequested = false;
    abortController = new AbortController();
    const rel = releaseMeta;
    downloadPromise = runDownload(token, rel)
      .catch((err) => {
        const message = errorMessage(err, "Не удалось скачать обновление.");
        log(`[updater] внутренняя ошибка загрузки: ${message}`);
        if (token === opSeq) setState({ phase: "error", error: message, message });
      })
      .finally(() => {
        if (token === opSeq) {
          abortController = null;
          activeChild = null;
          downloadPromise = null;
        }
      })
      .then(() => publicState());
    return downloadPromise;
  }

  function cancel() {
    if (!["downloading", "verifying", "preparing"].includes(state.phase)) return publicState();
    cancelRequested = true;
    try {
      abortController?.abort();
    } catch {
      // ignore
    }
    try {
      activeChild?.kill();
    } catch {
      // ignore
    }
    setState({ message: "Отменяем…", canCancel: false });
    return publicState();
  }

  /* ─────────── Установка и подтверждение запуска ─────────── */

  async function finalizeSuccess(tx) {
    const deadline = Date.now() + helperConfirmTimeoutMs;
    let confirmed = false;
    while (Date.now() < deadline) {
      const res = readJsonFile(switchResultPath);
      if (res && res.id === tx.id) {
        if (res.stage === "confirmed" && res.ok === true) {
          confirmed = true;
          break;
        }
        if (["rolled-back", "failed", "old-process-alive"].includes(String(res.stage))) break;
      }
      await delay(200);
    }
    if (!confirmed) {
      log(`[updater] подтверждение новой версии ${currentVersion} записано, но helper ещё не завершил транзакцию ${tx.id}`);
      return false;
    }
    let backupKept = Boolean(tx.keepBackup);
    if (!tx.keepBackup && safeBackup(tx)) {
      const removed = removeQuiet(tx.backupDir);
      if (!removed) {
        backupKept = true;
        log(`[updater] не удалось удалить резервную папку ${tx.backupDir} — она сохранена`);
      }
    }
    if (safeDbBackup(tx)) removeQuiet(tx.dbBackupDir);
    if (safeStaging(tx)) removeQuiet(tx.stagingDir);
    const lastResult = {
      status: "success",
      fromVersion: tx.oldVersion,
      toVersion: tx.newVersion,
      at: now(),
      message: `Обновление установлено: ${tx.oldVersion} → ${tx.newVersion}.`,
      backupKept
    };
    writeLastResult(lastResult);
    cleanupTransactionArtifacts(tx, { removeStaging: true, removeBackup: false, removeDbBackup: true, removeScratch: true });
    removeQuiet(transactionPath);
    transaction = null;
    pendingConfirmId = null;
    releaseMeta = null;
    checkedAt = now();
    setState({
      phase: "up-to-date",
      currentVersion,
      latestVersion: currentVersion,
      updateAvailable: false,
      checkedAt,
      receivedBytes: 0,
      totalBytes: 0,
      percent: null,
      error: null,
      message: "Обновление установлено. У вас последняя версия."
    });
    log(`[updater] обновление ${tx.oldVersion} → ${tx.newVersion} подтверждено и завершено${backupKept ? " (резервная папка сохранена)" : ""}`);
    return true;
  }

  async function confirmStarted(id) {
    if (!id) return false;
    let tx = transaction;
    if (!tx) {
      const saved = readJsonFile(transactionPath);
      if (saved && saved.phase === "applying") tx = saved;
    }
    if (!tx || tx.id !== id) return false;
    if (currentVersion !== tx.newVersion) return false;
    if (!transaction) transaction = tx;
    pendingConfirmId = null;
    writeJsonAtomic(confirmPath, { id, version: currentVersion, at: now() });
    log(`[updater] подтверждение запуска ${currentVersion} записано (${id})`);
    if (confirmCleanupDelayMs > 0) await delay(confirmCleanupDelayMs);
    return finalizeSuccess(tx);
  }

  async function apply() {
    if (!support.supported) {
      setState({ error: support.reason, message: support.reason });
      return publicState();
    }
    if (state.phase !== "ready" || !transaction || transaction.phase !== "prepared") return publicState();
    if (state.phase === "applying") return publicState();
    const tx = transaction;
    try {
      if (!safeStaging(tx) || !safeBackup(tx) || !safeDbBackup(tx)) throw new Error("Служебные пути обновления повреждены.");
      if (!isDir(tx.stagingDir)) throw new Error("Подготовленная папка обновления не найдена. Скачайте обновление заново.");
      if (isDir(tx.backupDir)) throw new Error("Резервная папка уже существует. Перезапустите приложение и повторите попытку.");
      validatePreparedApp(tx.stagingDir, tx.newVersion);
    } catch (err) {
      const message = errorMessage(err, "Подготовленное обновление повреждено.");
      discardPrepared();
      releaseMeta = null;
      setState({ phase: "error", error: message, message, latestVersion: null, updateAvailable: false, checkedAt: null });
      return publicState();
    }

    try {
      await prepareDbBackup(tx);
    } catch (err) {
      const message = `Не удалось сделать резервную копию базы данных: ${errorMessage(err, "неизвестная ошибка")}. Обновление отменено, приложение продолжает работу.`;
      removeQuiet(tx.dbBackupDir);
      log(`[updater] ${message}`);
      setState({ phase: "ready", error: message, message: `Обновление ${tx.newVersion} готово к установке.` });
      return publicState();
    }

    try {
      const updatedTx = { ...tx, phase: "applying", updatedAt: now(), keepBackup: hasUserExtras(installDir) };
      fs.copyFileSync(helperSourcePath, `${helperCopyPath}.tmp`);
      fs.renameSync(`${helperCopyPath}.tmp`, helperCopyPath);
      // Транзакция фиксируется на диске до запуска helper: новая версия прочитает её при старте.
      transaction = updatedTx;
      writeJsonAtomic(transactionPath, updatedTx);
      writeJsonAtomic(switchManifestPath, {
        id: tx.id,
        pid: processId,
        installDir,
        stagingDir: tx.stagingDir,
        backupDir: tx.backupDir,
        exeName: EXE_NAME,
        oldVersion: tx.oldVersion,
        newVersion: tx.newVersion,
        userData,
        updatesDir,
        confirmFile: confirmPath,
        resultFile: switchResultPath,
        logPath: helperLogPath,
        dbBackupDir: tx.dbBackupDir,
        dbFiles: DB_FILES,
        keepBackup: updatedTx.keepBackup,
        confirmTimeoutSec: confirmTimeoutSec,
        oldProcessTimeoutSec: oldProcessTimeoutSec
      });
      const child = spawnImpl(
        powershellPath,
        [
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-EncodedCommand",
          buildSwitchLauncher(helperCopyPath, switchManifestPath, updatesDir)
        ],
        { cwd: updatesDir, windowsHide: true, stdio: ["ignore", "ignore", "pipe"] }
      );
      await new Promise((resolve, reject) => {
        let stderr = "";
        const timer = setTimeout(() => {
          try {
            child.kill();
          } catch {
            // ignore
          }
        }, options.launcherTimeoutMs ?? LAUNCHER_TIMEOUT_MS);
        timer.unref?.();
        child.stderr?.on("data", (chunk) => {
          if (stderr.length < 2000) stderr += String(chunk);
        });
        child.once("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.once("close", (code) => {
          clearTimeout(timer);
          if (code === 0) resolve();
          else reject(new Error(`launcher завершился с кодом ${code}${stderr.trim() ? `: ${stderr.trim().slice(0, 300)}` : ""}`));
        });
      });
      log(`[updater] помощник переключения запущен (${tx.id}), ожидаем подтверждения версии ${tx.newVersion}`);
      setState({
        phase: "applying",
        error: null,
        message: "Перезапускаем приложение и устанавливаем обновление…",
        percent: null
      });
      const quitTimer = setTimeout(() => {
        try {
          requestQuit();
        } catch (err) {
          log(`[updater] ошибка запроса завершения: ${errorMessage(err, "неизвестно")}`);
        }
      }, 250);
      quitTimer.unref?.();
      return publicState();
    } catch (err) {
      const message = `Не удалось запустить помощник обновления: ${errorMessage(err, "неизвестная ошибка")}. Обновление не установлено.`;
      log(`[updater] ${message}`);
      removeQuiet(tx.dbBackupDir);
      removeQuiet(switchManifestPath);
      transaction = { ...tx, phase: "prepared", updatedAt: now() };
      try {
        writeJsonAtomic(transactionPath, transaction);
      } catch {
        // ignore
      }
      setState({ phase: "ready", error: message, message: `Обновление ${tx.newVersion} готово к установке.` });
      return publicState();
    }
  }

  return {
    getState: () => publicState(),
    check,
    download,
    cancel,
    apply,
    confirmStarted,
    get pendingConfirmId() {
      return pendingConfirmId;
    },
    /** Для диагностики и тестов: где лежат служебные файлы обновления. */
    paths: {
      updatesDir,
      transactionPath,
      switchManifestPath,
      switchResultPath,
      confirmPath,
      lastResultPath,
      helperLogPath,
      helperCopyPath
    }
  };
}

module.exports = {
  createUpdater,
  checkSupport,
  parseStableVersion,
  compareVersions,
  isNewerVersion,
  expectedZipName,
  normalizeRelease,
  parseChecksumFile,
  validatePreparedApp,
  hasUserExtras,
  isAllowedAssetUrl,
  buildSwitchLauncher,
  REPO,
  RELEASES_PAGE
};
