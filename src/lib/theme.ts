import { useSyncExternalStore } from "react";
import { syncTelegramChrome } from "./telegram";

export type Theme = "light" | "dark";

const STORAGE_KEY = "sweep-24-theme";
const THEME_COLORS: Record<Theme, string> = { light: "#e9e7e1", dark: "#141311" };

function readDomTheme(): Theme | null {
  if (typeof document === "undefined") return null;
  const value = document.documentElement.dataset.theme;
  return value === "dark" || value === "light" ? value : null;
}

function detectInitialTheme(): Theme {
  const fromDom = readDomTheme();
  if (fromDom) return fromDom;
  if (typeof window === "undefined") return "light";
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (stored === "dark" || stored === "light") return stored;
  } catch {
    // localStorage может быть недоступен
  }
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

let current: Theme = detectInitialTheme();
const listeners = new Set<() => void>();

function applyTheme(theme: Theme): void {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", THEME_COLORS[theme]);
  syncTelegramChrome();
}

export function initTheme(): void {
  current = detectInitialTheme();
  applyTheme(current);
}

export function setTheme(theme: Theme): void {
  current = theme;
  applyTheme(theme);
  try {
    window.localStorage.setItem(STORAGE_KEY, theme);
  } catch {
    // ignore
  }
  for (const listener of listeners) listener();
}

export function toggleTheme(): void {
  setTheme(current === "dark" ? "light" : "dark");
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot(): Theme {
  return current;
}

/** Тема хранится в одном внешнем сторе: переключатели на лендинге и в пульте синхронны. */
export function useTheme(): { theme: Theme; toggle: () => void; set: (theme: Theme) => void } {
  const theme = useSyncExternalStore(subscribe, getSnapshot, () => "light" as Theme);
  return { theme, toggle: toggleTheme, set: setTheme };
}

// Синхронизация между вкладками браузера или окнами
if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key !== STORAGE_KEY) return;
    if (event.newValue === "dark" || event.newValue === "light") {
      current = event.newValue;
      applyTheme(current);
      for (const listener of listeners) listener();
    }
  });
}
