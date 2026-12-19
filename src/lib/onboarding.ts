/**
 * Флаг «обучение уже показано». Хранится в localStorage рядом с темой,
 * чтобы мини-обучение открывалось только при первом запуске пульта.
 */
export const ONBOARDING_STORAGE_KEY = "sweep-24-onboarding";
export const ONBOARDING_VERSION = "v1";

export function hasSeenOnboarding(): boolean {
  if (typeof window === "undefined") return true;
  try {
    return window.localStorage.getItem(ONBOARDING_STORAGE_KEY) === ONBOARDING_VERSION;
  } catch {
    return false;
  }
}

export function markOnboardingSeen(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(ONBOARDING_STORAGE_KEY, ONBOARDING_VERSION);
  } catch {
    // localStorage может быть недоступен — обучение просто закроется в текущей сессии
  }
}
