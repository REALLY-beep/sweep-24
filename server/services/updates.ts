import type { WebUpdateStatusDTO } from "../../shared/types";

export const GITHUB_REPO = "REALLY-beep/sweep-24";
export const GITHUB_RELEASES_PAGE = `https://github.com/${GITHUB_REPO}/releases`;
export const GITHUB_LATEST_RELEASE_API = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;
export const UPDATE_USER_AGENT = "SWEEP-24-updater";
export const UPDATE_CHECK_TTL_MS = 30 * 60_000;
const FORCE_REFRESH_GAP_MS = 10_000;
const ERROR_TTL_MS = 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
const RELEASE_NOTES_LIMIT = 3000;

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface LatestRelease {
  version: string;
  tag: string;
  name: string;
  url: string;
  publishedAt: string | null;
  notes: string;
  assetName: string | null;
  assetSize: number | null;
  assetDigest: string | null;
  downloadUrl: string | null;
  checksumAssetName: string | null;
  checksumUrl: string | null;
}

export class UpdateCheckError extends Error {}

/** Строгий стабильный SemVer из трёх чисел: 1.2.3 или v1.2.3. Префиксы вроде rc/beta не принимаются. */
export function parseStableVersion(raw: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(raw ?? "").trim());
  if (!m) return null;
  const parts = [Number(m[1]), Number(m[2]), Number(m[3])] as [number, number, number];
  if (parts.some((n) => !Number.isSafeInteger(n) || n < 0)) return null;
  return parts;
}

/** >0, если a новее b; 0 — равны; <0 — старее. */
export function compareVersions(a: string, b: string): number {
  const pa = parseStableVersion(a);
  const pb = parseStableVersion(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

export function isNewerVersion(candidate: string, current: string): boolean {
  return compareVersions(candidate, current) > 0;
}

export function expectedZipName(version: string): string {
  return `SWEEP-24-${version}-win32-x64.zip`;
}

export function isAllowedReleaseAssetUrl(url: unknown): url is string {
  if (typeof url !== "string") return false;
  try {
    const u = new URL(url);
    return (
      u.protocol === "https:" &&
      u.hostname === "github.com" &&
      u.pathname.startsWith(`/${GITHUB_REPO}/releases/download/`)
    );
  } catch {
    return false;
  }
}

function cleanReleaseUrl(raw: unknown, tag: string): string {
  const fallback = `https://github.com/${GITHUB_REPO}/releases/tag/${encodeURIComponent(tag)}`;
  if (typeof raw !== "string") return fallback;
  try {
    const u = new URL(raw);
    if (
      u.protocol === "https:" &&
      u.hostname === "github.com" &&
      (u.pathname === `/${GITHUB_REPO}/releases/tag/${tag}` || u.pathname.startsWith(`/${GITHUB_REPO}/releases/tag/`))
    ) {
      return u.toString();
    }
  } catch {
    // используем каноническую ссылку
  }
  return fallback;
}

/** Разбирает ответ GitHub Releases API. Отклоняет черновики, пререлизы и теги не вида vX.Y.Z. */
export function normalizeLatestRelease(raw: unknown): LatestRelease {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new UpdateCheckError("GitHub вернул некорректный ответ при проверке обновлений.");
  }
  const data = raw as Record<string, unknown>;
  if (data.draft === true || data.prerelease === true) {
    throw new UpdateCheckError("Последний релиз на GitHub — черновик или пререлиз; стабильного обновления пока нет.");
  }
  const tag = typeof data.tag_name === "string" ? data.tag_name.trim() : "";
  const version = parseStableVersion(tag);
  if (!version) {
    throw new UpdateCheckError("В последнем релизе GitHub нет стабильной версии вида vX.Y.Z.");
  }
  const versionText = `${version[0]}.${version[1]}.${version[2]}`;
  const zipName = expectedZipName(versionText);
  const sumName = `${zipName}.sha256`;

  const assets = Array.isArray(data.assets) ? (data.assets as Record<string, unknown>[]) : [];
  const findAsset = (name: string): Record<string, unknown> | null =>
    assets.find((a) => a && typeof a === "object" && a.name === name) ?? null;
  const zipAsset = findAsset(zipName);
  const sumAsset = findAsset(sumName);

  const safeAsset = (asset: Record<string, unknown> | null) => {
    if (!asset) return { name: null, url: null, size: null, digest: null };
    const url = isAllowedReleaseAssetUrl(asset.browser_download_url) ? asset.browser_download_url : null;
    if (!url) return { name: null, url: null, size: null, digest: null };
    const size = typeof asset.size === "number" && Number.isFinite(asset.size) && asset.size > 0 ? Math.floor(asset.size) : null;
    const digestRaw = typeof asset.digest === "string" ? asset.digest.trim().toLowerCase() : "";
    const digest = /^sha256:[0-9a-f]{64}$/.test(digestRaw) ? digestRaw.slice("sha256:".length) : null;
    return { name: asset.name as string, url, size, digest };
  };
  const zip = safeAsset(zipAsset);
  const sum = safeAsset(sumAsset);

  const notesRaw = typeof data.body === "string" ? data.body.replace(/\r\n/g, "\n").trim() : "";
  const notes = notesRaw.length > RELEASE_NOTES_LIMIT ? `${notesRaw.slice(0, RELEASE_NOTES_LIMIT).trimEnd()}…` : notesRaw;
  const publishedRaw = typeof data.published_at === "string" ? data.published_at : null;
  const publishedAt = publishedRaw && !Number.isNaN(Date.parse(publishedRaw)) ? new Date(publishedRaw).toISOString() : null;

  return {
    version: versionText,
    tag,
    name: typeof data.name === "string" && data.name.trim() ? data.name.trim() : `SWEEP (24) v${versionText}`,
    url: cleanReleaseUrl(data.html_url, tag),
    publishedAt,
    notes,
    assetName: zip.name,
    assetSize: zip.size,
    assetDigest: zip.digest,
    downloadUrl: zip.url,
    checksumAssetName: sum.name,
    checksumUrl: sum.url
  };
}

function fetchWithTimeout(fetchImpl: FetchLike, url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  return Promise.resolve()
    .then(() => fetchImpl(url, { ...init, signal: controller.signal }))
    .catch((err: unknown) => {
      if (controller.signal.aborted) {
        throw new UpdateCheckError("GitHub не ответил вовремя. Проверьте подключение к интернету и повторите попытку.");
      }
      throw new UpdateCheckError(
        `Не удалось связаться с GitHub: ${err instanceof Error ? err.message : String(err)}. Проверьте подключение к интернету.`
      );
    })
    .finally(() => clearTimeout(timer));
}

/** Запрашивает последний опубликованный стабильный релиз GitHub. Никаких учётных данных не использует. */
export async function fetchLatestRelease(
  fetchImpl: FetchLike = fetch,
  timeoutMs: number = REQUEST_TIMEOUT_MS
): Promise<LatestRelease> {
  const res = await fetchWithTimeout(
    fetchImpl,
    GITHUB_LATEST_RELEASE_API,
    {
      method: "GET",
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": UPDATE_USER_AGENT
      }
    },
    timeoutMs
  );
  if (!res.ok) {
    if (res.status === 404) {
      throw new UpdateCheckError("На GitHub пока нет опубликованных релизов SWEEP (24).");
    }
    if (res.status === 403 || res.status === 429) {
      const remaining = res.headers.get("x-ratelimit-remaining");
      if (res.status === 429 || remaining === "0") {
        throw new UpdateCheckError("GitHub временно ограничил число проверок обновлений. Повторите попытку через несколько минут.");
      }
      throw new UpdateCheckError("GitHub временно отклонил проверку обновлений. Повторите попытку позже.");
    }
    throw new UpdateCheckError(`GitHub вернул ошибку HTTP ${res.status} при проверке обновлений.`);
  }
  let raw: unknown;
  try {
    raw = await res.json();
  } catch {
    throw new UpdateCheckError("GitHub вернул некорректный ответ при проверке обновлений.");
  }
  return normalizeLatestRelease(raw);
}

export function buildWebUpdateStatus(
  currentVersion: string,
  release: LatestRelease | null,
  checkedAt: number | null,
  source: WebUpdateStatusDTO["source"],
  error: string | null
): WebUpdateStatusDTO {
  return {
    currentVersion,
    latestVersion: release?.version ?? null,
    updateAvailable: release ? isNewerVersion(release.version, currentVersion) : false,
    releaseUrl: release?.url ?? null,
    releaseName: release?.name ?? null,
    publishedAt: release?.publishedAt ?? null,
    releaseNotes: release?.notes ?? null,
    checkedAt,
    error,
    canInstall: false,
    source
  };
}

export interface WebUpdateCheckerOptions {
  currentVersion: string;
  fetchImpl?: FetchLike;
  now?: () => number;
  timeoutMs?: number;
  ttlMs?: number;
  forceGapMs?: number;
  errorTtlMs?: number;
}

/**
 * Кэширующий чекер обновлений для веб-пульта: обычные запросы не чаще TTL,
 * принудительная проверка — не чаще forceGapMs, ошибки кэшируются ненадолго.
 */
export class WebUpdateChecker {
  private readonly currentVersion: string;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly ttlMs: number;
  private readonly forceGapMs: number;
  private readonly errorTtlMs: number;
  private cache: { release: LatestRelease; checkedAt: number } | null = null;
  private lastError: { message: string; at: number } | null = null;
  private inflight: Promise<LatestRelease> | null = null;

  constructor(opts: WebUpdateCheckerOptions) {
    this.currentVersion = opts.currentVersion;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.now = opts.now ?? Date.now;
    this.timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
    this.ttlMs = opts.ttlMs ?? UPDATE_CHECK_TTL_MS;
    this.forceGapMs = opts.forceGapMs ?? FORCE_REFRESH_GAP_MS;
    this.errorTtlMs = opts.errorTtlMs ?? ERROR_TTL_MS;
  }

  private load(): Promise<LatestRelease> {
    if (!this.inflight) {
      let task: Promise<LatestRelease>;
      task = fetchLatestRelease(this.fetchImpl, this.timeoutMs).finally(() => {
        if (this.inflight === task) this.inflight = null;
      });
      this.inflight = task;
    }
    return this.inflight;
  }

  async get(refresh: boolean): Promise<WebUpdateStatusDTO> {
    const now = this.now();
    if (this.cache) {
      const age = now - this.cache.checkedAt;
      if (!refresh && age < this.ttlMs) {
        return buildWebUpdateStatus(this.currentVersion, this.cache.release, this.cache.checkedAt, "cache", null);
      }
      if (refresh && age >= 0 && age < this.forceGapMs) {
        return buildWebUpdateStatus(this.currentVersion, this.cache.release, this.cache.checkedAt, "cache", null);
      }
    }
    if (!refresh && !this.cache && this.lastError && now - this.lastError.at < this.errorTtlMs) {
      return buildWebUpdateStatus(this.currentVersion, null, null, "none", this.lastError.message);
    }
    try {
      const release = await this.load();
      const checkedAt = this.now();
      this.cache = { release, checkedAt };
      this.lastError = null;
      return buildWebUpdateStatus(this.currentVersion, release, checkedAt, "github", null);
    } catch (err) {
      const message = err instanceof UpdateCheckError ? err.message : "Не удалось проверить обновления на GitHub.";
      this.lastError = { message, at: this.now() };
      if (this.cache) {
        return buildWebUpdateStatus(this.currentVersion, this.cache.release, this.cache.checkedAt, "cache", message);
      }
      return buildWebUpdateStatus(this.currentVersion, null, null, "none", message);
    }
  }
}
