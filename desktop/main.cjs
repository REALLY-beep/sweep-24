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

const { app, BrowserWindow, Menu, dialog, shell, screen, net: electronNet } = require("electron");
const fs = require("node:fs");
const nodeNet = require("node:net");
const path = require("node:path");

app.setName("SWEEP 24");
if (process.platform === "win32") app.setAppUserModelId("io.github.really-beep.sweep24");
if (process.env.SWEEP_USER_DATA) {
  app.setPath("userData", path.resolve(process.env.SWEEP_USER_DATA));
}

const PREFERRED_PORTS = [8790, 8791, 8792];
const APP_TITLE = "SWEEP (24) — пульт перехвата объявлений";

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
let radar = null;
let radarUrl = null;
let logFile = null;
let quitting = false;
let saveStateTimer = null;
let logWritesSinceCheck = 0;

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
    writeLog(`[desktop] openExternal: адрес отклонён allowlist: ${String(url).slice(0, 200)}`);
    return;
  }
  shell.openExternal(url).catch((err) => writeLog(`[desktop] openExternal: ${err.message}`));
}

function createWindow() {
  const saved = loadWindowState();
  const iconPath = path.join(__dirname, "icon.ico");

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
    mainWindow.show();
    mainWindow.focus();
    saveWindowState();
  });

  mainWindow.on("resize", scheduleSaveWindowState);
  mainWindow.on("move", scheduleSaveWindowState);
  mainWindow.on("close", saveWindowState);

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
  const userData = app.getPath("userData");
  // .env читаем до построения allowlist внешних ссылок, чтобы SWEEP_ALLOWED_EXTERNAL_HOSTS
  // из %APPDATA%/SWEEP 24/.env тоже действовал (startRadar затем прочитает его повторно).
  loadEnvFile(path.join(userData, ".env"));
  refreshExternalAllowlist();
  const logsDir = path.join(userData, "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  logFile = path.join(logsDir, "main.log");
  rotateLogIfNeeded(0);
  logWritesSinceCheck = 0;

  // В упакованном приложении рядом лежат build/server.cjs и dist/; в режиме разработки — в desktop/.
  const serverEntry = path.join(__dirname, "build", "server.cjs");
  const distDir = path.join(__dirname, "dist");
  if (!fs.existsSync(serverEntry) || !fs.existsSync(path.join(distDir, "index.html"))) {
    throw new Error("Не найдены собранные файлы приложения (desktop/build/server.cjs, desktop/dist). Запустите: npm run desktop:build");
  }

  const { startRadar } = require(serverEntry);
  const port = await pickPort();
  writeLog(`[desktop] запуск ядра, порт ${port || "auto"}, данные: ${userData}`);
  radar = await startRadar({
    root: userData,
    envFile: path.join(userData, ".env"),
    distDir,
    // Боевая база (реальные объявления OLX) и отдельная демо-база — не смешиваются
    dbPath: path.join(userData, "sweep.db"),
    demoDbPath: path.join(userData, "sweep-demo.db"),
    port,
    host: "127.0.0.1",
    defaultMode: "olx",
    // Сетевой стек Chromium: тот же, что у обычного браузера (системный fetch Node.js
    // в некоторых сетях получает от OLX 403, а net.fetch работает как страница в браузере)
    fetchImpl: (input, init) => electronNet.fetch(input, init),
    log: writeLog
  });
  radarUrl = radar.url;
  // startRadar мог прочитать .env ещё раз — обновляем allowlist перед созданием окна.
  refreshExternalAllowlist();
  writeLog(`[desktop] ядро готово: ${radarUrl} (режим ${radar.mode})`);
  createWindow();
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    // У GUI-приложения нет консоли: глушим вывод ядра, чтобы случайный console.* не вызвал EPIPE
    if (app.isPackaged) {
      console.log = () => {};
      console.warn = () => {};
      console.info = () => {};
    }
    Menu.setApplicationMenu(null);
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
    if (BrowserWindow.getAllWindows().length === 0 && radarUrl) createWindow();
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });

  app.on("before-quit", (event) => {
    if (radar && !quitting) {
      event.preventDefault();
      quitting = true;
      saveWindowState();
      const instance = radar;
      radar = null;
      instance
        .close()
        .catch((err) => writeLog(`[desktop] ошибка остановки ядра: ${err.message}`))
        .finally(() => {
          writeLog("[desktop] ядро остановлено");
          app.quit();
        });
    }
  });
}
