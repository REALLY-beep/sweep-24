declare const __APP_VERSION__: string;
declare const __APP_CHANNEL__: string;

export const APP_NAME = "SWEEP (24)";
export const APP_SLUG = "sweep-24";
export const APP_SLOGAN = "Один обход — все лоты";
export const REPO_URL = "https://github.com/REALLY-beep/sweep-24";

export const APP_VERSION = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "0.8.8";
export const APP_CHANNEL = typeof __APP_CHANNEL__ === "string" ? __APP_CHANNEL__ : "public";

/** Публичная сборка; метка personal используется только в личной версии разработчика. */
export const IS_PERSONAL_BUILD = APP_CHANNEL === "personal";
export const BUILD_CHANNEL_LABEL = IS_PERSONAL_BUILD ? "ЛИЧНАЯ ВЕРСИЯ РАЗРАБОТЧИКА" : "ВЕРСИЯ";

/** Ссылка для кнопки «Поддержать проект»: задаётся VITE_DONATE_URL при сборке. */
export const DONATE_URL = String(import.meta.env.VITE_DONATE_URL ?? "").trim() || REPO_URL;
