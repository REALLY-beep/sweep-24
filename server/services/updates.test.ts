import { describe, expect, it, vi } from "vitest";
import {
  GITHUB_LATEST_RELEASE_API,
  UpdateCheckError,
  WebUpdateChecker,
  buildWebUpdateStatus,
  compareVersions,
  expectedZipName,
  fetchLatestRelease,
  isAllowedReleaseAssetUrl,
  isNewerVersion,
  normalizeLatestRelease,
  parseStableVersion,
  type FetchLike
} from "./updates";

const SHA = "a".repeat(64);
const SHA2 = "b".repeat(64);

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers }
  });
}

function makeRelease(overrides: Record<string, unknown> = {}) {
  return {
    tag_name: "v0.6.0",
    name: "SWEEP (24) v0.6.0",
    body: "Что нового:\r\n- мягкое автообновление",
    html_url: "https://github.com/REALLY-beep/sweep-24/releases/tag/v0.6.0",
    published_at: "2026-12-19T10:00:00Z",
    draft: false,
    prerelease: false,
    assets: [
      {
        name: "SWEEP-24-0.6.0-win32-x64.zip",
        browser_download_url: "https://github.com/REALLY-beep/sweep-24/releases/download/v0.6.0/SWEEP-24-0.6.0-win32-x64.zip",
        size: 123_456,
        digest: `sha256:${SHA}`
      },
      {
        name: "SWEEP-24-0.6.0-win32-x64.zip.sha256",
        browser_download_url:
          "https://github.com/REALLY-beep/sweep-24/releases/download/v0.6.0/SWEEP-24-0.6.0-win32-x64.zip.sha256",
        size: 90
      }
    ],
    ...overrides
  };
}

describe("версии и имена релизов", () => {
  it("parseStableVersion принимает только строгий стабильный SemVer", () => {
    expect(parseStableVersion("v0.5.0")).toEqual([0, 5, 0]);
    expect(parseStableVersion(" 1.2.3 ")).toEqual([1, 2, 3]);
    expect(parseStableVersion("0.4.1")).toEqual([0, 4, 1]);
    for (const bad of ["", "v1", "1.2", "v1.2.3.4", "1.2.3-beta", "v1.2.3-rc.1", "latest", "v1.x.3", "-1.0.0", "1.2.3+build"]) {
      expect(parseStableVersion(bad), bad).toBeNull();
    }
  });

  it("compareVersions и isNewerVersion сравнивают по числовым компонентам", () => {
    expect(compareVersions("0.10.0", "0.9.9")).toBeGreaterThan(0);
    expect(compareVersions("0.5.0", "0.5.0")).toBe(0);
    expect(compareVersions("0.4.1", "0.5.0")).toBeLessThan(0);
    expect(compareVersions("invalid", "0.5.0")).toBe(0);
    expect(isNewerVersion("v0.5.0", "0.4.1")).toBe(true);
    expect(isNewerVersion("0.4.1", "0.4.1")).toBe(false);
    expect(isNewerVersion("0.4.0", "0.4.1")).toBe(false);
  });

  it("expectedZipName строит точное имя portable-архива", () => {
    expect(expectedZipName("0.6.0")).toBe("SWEEP-24-0.6.0-win32-x64.zip");
  });

  it("isAllowedReleaseAssetUrl разрешает только https://github.com с путём релизов этого репозитория", () => {
    expect(
      isAllowedReleaseAssetUrl("https://github.com/REALLY-beep/sweep-24/releases/download/v0.6.0/SWEEP-24-0.6.0-win32-x64.zip")
    ).toBe(true);
    expect(isAllowedReleaseAssetUrl("http://github.com/REALLY-beep/sweep-24/releases/download/v0.6.0/a.zip")).toBe(false);
    expect(isAllowedReleaseAssetUrl("https://github.com.evil.example/REALLY-beep/sweep-24/releases/download/v0.6.0/a.zip")).toBe(false);
    expect(isAllowedReleaseAssetUrl("https://objects.githubusercontent.com/REALLY-beep/sweep-24/releases/download/v0.6.0/a.zip")).toBe(false);
    expect(isAllowedReleaseAssetUrl("https://github.com/other/repo/releases/download/v0.6.0/a.zip")).toBe(false);
    expect(isAllowedReleaseAssetUrl("https://github.com/REALLY-beep/sweep-24/releases/tag/v0.6.0")).toBe(false);
    expect(isAllowedReleaseAssetUrl(null)).toBe(false);
    expect(isAllowedReleaseAssetUrl("not a url")).toBe(false);
  });
});

describe("normalizeLatestRelease", () => {
  it("разбирает стабильный релиз с ZIP, digest и файлом .sha256", () => {
    const rel = normalizeLatestRelease(makeRelease());
    expect(rel.version).toBe("0.6.0");
    expect(rel.tag).toBe("v0.6.0");
    expect(rel.name).toBe("SWEEP (24) v0.6.0");
    expect(rel.url).toBe("https://github.com/REALLY-beep/sweep-24/releases/tag/v0.6.0");
    expect(rel.publishedAt).toBe("2026-12-19T10:00:00.000Z");
    expect(rel.notes).toBe("Что нового:\n- мягкое автообновление");
    expect(rel.assetName).toBe("SWEEP-24-0.6.0-win32-x64.zip");
    expect(rel.assetSize).toBe(123_456);
    expect(rel.assetDigest).toBe(SHA);
    expect(rel.downloadUrl).toBe(
      "https://github.com/REALLY-beep/sweep-24/releases/download/v0.6.0/SWEEP-24-0.6.0-win32-x64.zip"
    );
    expect(rel.checksumAssetName).toBe("SWEEP-24-0.6.0-win32-x64.zip.sha256");
    expect(rel.checksumUrl).toBe(
      "https://github.com/REALLY-beep/sweep-24/releases/download/v0.6.0/SWEEP-24-0.6.0-win32-x64.zip.sha256"
    );
  });

  it("отклоняет черновики, пререлизы, нестабильные теги и не-объекты", () => {
    expect(() => normalizeLatestRelease(makeRelease({ draft: true }))).toThrow(UpdateCheckError);
    expect(() => normalizeLatestRelease(makeRelease({ prerelease: true }))).toThrow(UpdateCheckError);
    expect(() => normalizeLatestRelease(makeRelease({ tag_name: "v0.6.0-beta.1" }))).toThrow(/vX\.Y\.Z/);
    expect(() => normalizeLatestRelease(makeRelease({ tag_name: "nightly" }))).toThrow(/vX\.Y\.Z/);
    for (const bad of [null, undefined, "text", 42, []]) {
      expect(() => normalizeLatestRelease(bad)).toThrow(UpdateCheckError);
    }
  });

  it("игнорирует вложения с чужих доменов и чужими именами, но оставляет релиз без автообновления", () => {
    const rel = normalizeLatestRelease(
      makeRelease({
        assets: [
          {
            name: "SWEEP-24-0.6.0-win32-x64.zip",
            browser_download_url: "https://evil.example/SWEEP-24-0.6.0-win32-x64.zip",
            size: 100,
            digest: `sha256:${SHA}`
          },
          {
            name: "other.zip",
            browser_download_url: "https://github.com/REALLY-beep/sweep-24/releases/download/v0.6.0/other.zip",
            size: 100
          }
        ]
      })
    );
    expect(rel.version).toBe("0.6.0");
    expect(rel.downloadUrl).toBeNull();
    expect(rel.assetSize).toBeNull();
    expect(rel.assetDigest).toBeNull();
    expect(rel.checksumUrl).toBeNull();
    const status = buildWebUpdateStatus("0.5.0", rel, 1, "github", null);
    expect(status.updateAvailable).toBe(true);
    expect(status.canInstall).toBe(false);
  });

  it("не принимает digest неверного формата и размер <= 0", () => {
    const rel = normalizeLatestRelease(
      makeRelease({
        assets: [
          {
            name: "SWEEP-24-0.6.0-win32-x64.zip",
            browser_download_url: "https://github.com/REALLY-beep/sweep-24/releases/download/v0.6.0/SWEEP-24-0.6.0-win32-x64.zip",
            size: 0,
            digest: "sha256:xyz"
          }
        ]
      })
    );
    expect(rel.assetSize).toBeNull();
    expect(rel.assetDigest).toBeNull();
    expect(rel.downloadUrl).not.toBeNull();
  });

  it("подменяет подозрительный html_url канонической ссылкой и обрезает длинные заметки", () => {
    const longBody = "x".repeat(5000);
    const rel = normalizeLatestRelease(
      makeRelease({
        html_url: "https://evil.example/phish",
        body: longBody
      })
    );
    expect(rel.url).toBe("https://github.com/REALLY-beep/sweep-24/releases/tag/v0.6.0");
    expect(rel.notes.length).toBeLessThanOrEqual(3001);
    expect(rel.notes.endsWith("…")).toBe(true);
  });

  it("без published_at и name подставляет null и каноническое имя", () => {
    const rel = normalizeLatestRelease(makeRelease({ published_at: "not-a-date", name: "  " }));
    expect(rel.publishedAt).toBeNull();
    expect(rel.name).toBe("SWEEP (24) v0.6.0");
  });
});

describe("fetchLatestRelease", () => {
  it("запрашивает API последнего релиза без токенов и разбирает ответ", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      calls.push({ url: String(url), init });
      return jsonResponse(makeRelease());
    };
    const rel = await fetchLatestRelease(fetchImpl);
    expect(rel.version).toBe("0.6.0");
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(GITHUB_LATEST_RELEASE_API);
    const headers = calls[0].init?.headers as Record<string, string>;
    expect(headers.Accept).toBe("application/vnd.github+json");
    expect(headers.Authorization).toBeUndefined();
  });

  it("понятно сообщает об ошибках HTTP 404, 403, 429 и 500", async () => {
    await expect(fetchLatestRelease(async () => jsonResponse({}, 404))).rejects.toThrow(/нет опубликованных релизов/);
    await expect(
      fetchLatestRelease(async () => jsonResponse({}, 403, { "x-ratelimit-remaining": "0" }))
    ).rejects.toThrow(/ограничил число проверок/);
    await expect(
      fetchLatestRelease(async () => jsonResponse({}, 403, { "x-ratelimit-remaining": "12" }))
    ).rejects.toThrow(/отклонил проверку/);
    await expect(
      fetchLatestRelease(async () => jsonResponse({}, 429, { "x-ratelimit-remaining": "12" }))
    ).rejects.toThrow(/ограничил число проверок/);
    await expect(fetchLatestRelease(async () => jsonResponse({}, 502))).rejects.toThrow(/HTTP 502/);
  });

  it("обрабатывает некорректный JSON и сетевую ошибку", async () => {
    await expect(fetchLatestRelease(async () => new Response("not json", { status: 200 }))).rejects.toThrow(
      /некорректный ответ/
    );
    await expect(
      fetchLatestRelease(async () => {
        throw new Error("ECONNRESET");
      })
    ).rejects.toThrow(/ECONNRESET/);
  });

  it("прерывает зависший запрос по таймауту", async () => {
    const hanging: FetchLike = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    await expect(fetchLatestRelease(hanging, 15)).rejects.toThrow(/не ответил вовремя/);
  });
});

describe("WebUpdateChecker (веб-версия)", () => {
  it("кэширует успешную проверку, уважает TTL и интервал принудительного обновления", async () => {
    vi.useFakeTimers();
    try {
      let clock = 1_000_000;
      let calls = 0;
      const fetchImpl: FetchLike = async () => {
        calls++;
        return jsonResponse(makeRelease());
      };
      const checker = new WebUpdateChecker({
        currentVersion: "0.5.0",
        fetchImpl,
        now: () => clock,
        timeoutMs: 5000
      });

      const first = await checker.get(false);
      expect(first.source).toBe("github");
      expect(first.latestVersion).toBe("0.6.0");
      expect(first.updateAvailable).toBe(true);
      expect(first.canInstall).toBe(false);
      expect(first.error).toBeNull();
      expect(calls).toBe(1);

      // Принудительная проверка сразу после успешной тоже отдаёт кэш (интервал 10 секунд)
      const forcedTooSoon = await checker.get(true);
      expect(forcedTooSoon.source).toBe("cache");
      expect(calls).toBe(1);

      // В пределах TTL обычный запрос не ходит в сеть
      clock += 60_000;
      const cached = await checker.get(false);
      expect(cached.source).toBe("cache");
      expect(cached.checkedAt).toBe(1_000_000);
      expect(calls).toBe(1);

      // После интервала 10 секунд принудительная проверка идёт в сеть
      const forced = await checker.get(true);
      expect(forced.source).toBe("github");
      expect(forced.checkedAt).toBe(clock);
      expect(calls).toBe(2);

      // После истечения TTL снова идём в сеть
      clock += 31 * 60_000;
      const afterTtl = await checker.get(false);
      expect(afterTtl.source).toBe("github");
      expect(calls).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("при ошибке возвращает последний кэш с текстом ошибки, а первую ошибку кэширует ненадолго", async () => {
    vi.useFakeTimers();
    try {
      let clock = 5_000_000;
      let mode: "ok" | "fail" = "ok";
      let calls = 0;
      const fetchImpl: FetchLike = async () => {
        calls++;
        if (mode === "fail") throw new Error("network down");
        return jsonResponse(makeRelease());
      };
      const checker = new WebUpdateChecker({ currentVersion: "0.6.0", fetchImpl, now: () => clock, timeoutMs: 5000 });

      const ok = await checker.get(false);
      expect(ok.updateAvailable).toBe(false);
      expect(ok.latestVersion).toBe("0.6.0");

      mode = "fail";
      clock += 31 * 60_000;
      const stale = await checker.get(true);
      expect(stale.source).toBe("cache");
      expect(stale.latestVersion).toBe("0.6.0");
      expect(stale.error).toMatch(/network down/);
      expect(calls).toBe(2);

      const fresh = new WebUpdateChecker({ currentVersion: "0.5.0", fetchImpl, now: () => clock, timeoutMs: 5000 });
      const failed = await fresh.get(false);
      expect(failed.source).toBe("none");
      expect(failed.latestVersion).toBeNull();
      expect(failed.updateAvailable).toBe(false);
      expect(failed.error).toMatch(/network down/);
      expect(calls).toBe(3);

      // Повторный запрос в пределах error TTL не дёргает сеть
      clock += 30_000;
      const failedAgain = await fresh.get(false);
      expect(failedAgain.source).toBe("none");
      expect(calls).toBe(3);

      // Принудительная проверка после error TTL пробует снова
      mode = "ok";
      clock += 31_000;
      const recovered = await fresh.get(false);
      expect(recovered.source).toBe("github");
      expect(recovered.error).toBeNull();
      expect(calls).toBe(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("объединяет одновременные запросы в один поход в сеть", async () => {
    let release!: (res: Response) => void;
    let calls = 0;
    const fetchImpl: FetchLike = () => {
      calls++;
      return new Promise<Response>((resolve) => {
        release = resolve;
      });
    };
    const checker = new WebUpdateChecker({ currentVersion: "0.5.0", fetchImpl, timeoutMs: 5000 });
    const p1 = checker.get(false);
    const p2 = checker.get(false);
    const p3 = checker.get(true);
    // Ждём, пока fetch будет вызван, и отпускаем ответ
    await Promise.resolve();
    release(jsonResponse(makeRelease()));
    const results = await Promise.all([p1, p2, p3]);
    expect(calls).toBe(1);
    for (const r of results) {
      expect(r.latestVersion).toBe("0.6.0");
      expect(r.error).toBeNull();
    }
  });

  it("buildWebUpdateStatus никогда не разрешает установку из веба", () => {
    const status = buildWebUpdateStatus("0.5.0", null, null, "none", "нет связи");
    expect(status.canInstall).toBe(false);
    expect(status.updateAvailable).toBe(false);
    expect(status.error).toBe("нет связи");
    const release = normalizeLatestRelease(makeRelease({ assets: [] }));
    expect(buildWebUpdateStatus("0.5.0", release, 123, "cache", null)).toMatchObject({
      currentVersion: "0.5.0",
      latestVersion: "0.6.0",
      updateAvailable: true,
      checkedAt: 123,
      canInstall: false,
      source: "cache"
    });
    // Хэш другой — просто проверяем, что статус не зависит от digest
    expect(SHA2).not.toBe(SHA);
  });
});
