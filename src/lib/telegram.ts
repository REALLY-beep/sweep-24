interface WebApp {
  initData: string;
  ready(): void;
  expand(): void;
  onEvent(event: "themeChanged", callback: () => void): void;
  setHeaderColor?(color: string): void;
  setBackgroundColor?(color: string): void;
  openTelegramLink(url: string): void;
  openLink(url: string): void;
}

function webApp() {
  return (window as Window & { Telegram?: { WebApp?: WebApp } }).Telegram?.WebApp;
}

function launchData(): string {
  if (typeof window === "undefined") return "";
  const data = new URLSearchParams(window.location.hash.slice(1)).get("tgWebAppData");
  if (data) return data;
  try {
    const stored = JSON.parse(window.sessionStorage.getItem("__telegram__initParams") ?? "null");
    return typeof stored?.tgWebAppData === "string" ? stored.tgWebAppData : "";
  } catch {
    return "";
  }
}

// Сохраняем данные запуска до перехода роутера. Подпись проверяет сервер.
let data = launchData();
export const getTelegramInitData = () => data;
export const isTelegramMiniApp = () => Boolean(data);

// Сервер выдаёт продлеваемую сессию после проверки initData: сам initData
// Telegram «стареет» через 5 минут, а пульт может оставаться открытым дольше.
const MINI_SESSION_KEY = "sweep-24-mini-session";
let miniSession = readMiniSession();

function readMiniSession(): string {
  if (typeof window === "undefined") return "";
  try {
    return window.sessionStorage.getItem(MINI_SESSION_KEY) ?? "";
  } catch {
    return "";
  }
}

export function getTelegramMiniSession(): string {
  return miniSession;
}

export function setTelegramMiniSession(token: string | null): void {
  if (!token) return;
  miniSession = token;
  try {
    window.sessionStorage.setItem(MINI_SESSION_KEY, token);
  } catch {
    // sessionStorage может быть недоступен — сессия останется в памяти вкладки.
  }
}

export function syncTelegramChrome() {
  if (!isTelegramMiniApp()) return;
  const color = document.documentElement.dataset.theme === "dark" ? "#141311" : "#e9e7e1";
  try {
    webApp()?.setHeaderColor?.(color);
    webApp()?.setBackgroundColor?.(color);
  } catch {
    // Старые клиенты не поддерживают произвольные цвета.
  }
}

export async function initTelegram() {
  data = launchData() || data;
  if (!data) return;
  try {
    if (!webApp()) {
      await new Promise<void>((resolve) => {
        const script = document.createElement("script");
        const timeout = window.setTimeout(resolve, 3500);
        script.onload = script.onerror = () => {
          window.clearTimeout(timeout);
          resolve();
        };
        script.src = "https://telegram.org/js/telegram-web-app.js";
        document.head.append(script);
      });
    }
    const app = webApp();
    if (!app) return;
    app.ready();
    app.expand();
    syncTelegramChrome();
    app.onEvent("themeChanged", syncTelegramChrome);
  } catch {
    // Без SDK остаются авторизация по данным запуска и обычные ссылки.
  }
}

export function openExternalUrl(url: string) {
  const target = new URL(url);
  if (target.protocol !== "https:" || target.username || target.password) return;
  const app = isTelegramMiniApp() && webApp();
  if (app) {
    try {
      if (target.hostname === "t.me") app.openTelegramLink(url);
      else app.openLink(url);
      return;
    } catch {
      // Запасной вариант для старых клиентов.
    }
  }
  window.open(url, "_blank", "noopener,noreferrer");
}
