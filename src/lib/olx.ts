/**
 * Открытие объявлений OLX.kz во внешнем браузере.
 * В настольном приложении window.open перехватывает main-процесс и открывает ссылку
 * через shell.openExternal() только после проверки allowlist (https://*.olx.kz).
 */
export function isOlxListingUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && (url.hostname === "olx.kz" || url.hostname.endsWith(".olx.kz"));
  } catch {
    return false;
  }
}

export function openOlxListing(raw: string): boolean {
  if (!isOlxListingUrl(raw)) return false;
  window.open(raw, "_blank", "noopener,noreferrer");
  return true;
}
