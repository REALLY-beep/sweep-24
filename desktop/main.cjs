/**
 * SWEEP (24) — настольное приложение (Electron).
 *
 * Внутри процесса приложения поднимается то же ядро, что и у веб-пульта:
 * Fastify API + SQLite + конвейер ingest. Окно открывает /console на локальном 127.0.0.1.
 * По умолчанию приложение работает в боевом режиме: опрашивает публичную JSON-ленту OLX.kz
 * через сетевое ядро Chromium (electron net.fetch). Демо-режим включается строкой
 * INGEST_MODE=demo в %APPDATA%/SWEEP 24/.env и использует отдельную базу sweep-demo.db.
 * База и логи лежат в %APPDATA%/SWEEP 24, поэтому данные сохраняются между запусками.
 * CSP приходит заголовком от встроенного сервера и мета-тегом из production-сборки интерфейса;
 * внешние ссылки открываются только по allowlist (см. isAllowedExternalUrl).
 */

const { app, BrowserWindow, Menu, Notification, Tray, nativeImage, dialog, shell, screen, net: electronNet, ipcMain, safeStorage } = require("electron");
const fs = require("node:fs");
const http = require("node:http");
const nodeNet = require("node:net");
const path = require("node:path");
const { createUpdater } = require("./updater.cjs");

// Метаданные настольной сборки (канал public/personal) для диагностики и /api/access.
let desktopMeta = {};
try {
  desktopMeta = require("./package.json") || {};
} catch {
  desktopMeta = {};
}

app.setName("SWEEP 24");
if (process.platform === "win32") app.setAppUserModelId("io.github.really-beep.sweep24");
if (process.env.SWEEP_USER_DATA) {
  app.setPath("userData", path.resolve(process.env.SWEEP_USER_DATA));
}

const PREFERRED_PORTS = [8790, 8791, 8792];
const APP_TITLE = "SWEEP (24) — пульт перехвата объявлений";

/** Канал сборки для /api/access и диагностики: явный SWEEP_CHANNEL или desktop/package.json. */
function resolveBuildChannel() {
  const raw = process.env.SWEEP_CHANNEL || desktopMeta.channel || "public";
  return String(raw).trim().toLowerCase() || "public";
}

const LOG_MAX_BYTES = 512 * 1024;
const LOG_BACKUPS = 2;

/**
 * Хосты, которые разрешено открывать в системном браузере. Ссылки на объявления OLX.kz
 * (включая поддомены) и страницы проекта/поддержки. Дополнительные хосты можно добавить
 * переменной окружения SWEEP_ALLOWED_EXTERNAL_HOSTS (через запятую) — в том числе в
 * %APPDATA%/SWEEP 24/.env: список строится заново после загрузки .env (см. refreshExternalAllowlist).
 */
const BASE_EXTERNAL_HOSTS = [
  "olx.kz",
  "github.com",
  "www.github.com",
  "t.me",
  "telegram.me",
  "telegram.org",
  "boosty.to",
  "ko-fi.com",
  "www.ko-fi.com",
  "buymeacoffee.com",
  "www.buymeacoffee.com",
  "donationalerts.com",
  "www.donationalerts.com",
  "paypal.me",
  "www.paypal.me"
];
const EXTERNAL_HOST_ALLOWLIST = new Set();

/**
 * Приводит хост из SWEEP_ALLOWED_EXTERNAL_HOSTS к каноническому виду через URL-парсер:
 * поддерживает IDN (пример.рф → xn--e1afmkfd.xn--p1ai), «*.example.com» и полные URL.
 * Некорректные записи игнорируются.
 */
function normalizeAllowedHost(raw) {
  let entry = String(raw ?? "").trim().toLowerCase();
  if (!entry) return null;
  let wildcard = false;
  if (entry.startsWith("*.")) {
    wildcard = true;
    entry = entry.slice(2);
  }
  if (!entry) return null;
  let hostname;
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//.test(entry)) {
      // Полный URL: берём из него только хост. Маску со схемой, не-HTTP(S) схемы и учётные данные отклоняем.
      if (wildcard) return null;
      const parsed = new URL(entry);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
      if (parsed.username || parsed.password) return null;
      hostname = parsed.hostname;
    } else {
      // Без схемы не пропускаем пути, query, userinfo и порты — это должна быть только маска хоста.
      if (/[/\\?#@:\s]/.test(entry)) return null;
      hostname = new URL(`https://${entry}`).hostname;
    }
  } catch {
    return null;
  }
  hostname = hostname.toLowerCase().replace(/\.+$/, "");
  if (!hostname) return null;
  // Только DNS-имена (включая punycode-метки xn--): буквы/цифры/дефис через точку.
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(hostname)) return null;
  if (hostname.split(".").some((label) => !label || label.length > 63 || label.startsWith("-") || label.endsWith("-"))) {
    return null;
  }
  if (wildcard && !hostname.includes(".")) return null;
  return wildcard ? `*.${hostname}` : hostname;
}

/** Пересобирает allowlist из базового списка и SWEEP_ALLOWED_EXTERNAL_HOSTS (окружение + .env). */
function refreshExternalAllowlist() {
  EXTERNAL_HOST_ALLOWLIST.clear();
  for (const host of BASE_EXTERNAL_HOSTS) {
    const normalized = normalizeAllowedHost(host);
    if (normalized) EXTERNAL_HOST_ALLOWLIST.add(normalized);
  }
  for (const raw of String(process.env.SWEEP_ALLOWED_EXTERNAL_HOSTS ?? "").split(",")) {
    const normalized = normalizeAllowedHost(raw);
    if (normalized) EXTERNAL_HOST_ALLOWLIST.add(normalized);
  }
}
refreshExternalAllowlist();

/** Мини-чтение .env (как в server/runtime.ts): уже заданные переменные окружения не перетираются. */
function loadEnvFile(file) {
  try {
    if (!fs.existsSync(file)) return;
    for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
      if (!m) continue;
      let value = m[2].trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      if (process.env[m[1]] === undefined) process.env[m[1]] = value;
    }
  } catch {
    // .env необязателен
  }
}

let mainWindow = null;
let tray = null;
/** Создать значок трея не удалось (например, в среде без системного трея). */
let trayUnavailable = false;
let radar = null;
let radarUrl = null;
let logFile = null;
let quitting = false;
/** Явный выход (трей, обновление): закрытие окна не прячет его в трей. */
let forceExit = false;
/** Первое окно при запуске через автозапуск может стартовать скрытым в трей. */
let windowCreatedOnce = false;
let saveStateTimer = null;
let logWritesSinceCheck = 0;
let updater = null;
let updateConfirmInProgress = false;
const CONFIRM_UPDATE_TIMEOUT_SEC = 75;
const startupStartedAt = Date.now();

/** Настройки настольного приложения. Хранятся в userData и не входят в файлы сборки. */
const DEFAULT_DESKTOP_SETTINGS = Object.freeze({ background: true, autostart: false });
let desktopSettings = { ...DEFAULT_DESKTOP_SETTINGS, hintShown: false };

function desktopSettingsPath() {
  return path.join(app.getPath("userData"), "desktop-settings.json");
}

function loadDesktopSettings() {
  try {
    const raw = JSON.parse(fs.readFileSync(desktopSettingsPath(), "utf8").replace(/^\uFEFF/, ""));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("invalid desktop-settings");
    // Явно сохранённый false уважаем; если поля нет или файл отсутствует/повреждён —
    // фоновый режим включён по умолчанию (v0.7.1).
    desktopSettings = {
      background: raw.background !== false,
      autostart: raw.autostart === true,
      hintShown: raw.hintShown === true
    };
  } catch {
    desktopSettings = { ...DEFAULT_DESKTOP_SETTINGS, hintShown: false };
  }
}

function saveDesktopSettings() {
  try {
    const file = desktopSettingsPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(desktopSettings, null, 2), "utf8");
  } catch (err) {
    writeLog(`[desktop] не удалось сохранить настройки: ${err && err.message ? err.message : err}`);
  }
}

function isAutostartSupported() {
  return app.isPackaged && (process.platform === "win32" || process.platform === "darwin");
}

function isAutostartLaunch() {
  return process.argv.includes("--autostart");
}

/** Регистрирует или снимает автозапуск при входе в систему. */
function applyAutostart(enabled) {
  if (!isAutostartSupported()) {
    if (enabled) throw new Error("Автозапуск доступен только в собранной настольной версии");
    return;
  }
  if (process.platform === "win32") {
    app.setLoginItemSettings({
      openAtLogin: enabled,
      path: process.execPath,
      args: ["--autostart"]
    });
  } else {
    app.setLoginItemSettings({ openAtLogin: enabled });
  }
}

function preferencesState() {
  return {
    background: desktopSettings.background,
    autostart: desktopSettings.autostart,
    autostartSupported: isAutostartSupported(),
    trayAvailable: !trayUnavailable,
    platform: process.platform
  };
}

/** Показывает главное окно из трея или с панели задач. */
function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (radar) createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.setSkipTaskbar(false);
  mainWindow.show();
  mainWindow.focus();
}

/**
 * Однократная подсказка при первом сворачивании в трей (закрытие/сворачивание окна
 * или скрытный старт при автозапуске): поясняет, что пульт продолжает работать.
 */
function showTrayHintOnce() {
  if (desktopSettings.hintShown) return;
  desktopSettings = { ...desktopSettings, hintShown: true };
  saveDesktopSettings();
  if (!tray) return;
  const title = "SWEEP (24) работает в фоне";
  const content =
    "Пульт следит за объявлениями, даже когда окно скрыто. Значок в трее откроет окно, «Выход» завершит приложение.";
  try {
    if (process.platform === "win32" && typeof tray.displayBalloon === "function") {
      tray.displayBalloon({
        title,
        content,
        icon: path.join(__dirname, "icon.ico"),
        noSound: true
      });
      return;
    }
  } catch (err) {
    writeLog(`[desktop] трей-подсказка (balloon): ${err && err.message ? err.message : err}`);
  }
  try {
    if (Notification.isSupported()) {
      new Notification({ title, body: content, silent: true }).show();
    }
  } catch (err) {
    writeLog(`[desktop] трей-подсказка (notification): ${err && err.message ? err.message : err}`);
  }
}

/** Прячет окно в трей (при доступном трее и включённом фоновом режиме). */
function hideMainWindowToTray() {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  if (!desktopSettings.background || !ensureTray()) return false;
  // Скрываем из панели задач и показываем однократную подсказку о работе в фоне.
  mainWindow.setSkipTaskbar(true);
  mainWindow.hide();
  showTrayHintOnce();
  return true;
}

function destroyTray() {
  if (!tray) return;
  try {
    tray.destroy();
  } catch {
    // трей уже уничтожен
  }
  tray = null;
}

function ensureTray() {
  if (tray) return true;
  if (!desktopSettings.background) return false;
  try {
    const iconPath = path.join(__dirname, "icon.ico");
    const image = nativeImage.createFromPath(iconPath);
    tray = new Tray(image);
    tray.setToolTip("SWEEP (24) — пульт перехвата объявлений");
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: "Открыть пульт", click: () => showMainWindow() },
        { type: "separator" },
        { label: "Выход", click: () => requestAppQuit() }
      ])
    );
    tray.on("click", () => showMainWindow());
    tray.on("double-click", () => showMainWindow());
    try {
      tray.on("balloon-click", () => showMainWindow());
    } catch {
      // balloon-click есть только в Windows
    }
    trayUnavailable = false;
    return true;
  } catch (err) {
    tray = null;
    trayUnavailable = true;
    writeLog(`[desktop] не удалось создать значок трея: ${err && err.message ? err.message : err}`);
    return false;
  }
}

/** Явный выход из приложения в обход «закрытие прячет в трей». */
function requestAppQuit() {
  forceExit = true;
  app.quit();
}

/** Ротация лога: main.log → main.log.1 → main.log.2, чтобы файл не рос бесконечно. */
function rotateLogIfNeeded(incomingBytes) {
  if (!logFile) return;
  try {
    const size = fs.existsSync(logFile) ? fs.statSync(logFile).size : 0;
    if (size + incomingBytes <= LOG_MAX_BYTES) return;
    for (let i = LOG_BACKUPS; i >= 1; i--) {
      const target = `${logFile}.${i}`;
      const source = i === 1 ? logFile : `${logFile}.${i - 1}`;
      if (!fs.existsSync(source)) continue;
      if (i === LOG_BACKUPS && fs.existsSync(target)) fs.rmSync(target, { force: true });
      fs.renameSync(source, target);
    }
  } catch {
    // ошибка ротации не должна ронять приложение
  }
}

function writeLog(message) {
  const line = `${new Date().toISOString()} ${message}`;
  try {
    if (logFile) {
      // Проверяем размер при каждой записи (или раз в 20 записей), чтобы ротация работала и в рамках сессии
      if (logWritesSinceCheck === 0 || logWritesSinceCheck >= 20) {
        rotateLogIfNeeded(Buffer.byteLength(line, "utf8") + 1);
        logWritesSinceCheck = 0;
      } else {
        try {
          if (fs.statSync(logFile).size + Buffer.byteLength(line, "utf8") + 1 > LOG_MAX_BYTES) {
            rotateLogIfNeeded(Buffer.byteLength(line, "utf8") + 1);
          }
        } catch {
          // файла ещё нет
        }
      }
      logWritesSinceCheck++;
      fs.appendFileSync(logFile, `${line}\n`, "utf8");
    }
  } catch {
    // лог не должен ронять приложение
  }
  // В терминале разработчика дублируем в консоль; упакованное приложение пишет только в файл
  if (!app.isPackaged && process.stdout && process.stdout.isTTY) {
    try {
      console.log(line);
    } catch {
      // закрытый stdout не должен ронять приложение
    }
  }
}

function isPortFree(port) {
  return new Promise((resolve) => {
    const probe = nodeNet.createServer();
    probe.once("error", () => resolve(false));
    probe.once("listening", () => probe.close(() => resolve(true)));
    probe.listen(port, "127.0.0.1");
  });
}

async function pickPort() {
  for (const port of PREFERRED_PORTS) {
    if (await isPortFree(port)) return port;
  }
  return 0; // ОС выдаст любой свободный порт
}

function statePath() {
  return path.join(app.getPath("userData"), "window-state.json");
}

function loadWindowState() {
  try {
    const raw = JSON.parse(fs.readFileSync(statePath(), "utf8").replace(/^\uFEFF/, ""));
    if (!raw || typeof raw !== "object") return {};
    const state = {};
    if (Number.isFinite(raw.width) && Number.isFinite(raw.height)) {
      state.width = Math.max(1024, Math.min(3840, Math.round(raw.width)));
      state.height = Math.max(700, Math.min(2160, Math.round(raw.height)));
    }
    if (Number.isFinite(raw.x) && Number.isFinite(raw.y)) {
      const visible = screen.getAllDisplays().some((d) => {
        const b = d.workArea;
        return raw.x >= b.x - 80 && raw.y >= b.y - 40 && raw.x < b.x + b.width - 160 && raw.y < b.y + b.height - 120;
      });
      if (visible) {
        state.x = Math.round(raw.x);
        state.y = Math.round(raw.y);
      }
    }
    state.maximized = Boolean(raw.maximized);
    return state;
  } catch {
    return {};
  }
}

function saveWindowState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    const maximized = mainWindow.isMaximized();
    const bounds = maximized ? mainWindow.getNormalBounds() : mainWindow.getBounds();
    const raw = JSON.stringify({ x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height, maximized }, null, 2);
    const file = statePath();
    if (fs.existsSync(file) && fs.readFileSync(file, "utf8") === raw) return;
    fs.writeFileSync(file, raw, "utf8");
  } catch (err) {
    writeLog(`[desktop] не удалось сохранить состояние окна: ${err && err.message ? err.message : err}`);
  }
}

/** Сохраняем размер/позицию с задержкой при перетаскивании и изменении окна */
function scheduleSaveWindowState() {
  if (saveStateTimer) clearTimeout(saveStateTimer);
  saveStateTimer = setTimeout(() => {
    saveStateTimer = null;
    saveWindowState();
  }, 350);
}

function isAppUrl(url) {
  return Boolean(radarUrl) && (url === radarUrl || url.startsWith(`${radarUrl}/`));
}

function isAllowedExternalUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase();
  if (host === "olx.kz" || host.endsWith(".olx.kz")) return true;
  for (const h of EXTERNAL_HOST_ALLOWLIST) {
    if (h.startsWith("*.")) {
      if (host.endsWith(h.slice(1))) return true;
    } else if (host === h) {
      return true;
    }
  }
  return false;
}

function openExternal(url) {
  if (!isAllowedExternalUrl(url)) {
    let origin = "неверный адрес";
    try { origin = new URL(url).origin; } catch {}
    writeLog(`[desktop] openExternal: адрес отклонён allowlist: ${origin}`);
    return;
  }
  shell.openExternal(url).catch(() => writeLog("[desktop] openExternal: не удалось открыть адрес"));
}

/* ─────────── Статус работы: автообновление и IPC ─────────── */

/** Состояние на случай, если интерфейс спросит обновления до готовности ядра. */
function fallbackUpdateState() {
  return {
    phase: "idle",
    supported: false,
    currentVersion: app.getVersion(),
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
    canCheck: false,
    canDownload: false,
    canCancel: false,
    canApply: false,
    checkedAt: null,
    error: null,
    message: null,
    blockedReason: "Обновлятор ещё не готов — ядро приложения запускается.",
    lastResult: null
  };
}

function broadcastUpdateState(state) {
  try {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send("updates:changed", state);
    }
  } catch (err) {
    writeLog(`[desktop] не удалось отправить состояние обновления: ${err && err.message ? err.message : err}`);
  }
}

/**
 * IPC обновления доступен только главному окну и только его главному фрейму,
 * загруженному с собственного адреса пульта (/console). Renderer не может
 * передать пути, URL или иные параметры — только фиксированные действия.
 */
function isTrustedUpdateSender(event) {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  if (!event || event.sender !== mainWindow.webContents) return false;
  const frame = event.senderFrame;
  if (!frame || frame !== mainWindow.webContents.mainFrame) return false;
  if (!radarUrl) return false;
  try {
    const frameUrl = new URL(frame.url);
    const appUrl = new URL(radarUrl);
    return (
      frameUrl.origin === appUrl.origin &&
      (frameUrl.pathname === "/console" || frameUrl.pathname.startsWith("/console/"))
    );
  } catch {
    return false;
  }
}

function registerUpdateIpc() {
  const handle = (channel, handler) => {
    ipcMain.handle(channel, async (event, arg) => {
      if (!isTrustedUpdateSender(event)) {
        throw new Error("Действие недоступно из этого окна");
      }
      return handler(arg);
    });
  };

  handle("updates:status", (arg) => {
    if (arg !== undefined) throw new Error("Некорректный запрос");
    return updater ? updater.getState() : fallbackUpdateState();
  });

  handle("updates:check", (arg) => {
    let refresh = false;
    if (arg !== undefined) {
      if (typeof arg !== "object" || arg === null || Array.isArray(arg)) throw new Error("Некорректный запрос");
      for (const key of Object.keys(arg)) {
        if (key !== "refresh") throw new Error("Некорректный запрос");
      }
      if (arg.refresh !== undefined && typeof arg.refresh !== "boolean") throw new Error("Некорректный запрос");
      refresh = arg.refresh === true;
    }
    if (!updater) return fallbackUpdateState();
    return updater.check({ refresh });
  });

  handle("updates:download", (arg) => {
    if (arg !== undefined) throw new Error("Некорректный запрос");
    return updater ? updater.download() : fallbackUpdateState();
  });

  handle("updates:cancel", (arg) => {
    if (arg !== undefined) throw new Error("Некорректный запрос");
    return updater ? updater.cancel() : fallbackUpdateState();
  });

  handle("updates:apply", (arg) => {
    if (arg !== undefined) throw new Error("Некорректный запрос");
    return updater ? updater.apply() : fallbackUpdateState();
  });

  ipcMain.handle("app:openLogs", async (event, arg) => {
    if (!isTrustedUpdateSender(event)) throw new Error("Действие недоступно из этого окна");
    if (arg !== undefined) throw new Error("Некорректный запрос");
    const logsDir = path.join(app.getPath("userData"), "logs");
    try {
      fs.mkdirSync(logsDir, { recursive: true });
      const error = await shell.openPath(logsDir);
      return { ok: !error, error: error || null };
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : "не удалось открыть папку логов" };
    }
  });

  handle("preferences:get", (arg) => {
    if (arg !== undefined) throw new Error("Некорректный запрос");
    return preferencesState();
  });

  handle("preferences:update", (arg) => {
    if (typeof arg !== "object" || arg === null || Array.isArray(arg)) throw new Error("Некорректный запрос");
    const keys = Object.keys(arg);
    if (keys.length === 0) throw new Error("Некорректный запрос");
    for (const key of keys) {
      if (key !== "background" && key !== "autostart") throw new Error("Некорректный запрос");
      if (typeof arg[key] !== "boolean") throw new Error("Некорректный запрос");
    }
    const next = { ...desktopSettings };
    if ("background" in arg) next.background = arg.background === true;
    if ("autostart" in arg) {
      if (arg.autostart !== desktopSettings.autostart) applyAutostart(arg.autostart === true);
      next.autostart = arg.autostart === true;
    }
    desktopSettings = next;
    saveDesktopSettings();
    if (desktopSettings.background) ensureTray();
    else {
      destroyTray();
      // Если окно было спрятано в трей, выключение фона возвращает его на экран.
      if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) showMainWindow();
    }
    writeLog(`[desktop] настройки: фон=${desktopSettings.background ? "вкл" : "выкл"}, автозапуск=${desktopSettings.autostart ? "вкл" : "выкл"}`);
    return preferencesState();
  });
}

/** Согласованная резервная копия баз перед заменой версии. */
async function snapshotDatabases(tx) {
  const userData = app.getPath("userData");
  fs.mkdirSync(tx.dbBackupDir, { recursive: true });
  const activePath = radar && radar.dbPath ? path.resolve(radar.dbPath) : null;
  for (const name of ["sweep.db", "sweep-demo.db"]) {
    const source = path.join(userData, name);
    const dest = path.join(tx.dbBackupDir, name);
    const isActive = activePath != null && activePath.toLowerCase() === source.toLowerCase();
    if (isActive && radar && radar.db) {
      // VACUUM INTO делает целостную копию открытой базы без гонок с WAL.
      const literal = dest.replace(/'/g, "''");
      radar.db.exec(`VACUUM INTO '${literal}'`);
    } else if (fs.existsSync(source)) {
      fs.copyFileSync(source, dest);
    } else {
      continue;
    }
    if (!fs.existsSync(dest) || fs.statSync(dest).size === 0) {
      throw new Error(`резервная копия базы ${name} не создана`);
    }
    // Проверяем, что копию можно открыть и она целостна (если модуль встроен в среду).
    try {
      const { DatabaseSync } = require("node:sqlite");
      const check = new DatabaseSync(dest);
      try {
        const rows = check.prepare("PRAGMA quick_check").all();
        const first = rows[0] ? String(Object.values(rows[0])[0] ?? "") : "";
        if (first.toLowerCase() !== "ok") throw new Error(`quick_check: ${first || "неизвестный ответ"}`);
      } finally {
        check.close();
      }
    } catch (err) {
      if (err && err.code === "ERR_UNKNOWN_BUILTIN_MODULE") {
        // Среда без node:sqlite — полагаемся на VACUUM INTO
      } else {
        throw new Error(`резервная копия базы ${name} повреждена: ${err && err.message ? err.message : err}`);
      }
    }
  }
  writeLog(`[updater] резервная копия баз создана: ${tx.dbBackupDir}`);
}

function probeHealth() {
  return new Promise((resolve) => {
    if (!radarUrl) return resolve(false);
    let target;
    try {
      target = new URL("/api/health", radarUrl);
    } catch {
      return resolve(false);
    }
    const req = http.get(target, { timeout: 5000 }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        if (body.length < 4096) body += chunk;
      });
      res.on("end", () => {
        try {
          const data = JSON.parse(body);
          resolve(res.statusCode === 200 && Boolean(data && data.ok === true));
        } catch {
          resolve(false);
        }
      });
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(false));
  });
}

/** После загрузки пульта новая версия подтверждает запуск helper-скрипту. */
async function maybeConfirmUpdate() {
  if (!updater || updateConfirmInProgress) return;
  const id = updater.pendingConfirmId || process.env.SWEEP_UPDATE_ID || null;
  if (!id) return;
  updateConfirmInProgress = true;
  try {
    const healthy = await probeHealth();
    let dbOk = true;
    try {
      if (radar && radar.db) {
        const rows = radar.db.prepare("PRAGMA quick_check").all();
        const first = rows[0] ? String(Object.values(rows[0])[0] ?? "") : "";
        dbOk = first.toLowerCase() === "ok";
      }
    } catch (err) {
      dbOk = false;
      writeLog(`[updater] проверка базы перед подтверждением не прошла: ${err && err.message ? err.message : err}`);
    }
    if (!healthy || !dbOk) {
      writeLog(`[updater] запуск не подтверждён: health=${healthy ? "ok" : "fail"}, db=${dbOk ? "ok" : "fail"}`);
      return;
    }
    const done = await updater.confirmStarted(id);
    writeLog(`[updater] подтверждение запуска ${app.getVersion()}: ${done ? "принято" : "не требуется"}`);
  } catch (err) {
    writeLog(`[updater] ошибка подтверждения запуска: ${err && err.message ? err.message : err}`);
  } finally {
    updateConfirmInProgress = false;
  }
}

function createWindow() {
  const saved = loadWindowState();
  const iconPath = path.join(__dirname, "icon.ico");
  // Автозапуск при включённом фоне не открывает окно поверх входа в систему: пульт ждёт в трее.
  // Скрытый старт применяется только к первому окну: повторно открытое из трея окно видно.
  const startHidden = !windowCreatedOnce && isAutostartLaunch() && desktopSettings.background;
  windowCreatedOnce = true;

  mainWindow = new BrowserWindow({
    width: saved.width ?? 1440,
    height: saved.height ?? 920,
    x: saved.x,
    y: saved.y,
    minWidth: 1024,
    minHeight: 700,
    show: false,
    title: APP_TITLE,
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    backgroundColor: "#141311",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      webSecurity: true
    }
  });

  mainWindow.once("ready-to-show", () => {
    if (!mainWindow) return;
    if (saved.maximized) mainWindow.maximize();
    // Если трей недоступен, окно всё равно показываем — иначе пульт оказался бы невидимым.
    if (startHidden && ensureTray()) {
      mainWindow.setSkipTaskbar(true);
      showTrayHintOnce();
    } else {
      mainWindow.show();
      mainWindow.focus();
    }
    saveWindowState();
  });

  mainWindow.on("resize", scheduleSaveWindowState);
  mainWindow.on("move", scheduleSaveWindowState);
  // Сворачивание (—) в фоновом режиме тоже прячет окно в трей, а не оставляет на панели задач.
  mainWindow.on("minimize", (event) => {
    if (forceExit || quitting || !desktopSettings.background) return;
    if (!ensureTray()) return;
    event.preventDefault();
    mainWindow.setSkipTaskbar(true);
    mainWindow.hide();
    showTrayHintOnce();
  });
  mainWindow.on("close", (event) => {
    saveWindowState();
    // В фоновом режиме закрытие (×) прячет окно в трей; ядро и опрос OLX продолжают работу.
    // Если трей создать не удалось, закрытие проходит как обычно — без «зависшего» процесса.
    if (!forceExit && !quitting && hideMainWindowToTray()) {
      event.preventDefault();
    }
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isAppUrl(url)) {
      mainWindow.loadURL(url);
    } else {
      openExternal(url);
    }
    return { action: "deny" };
  });

  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (isAppUrl(url)) return;
    event.preventDefault();
    openExternal(url);
  });

  // Правый клик: вставка/копирование в полях поиска и копирование выделенного текста
  mainWindow.webContents.on("context-menu", (_event, params) => {
    const items = [];
    if (params.isEditable) {
      items.push(
        { label: "Вырезать", role: "cut", enabled: params.editFlags.canCut },
        { label: "Копировать", role: "copy", enabled: params.editFlags.canCopy },
        { label: "Вставить", role: "paste", enabled: params.editFlags.canPaste },
        { type: "separator" },
        { label: "Выделить всё", role: "selectAll" }
      );
    } else if (params.selectionText && params.selectionText.trim()) {
      items.push({ label: "Копировать", role: "copy" });
    }
    if (items.length === 0) return;
    Menu.buildFromTemplate(items).popup({ window: mainWindow });
  });

  mainWindow.webContents.on("did-finish-load", () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (!isAppUrl(mainWindow.webContents.getURL())) return;
    void maybeConfirmUpdate();
  });

  let retried = false;
  mainWindow.webContents.on("did-fail-load", (_event, code, description, _url, isMainFrame) => {
    if (!isMainFrame || code === -3) return;
    writeLog(`[desktop] did-fail-load ${code} ${description}`);
    if (!retried && mainWindow) {
      retried = true;
      setTimeout(() => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.loadURL(`${radarUrl}/console`).catch(() => {});
      }, 600);
    }
  });

  mainWindow.on("closed", () => {
    if (saveStateTimer) clearTimeout(saveStateTimer);
    saveStateTimer = null;
    mainWindow = null;
  });

  mainWindow.loadURL(`${radarUrl}/console`);
}

async function startDesktop() {
  loadDesktopSettings();
  const userData = app.getPath("userData");
  // .env читаем до построения allowlist внешних ссылок и определения канала сборки, чтобы
  // SWEEP_ALLOWED_EXTERNAL_HOSTS и SWEEP_CHANNEL из %APPDATA%/SWEEP 24/.env тоже действовали
  // (startRadar затем прочитает его повторно).
  loadEnvFile(path.join(userData, ".env"));
  const buildChannel = resolveBuildChannel();
  refreshExternalAllowlist();
  const logsDir = path.join(userData, "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  logFile = path.join(logsDir, "main.log");
  rotateLogIfNeeded(0);
  logWritesSinceCheck = 0;

  // Приложение могли перенести в другую папку — обновляем путь в записи автозапуска.
  if (desktopSettings.autostart && isAutostartSupported()) {
    try {
      applyAutostart(true);
    } catch (err) {
      writeLog(`[desktop] не удалось обновить запись автозапуска: ${err && err.message ? err.message : String(err)}`);
    }
  }

  // В упакованном приложении рядом лежат build/server.cjs и dist/; в режиме разработки — в desktop/.
  const serverEntry = path.join(__dirname, "build", "server.cjs");
  const distDir = path.join(__dirname, "dist");
  if (!fs.existsSync(serverEntry) || !fs.existsSync(path.join(distDir, "index.html"))) {
    throw new Error("Не найдены собранные файлы приложения (desktop/build/server.cjs, desktop/dist). Запустите: npm run desktop:build");
  }

  const { startRadar } = require(serverEntry);
  const port = await pickPort();
  writeLog(`[desktop] запуск ядра, порт ${port || "auto"}, данные: ${userData}`);
  const updateFetch = (input, init) => electronNet.fetch(input, init);
  radar = await startRadar({
    secretCipher: {
      encrypt(plain) {
        if (!safeStorage.isEncryptionAvailable()) throw new Error("Хранилище недоступно");
        return safeStorage.encryptString(plain).toString("base64");
      },
      decrypt(cipher) {
        return safeStorage.decryptString(Buffer.from(cipher, "base64"));
      }
    },
    root: userData,
    envFile: path.join(userData, ".env"),
    distDir,
    // Боевая база (реальные объявления OLX) и отдельная демо-база — не смешиваются
    dbPath: path.join(userData, "sweep.db"),
    demoDbPath: path.join(userData, "sweep-demo.db"),
    port,
    host: "127.0.0.1",
    defaultMode: "olx",
    version: app.getVersion(),
    channel: buildChannel,
    startedAt: startupStartedAt,
    // Сетевой стек Chromium: тот же, что у обычного браузера (системный fetch Node.js
    // в некоторых сетях получает от OLX 403, а net.fetch работает как страница в браузере)
    fetchImpl: (input, init) => electronNet.fetch(input, init),
    updateFetchImpl: updateFetch,
    log: writeLog
  });
  radarUrl = radar.url;
  // startRadar мог прочитать .env ещё раз — обновляем allowlist перед созданием окна.
  refreshExternalAllowlist();
  writeLog(
    `[desktop] ядро готово: ${radarUrl} (режим ${radar.mode}, доступ ${radar.access.label}, канал ${radar.channel})`
  );

  // Мягкое автообновление portable-сборки: проверка, загрузка, подготовка и установка
  // с откатом. В режиме разработки (не упаковано) обновление честно помечается недоступным.
  updater = createUpdater({
    currentVersion: app.getVersion(),
    userData,
    installDir: path.dirname(app.getPath("exe")),
    helperSourcePath: path.join(__dirname, "apply-update.ps1"),
    fetchImpl: updateFetch,
    platform: process.platform,
    arch: process.arch,
    isPackaged: app.isPackaged,
    processId: process.pid,
    log: writeLog,
    onState: broadcastUpdateState,
    requestQuit: () => requestAppQuit(),
    prepareDbBackup: snapshotDatabases,
    confirmTimeoutSec: CONFIRM_UPDATE_TIMEOUT_SEC
  });
  if (updater.pendingConfirmId) {
    writeLog(`[updater] версия ${app.getVersion()} запущена после обновления, ждём загрузки пульта для подтверждения`);
  }
  if (desktopSettings.background) ensureTray();
  createWindow();
}

/**
 * Останавливает ядро (ingest + HTTP API + база), не завершая процесс.
 * Жизненный цикл ядра отделён от жизненного цикла окна: при включённом фоновом
 * режиме закрытие окна прячет его в трей, а ядро продолжает опрос OLX и отправку
 * уведомлений. Повторный вызов безопасен.
 */
function stopCore() {
  if (!radar) return Promise.resolve();
  const instance = radar;
  radar = null;
  radarUrl = null;
  return instance
    .close()
    .catch((err) => {
      writeLog(`[desktop] ошибка остановки ядра: ${err && err.message ? err.message : String(err)}`);
    })
    .finally(() => {
      writeLog("[desktop] ядро остановлено");
    });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    showMainWindow();
  });

  app.whenReady().then(async () => {
    // У GUI-приложения нет консоли: глушим вывод ядра, чтобы случайный console.* не вызвал EPIPE
    if (app.isPackaged) {
      console.log = () => {};
      console.warn = () => {};
      console.info = () => {};
    }
    Menu.setApplicationMenu(null);
    registerUpdateIpc();
    try {
      await startDesktop();
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      writeLog(`[desktop] ошибка запуска: ${message}`);
      dialog.showErrorBox(
        "SWEEP (24) — не удалось запустить",
        `Ядро приложения не стартовало.\n\n${message}\n\nЛог: ${logFile ?? "недоступен"}`
      );
      app.quit();
    }
  });

  app.on("activate", () => {
    // Окно можно открыть заново, пока ядро запущено (актуально для macOS и фонового режима).
    if (mainWindow) showMainWindow();
    else if (radar) createWindow();
  });

  app.on("window-all-closed", () => {
    // Без фонового режима (или если трей недоступен) закрытие последнего окна завершает
    // приложение вместе с ядром, как и раньше. В фоновом режиме приложение остаётся в трее
    // до явного «Выход».
    if (process.platform !== "darwin" && (!desktopSettings.background || !tray)) app.quit();
  });

  app.on("will-quit", () => {
    destroyTray();
  });

  app.on("before-quit", (event) => {
    if (!radar || quitting) return;
    event.preventDefault();
    quitting = true;
    saveWindowState();
    void stopCore().finally(() => {
      app.quit();
    });
  });
}
