import { afterEach, describe, expect, it, vi } from "vitest";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REAL_HELPER = path.join(HERE, "apply-update.ps1");
const updaterLib = require("./updater.cjs") as {
  createUpdater: (options: Record<string, unknown>) => any;
  checkSupport: (opts: Record<string, unknown>) => { supported: boolean; reason: string | null };
  parseStableVersion: (raw: unknown) => [number, number, number] | null;
  compareVersions: (a: string, b: string) => number;
  isNewerVersion: (candidate: string, current: string) => boolean;
  expectedZipName: (version: string) => string;
  normalizeRelease: (raw: unknown) => any;
  parseChecksumFile: (text: string, expectedName: string) => { ok: boolean; hash?: string; error?: string };
  validatePreparedApp: (stagingDir: string, expectedVersion: string) => boolean;
  hasUserExtras: (installDir: string) => boolean;
  isAllowedAssetUrl: (url: unknown) => boolean;
  buildSwitchLauncher: (helperPath: string, manifestPath: string, workingDir: string) => string;
  REPO: string;
  RELEASES_PAGE: string;
};

const {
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
} = updaterLib;

const tempDirs: string[] = [];

function tempDir(prefix = "sweep-upd-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows может держать файл недолго после завершения процесса
    }
  }
});

function sha256(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function makeAppTree(root: string, version = "0.6.0", opts: { withExe?: boolean } = {}): string {
  const appDir = path.join(root, "resources", "app");
  fs.mkdirSync(path.join(appDir, "build"), { recursive: true });
  fs.mkdirSync(path.join(appDir, "dist"), { recursive: true });
  const files: Record<string, string> = {
    "main.cjs": "// main",
    "preload.cjs": "// preload",
    "updater.cjs": "// updater",
    "apply-update.ps1": "# helper",
    "icon.ico": "ico",
    LICENSE: "MIT",
    "THIRD-PARTY-NOTICES.txt": "notices",
    "build/server.cjs": "// server",
    "dist/index.html": "<html></html>"
  };
  for (const [rel, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(appDir, rel), content);
  }
  fs.writeFileSync(path.join(appDir, "package.json"), JSON.stringify({ name: "sweep-24-desktop", version }));
  if (opts.withExe !== false) fs.writeFileSync(path.join(root, "SWEEP-24.exe"), "MZ");
  return appDir;
}

function makeInstallDir(root: string): string {
  const installDir = path.join(root, "SWEEP-24");
  const appDir = path.join(installDir, "resources", "app");
  fs.mkdirSync(appDir, { recursive: true });
  fs.writeFileSync(path.join(installDir, "SWEEP-24.exe"), "OLD-EXE");
  fs.writeFileSync(path.join(appDir, "main.cjs"), "// old main");
  fs.writeFileSync(path.join(appDir, "package.json"), JSON.stringify({ name: "sweep-24-desktop", version: "0.4.1" }));
  return installDir;
}

interface Env {
  root: string;
  userData: string;
  installDir: string;
  helperPath: string;
}

function makeEnv(): Env {
  const root = tempDir();
  const userData = path.join(root, "userdata");
  const installDir = makeInstallDir(root);
  const helperPath = path.join(root, "helper.ps1");
  fs.mkdirSync(userData, { recursive: true });
  fs.writeFileSync(helperPath, "# dummy helper\n");
  return { root, userData, installDir, helperPath };
}

function releaseJson(version: string, zip: Buffer, opts: { digest?: string | null; checksum?: boolean; tag?: string } = {}) {
  const zipName = expectedZipName(version);
  const digest = opts.digest === undefined ? sha256(zip) : opts.digest;
  const assets: Record<string, unknown>[] = [
    {
      name: zipName,
      browser_download_url: `https://github.com/REALLY-beep/sweep-24/releases/download/v${version}/${zipName}`,
      size: zip.length,
      ...(digest ? { digest: `sha256:${digest}` } : {})
    }
  ];
  if (opts.checksum !== false) {
    assets.push({
      name: `${zipName}.sha256`,
      browser_download_url: `https://github.com/REALLY-beep/sweep-24/releases/download/v${version}/${zipName}.sha256`,
      size: 96
    });
  }
  return {
    tag_name: opts.tag ?? `v${version}`,
    name: `SWEEP (24) v${version}`,
    body: "Изменения релиза",
    html_url: `https://github.com/REALLY-beep/sweep-24/releases/tag/v${version}`,
    published_at: "2026-12-19T10:00:00Z",
    draft: false,
    prerelease: false,
    assets
  };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

function makeUpdater(env: Env, fetchImpl: any, extra: Record<string, unknown> = {}) {
  const states: any[] = [];
  const logs: string[] = [];
  const updater = createUpdater({
    currentVersion: "0.4.1",
    userData: env.userData,
    installDir: env.installDir,
    helperSourcePath: env.helperPath,
    fetchImpl,
    platform: "win32",
    arch: "x64",
    isPackaged: true,
    support: { supported: true, reason: null },
    processId: 999_999,
    log: (line: string) => logs.push(line),
    onState: (state: any) => states.push(state),
    now: () => 1_800_000_000_000,
    ...extra
  });
  return { updater, states, logs };
}

describe("чистые функции обновлятора", () => {
  it("версии, имена архивов и ссылки", () => {
    expect(parseStableVersion("v0.6.0")).toEqual([0, 6, 0]);
    expect(parseStableVersion("0.6.0-rc.1")).toBeNull();
    expect(parseStableVersion("latest")).toBeNull();
    expect(compareVersions("0.10.0", "0.9.0")).toBeGreaterThan(0);
    expect(isNewerVersion("0.5.0", "0.4.1")).toBe(true);
    expect(isNewerVersion("0.4.1", "0.4.1")).toBe(false);
    expect(expectedZipName("0.5.0")).toBe("SWEEP-24-0.5.0-win32-x64.zip");
    expect(REPO).toBe("REALLY-beep/sweep-24");
    expect(RELEASES_PAGE).toBe("https://github.com/REALLY-beep/sweep-24/releases");

    expect(isAllowedAssetUrl("https://github.com/REALLY-beep/sweep-24/releases/download/v0.6.0/a.zip")).toBe(true);
    expect(isAllowedAssetUrl("https://github.com/REALLY-beep/sweep-24/releases/download/v0.6.0/a.zip?x=1")).toBe(true);
    expect(isAllowedAssetUrl("http://github.com/REALLY-beep/sweep-24/releases/download/v0.6.0/a.zip")).toBe(false);
    expect(isAllowedAssetUrl("https://github.com/REALLY-beep/sweep-24/releases/tag/v0.6.0")).toBe(false);
    const lookalike = ["https://github.com.evil.test/REALLY-beep/sweep-24/releases/download/v0.6.0/a.zip"];
    for (const url of [...lookalike, "https://evil.test/a.zip", "", null, 42]) {
      expect(isAllowedAssetUrl(url), String(url)).toBe(false);
    }
  });

  it("buildSwitchLauncher передаёт помощнику безопасный рабочий каталог", () => {
    const encoded = buildSwitchLauncher(
      "C:\\Users\\O'Brien\\AppData\\updates\\apply-update.ps1",
      "C:\\Users\\O'Brien\\AppData\\updates\\switch-manifest.json",
      "C:\\Users\\O'Brien\\AppData\\updates"
    );
    const script = Buffer.from(encoded, "base64").toString("utf16le");
    expect(script).toContain("$workDir = 'C:\\Users\\O''Brien\\AppData\\updates'");
    expect(script).toContain("-WorkingDirectory $workDir");
  });

  it("parseChecksumFile разбирает sha256sum-формат и отклоняет мусор", () => {
    const hash = "a".repeat(64);
    const zip = "SWEEP-24-0.5.0-win32-x64.zip";
    expect(parseChecksumFile(`${hash}  ${zip}\n`, zip)).toEqual({ ok: true, hash });
    expect(parseChecksumFile(`\uFEFF${hash.toUpperCase()} *${zip}\r\n`, zip)).toEqual({ ok: true, hash });
    expect(parseChecksumFile(`${hash}\n`, zip)).toEqual({ ok: true, hash });
    expect(parseChecksumFile(`${hash}  ./${zip}`, zip)).toEqual({ ok: true, hash });
    expect(parseChecksumFile(`${hash}  other.zip`, zip)).toMatchObject({ ok: false });
    expect(parseChecksumFile("", zip)).toMatchObject({ ok: false });
    expect(parseChecksumFile("not-a-hash  file.zip", zip)).toMatchObject({ ok: false });
    expect(parseChecksumFile(`${hash.slice(0, 63)}  ${zip}`, zip)).toMatchObject({ ok: false });
  });

  it("normalizeRelease: строгий стабильный релиз, допустимые URL и digest", () => {
    const zip = Buffer.from("fake-zip-bytes");
    const rel = normalizeRelease(releaseJson("0.6.0", zip));
    expect(rel.version).toBe("0.6.0");
    expect(rel.assetName).toBe("SWEEP-24-0.6.0-win32-x64.zip");
    expect(rel.assetSize).toBe(zip.length);
    expect(rel.assetDigest).toBe(sha256(zip));
    expect(rel.checksumUrl).toContain("SWEEP-24-0.6.0-win32-x64.zip.sha256");
    expect(rel.notes).toBe("Изменения релиза");

    expect(() => normalizeRelease({ ...releaseJson("0.6.0", zip), draft: true })).toThrow(/черновик|пререлиз/);
    expect(() => normalizeRelease({ ...releaseJson("0.6.0", zip), prerelease: true })).toThrow(/черновик|пререлиз/);
    expect(() => normalizeRelease(releaseJson("0.6.0", zip, { tag: "nightly" }))).toThrow(/vX\.Y\.Z/);
    expect(() => normalizeRelease(null)).toThrow(/некорректный ответ/);

    const badUrl = releaseJson("0.6.0", zip);
    badUrl.assets[0].browser_download_url = "https://evil.example/SWEEP-24-0.6.0-win32-x64.zip";
    const noUrl = normalizeRelease(badUrl);
    expect(noUrl.downloadUrl).toBeNull();
    expect(noUrl.assetName).toBeNull();

    const longNotes = normalizeRelease({ ...releaseJson("0.6.0", zip), body: "y".repeat(4000) });
    expect(longNotes.notes.length).toBeLessThanOrEqual(3001);
    expect(longNotes.notes.endsWith("…")).toBe(true);

    const evilHtml = normalizeRelease({ ...releaseJson("0.6.0", zip), html_url: "https://evil.example/x" });
    expect(evilHtml.url).toBe("https://github.com/REALLY-beep/sweep-24/releases/tag/v0.6.0");
  });

  it("validatePreparedApp проверяет полноту и состав будущей сборки", () => {
    const okDir = tempDir();
    makeAppTree(okDir, "0.6.0");
    expect(validatePreparedApp(okDir, "0.6.0")).toBe(true);

    expect(() => validatePreparedApp(okDir, "0.6.1")).toThrow(/не совпадает с версией релиза/);

    const noExe = tempDir();
    makeAppTree(noExe, "0.6.0", { withExe: false });
    expect(() => validatePreparedApp(noExe, "0.6.0")).toThrow(/нет SWEEP-24\.exe/);

    const extra = tempDir();
    const appDir = makeAppTree(extra, "0.6.0");
    fs.writeFileSync(path.join(appDir, "evil.cjs"), "x");
    expect(() => validatePreparedApp(extra, "0.6.0")).toThrow(/неразрешённый файл/);

    const missing = tempDir();
    const appDir2 = makeAppTree(missing, "0.6.0");
    fs.rmSync(path.join(appDir2, "preload.cjs"));
    expect(() => validatePreparedApp(missing, "0.6.0")).toThrow(/preload\.cjs/);

    const wrongPkg = tempDir();
    const appDir3 = makeAppTree(wrongPkg, "0.6.0");
    fs.writeFileSync(path.join(appDir3, "package.json"), JSON.stringify({ name: "other-app", version: "0.6.0" }));
    expect(() => validatePreparedApp(wrongPkg, "0.6.0")).toThrow(/чужой package\.json/);

    const extraBuild = tempDir();
    const appDir4 = makeAppTree(extraBuild, "0.6.0");
    fs.writeFileSync(path.join(appDir4, "build", "extra.cjs"), "x");
    expect(() => validatePreparedApp(extraBuild, "0.6.0")).toThrow(/только server\.cjs/);
  });

  it("hasUserExtras отличает чистую portable-сборку от папки с пользовательскими файлами", () => {
    const clean = tempDir();
    makeInstallDir(clean);
    expect(hasUserExtras(path.join(clean, "SWEEP-24"))).toBe(false);

    const withFile = tempDir();
    const inst = makeInstallDir(withFile);
    fs.writeFileSync(path.join(inst, "notes.txt"), "мои заметки");
    expect(hasUserExtras(inst)).toBe(true);

    const withAppExtra = tempDir();
    const inst2 = makeInstallDir(withAppExtra);
    fs.writeFileSync(path.join(inst2, "resources", "app", "user.cjs"), "x");
    expect(hasUserExtras(inst2)).toBe(true);

    const withResExtra = tempDir();
    const inst3 = makeInstallDir(withResExtra);
    fs.writeFileSync(path.join(inst3, "resources", "extra.bin"), "x");
    expect(hasUserExtras(inst3)).toBe(true);

    expect(hasUserExtras(path.join(tempDir(), "missing"))).toBe(true);
  });

  it("checkSupport отклоняет неподходящие платформы, пути и отсутствие helper", () => {
    const root = tempDir();
    const installDir = makeInstallDir(root);
    const userData = path.join(root, "userdata");
    fs.mkdirSync(userData);
    const helperSourcePath = path.join(root, "apply-update.ps1");
    fs.writeFileSync(helperSourcePath, "# helper");
    const base = { platform: "win32", arch: "x64", isPackaged: true, installDir, userData, helperSourcePath };

    expect(checkSupport({ ...base, platform: "linux" }).supported).toBe(false);
    expect(checkSupport({ ...base, platform: "darwin" }).supported).toBe(false);
    expect(checkSupport({ ...base, arch: "arm64" }).supported).toBe(false);
    expect(checkSupport({ ...base, isPackaged: false }).supported).toBe(false);
    expect(checkSupport({ ...base, helperSourcePath: path.join(root, "missing.ps1") }).supported).toBe(false);
    expect(checkSupport({ ...base, userData: path.join(installDir, "data") }).supported).toBe(false);
    expect(checkSupport({ ...base, userData: installDir }).supported).toBe(false);

    // Результат для «своей» платформы зависит от ОС и архитектуры машины, на которой идут тесты
    const native = checkSupport({ ...base, platform: process.platform, arch: process.arch });
    expect(native.supported).toBe(process.platform === "win32" && process.arch === "x64");
    if (native.supported) expect(native.reason).toBeNull();
    else expect(typeof native.reason).toBe("string");
  });
});

describe("createUpdater: проверка обновлений", () => {
  it("check(): доступное обновление, кэш TTL и принудительная проверка", async () => {
    const env = makeEnv();
    const zip = Buffer.from("zip-content");
    let calls = 0;
    const fetchImpl = async () => {
      calls++;
      return jsonResponse(releaseJson("0.6.0", zip));
    };
    let clock = 1_800_000_000_000;
    const { updater, states } = makeUpdater(env, fetchImpl, { now: () => clock });

    expect(updater.getState()).toMatchObject({
      phase: "idle",
      currentVersion: "0.4.1",
      supported: true,
      canCheck: true,
      canDownload: false
    });

    const s1 = await updater.check({ refresh: false });
    expect(calls).toBe(1);
    expect(s1).toMatchObject({
      phase: "available",
      latestVersion: "0.6.0",
      updateAvailable: true,
      canDownload: true,
      canApply: false,
      assetName: "SWEEP-24-0.6.0-win32-x64.zip",
      totalBytes: zip.length
    });
    expect(s1.releaseNotes).toBe("Изменения релиза");
    expect(states.map((s) => s.phase)).toContain("checking");

    // В пределах TTL без refresh — без нового запроса
    clock += 60_000;
    const s2 = await updater.check({ refresh: false });
    expect(calls).toBe(1);
    expect(s2.phase).toBe("available");

    // refresh=true идёт в сеть
    const s3 = await updater.check({ refresh: true });
    expect(calls).toBe(2);
    expect(s3.phase).toBe("available");
  });

  it("check(): актуальная версия и релиз без проверяемого архива", async () => {
    const env = makeEnv();
    const zip = Buffer.from("zip-content");

    const same = makeUpdater(env, async () => jsonResponse(releaseJson("0.4.1", zip)));
    const upToDate = await same.updater.check({ refresh: true });
    expect(upToDate).toMatchObject({ phase: "up-to-date", updateAvailable: false, latestVersion: "0.4.1", canDownload: false });

    const env2 = makeEnv();
    const noChecksum = releaseJson("0.6.0", zip, { digest: null, checksum: false });
    const withoutAsset = makeUpdater(env2, async () => jsonResponse(noChecksum));
    const available = await withoutAsset.updater.check({ refresh: true });
    expect(available.phase).toBe("available");
    expect(available.updateAvailable).toBe(true);
    expect(available.canDownload).toBe(false);
    expect(available.message).toMatch(/скачайте вручную/);

    // download() без пригодного вложения переводит в error
    const failed = await withoutAsset.updater.download();
    expect(failed.phase).toBe("error");
    expect(failed.error).toMatch(/скачайте новую версию вручную/);
  });

  it("check(): ошибки сети и HTTP показываются понятным текстом", async () => {
    const env = makeEnv();
    const failing = makeUpdater(env, async () => {
      throw new Error("offline");
    });
    const state = await failing.updater.check({ refresh: true });
    expect(state.phase).toBe("error");
    expect(state.error).toMatch(/offline/);
    expect(state.canCheck).toBe(true);
  });
});

describe("createUpdater: загрузка, проверка суммы и отмена", () => {
  it("отклоняет архив с несовпадающим digest GitHub и убирает временные файлы", async () => {
    const env = makeEnv();
    const zip = Buffer.from("real-zip-bytes");
    const rel = releaseJson("0.6.0", zip, { digest: "f".repeat(64) });
    const fetchImpl = async (url: string) => {
      if (url.includes("api.github.com")) return jsonResponse(rel);
      return new Response(zip, { status: 200, headers: { "content-length": String(zip.length) } });
    };
    const { updater } = makeUpdater(env, fetchImpl);
    await updater.check({ refresh: true });
    const state = await updater.download();
    expect(state.phase).toBe("error");
    expect(state.error).toMatch(/SHA-256 из GitHub не совпадает/);
    const updatesDir = path.join(env.userData, "updates");
    const leftovers = fs.readdirSync(updatesDir).filter((f) => f.endsWith(".zip") || f.endsWith(".part"));
    expect(leftovers).toEqual([]);
    expect(fs.existsSync(path.join(updatesDir, "transaction.json"))).toBe(false);
  });

  it("проверяет файл .sha256, если digest в API отсутствует", async () => {
    const env = makeEnv();
    const zip = Buffer.from("zip-for-checksum");
    const rel = releaseJson("0.6.0", zip, { digest: null });
    const fetchImpl = async (url: string) => {
      if (url.includes("api.github.com")) return jsonResponse(rel);
      if (url.endsWith(".sha256")) {
        return new Response(`${"0".repeat(64)}  SWEEP-24-0.6.0-win32-x64.zip\n`, { status: 200 });
      }
      return new Response(zip, { status: 200 });
    };
    const { updater } = makeUpdater(env, fetchImpl);
    await updater.check({ refresh: true });
    const state = await updater.download();
    expect(state.phase).toBe("error");
    expect(state.error).toMatch(/из файла \.sha256 не совпадает/);

    // А с правильным файлом .sha256 загрузка доходит до запуска помощника (который здесь не нужен — проверяем, что ошибка уже не про сумму)
    const env2 = makeEnv();
    const fetchImplOk = async (url: string) => {
      if (url.includes("api.github.com")) return jsonResponse(rel);
      if (url.endsWith(".sha256")) {
        return new Response(`${sha256(zip)}  SWEEP-24-0.6.0-win32-x64.zip\n`, { status: 200 });
      }
      return new Response(zip, { status: 200 });
    };
    const second = makeUpdater(env2, fetchImplOk, { powershellPath: process.execPath });
    await second.updater.check({ refresh: true });
    const next = await second.updater.download();
    // Настоящий PowerShell-helper с этим ZIP не запустится (это не ZIP), но сумма уже прошла
    expect(next.phase).toBe("error");
    expect(next.error).not.toMatch(/sha256/i);
  });

  it("отменяет загрузку по кнопке и возвращает фазу available", async () => {
    const env = makeEnv();
    const chunks = 60;
    const chunkSize = 16;
    const total = chunks * chunkSize;
    const rel = releaseJson("0.6.0", Buffer.alloc(total), { digest: null });
    const fetchImpl = async (url: string) => {
      if (url.includes("api.github.com")) return jsonResponse(rel);
      let sent = 0;
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (sent >= chunks) {
            controller.close();
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 8));
          sent++;
          controller.enqueue(new Uint8Array(chunkSize));
        }
      });
      return new Response(body, { status: 200, headers: { "content-length": String(total) } });
    };
    const { updater, states } = makeUpdater(env, fetchImpl);
    await updater.check({ refresh: true });
    const promise = updater.download();
    // Ждём, пока прогресс начнёт поступать
    for (let i = 0; i < 100; i++) {
      if (updater.getState().phase === "downloading" && updater.getState().receivedBytes > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(updater.getState().phase).toBe("downloading");
    expect(updater.getState().receivedBytes).toBeGreaterThan(0);
    const during = updater.getState();
    expect(during.canCancel).toBe(true);
    expect(during.percent).toBeGreaterThan(0);

    const cancelling = updater.cancel();
    expect(cancelling.message).toBe("Отменяем…");
    const final = await promise;
    expect(final.phase).toBe("available");
    expect(final.error).toBeNull();
    expect(final.message).toMatch(/Загрузка отменена/);
    expect(final.receivedBytes).toBe(0);
    const updatesDir = path.join(env.userData, "updates");
    expect(fs.readdirSync(updatesDir).filter((f) => f.endsWith(".part") || f.endsWith(".zip"))).toEqual([]);
    expect(states.some((s) => s.phase === "downloading")).toBe(true);
  });

  it("отклоняет неверный content-length и превышение размера", async () => {
    const env = makeEnv();
    const zip = Buffer.from("1234567890");
    const rel = releaseJson("0.6.0", zip);
    const fetchImpl = async (url: string) => {
      if (url.includes("api.github.com")) return jsonResponse(rel);
      return new Response(zip, { status: 200, headers: { "content-length": "5" } });
    };
    const { updater } = makeUpdater(env, fetchImpl);
    await updater.check({ refresh: true });
    const state = await updater.download();
    expect(state.phase).toBe("error");
    expect(state.error).toMatch(/Размер архива на GitHub не совпадает/);

    const env2 = makeEnv();
    const bigger = Buffer.from("1234567890-EXTRA");
    const fetchImpl2 = async (url: string) => {
      if (url.includes("api.github.com")) return jsonResponse(rel);
      return new Response(bigger, { status: 200 });
    };
    const second = makeUpdater(env2, fetchImpl2);
    await second.updater.check({ refresh: true });
    const state2 = await second.updater.download();
    expect(state2.phase).toBe("error");
    expect(state2.error).toMatch(/больше заявленного размера/);
  });

  it("download() не запускается без доступного обновления и при неподдерживаемой сборке", async () => {
    const env = makeEnv();
    const { updater } = makeUpdater(env, async () => jsonResponse({}));
    expect((await updater.download()).phase).toBe("idle");

    const env2 = makeEnv();
    const unsupported = createUpdater({
      currentVersion: "0.4.1",
      userData: env2.userData,
      installDir: env2.installDir,
      helperSourcePath: env2.helperPath,
      fetchImpl: async () => jsonResponse(releaseJson("0.6.0", Buffer.from("zip"))),
      platform: "linux",
      arch: "x64",
      isPackaged: true,
      log: () => {},
      onState: () => {}
    });
    const st = unsupported.getState();
    expect(st.supported).toBe(false);
    expect(st.phase).toBe("idle");
    expect(st.blockedReason).toMatch(/только в настольной версии для Windows/);
    const checked = await unsupported.check({ refresh: true });
    // Неподдерживаемая сборка всё равно может узнать о новой версии, но скачать её сама не может
    expect(checked.phase).toBe("available");
    expect(checked.supported).toBe(false);
    expect(checked.updateAvailable).toBe(true);
    expect(checked.canDownload).toBe(false);
    const blockedDownload = await unsupported.download();
    expect(blockedDownload.phase).toBe("available");
    expect(blockedDownload.error).toMatch(/Windows/);
  });
});

describe("createUpdater: восстановление состояния с диска", () => {
  it("находит подготовленное обновление и показывает ready", () => {
    const env = makeEnv();
    const id = "u-test-prepared";
    const stagingDir = path.join(env.root, `.sweep-update-${id}`);
    const backupDir = path.join(env.root, `.sweep-backup-${id}`);
    const dbBackupDir = path.join(env.userData, "updates", `db-backup-${id}`);
    makeAppTree(stagingDir, "0.6.0");
    fs.mkdirSync(path.join(env.userData, "updates"), { recursive: true });
    fs.writeFileSync(
      path.join(env.userData, "updates", "transaction.json"),
      JSON.stringify({
        id,
        phase: "prepared",
        oldVersion: "0.4.1",
        newVersion: "0.6.0",
        installDir: env.installDir,
        stagingDir,
        backupDir,
        dbBackupDir,
        exeName: "SWEEP-24.exe",
        keepBackup: false,
        releaseUrl: "https://github.com/REALLY-beep/sweep-24/releases/tag/v0.6.0",
        releaseName: "SWEEP (24) v0.6.0",
        releaseNotes: "notes",
        publishedAt: null,
        assetName: "SWEEP-24-0.6.0-win32-x64.zip",
        createdAt: 1,
        updatedAt: 2
      })
    );
    const { updater } = makeUpdater(env, async () => jsonResponse({}));
    const st = updater.getState();
    expect(st.phase).toBe("ready");
    expect(st.latestVersion).toBe("0.6.0");
    expect(st.updateAvailable).toBe(true);
    expect(st.canApply).toBe(true);
    expect(st.checkedAt).toBe(2);
  });

  it("удаляет повреждённое подготовленное обновление и возвращается в idle", () => {
    const env = makeEnv();
    const id = "u-test-broken";
    const stagingDir = path.join(env.root, `.sweep-update-${id}`);
    fs.mkdirSync(path.join(env.userData, "updates"), { recursive: true });
    fs.mkdirSync(stagingDir, { recursive: true });
    fs.writeFileSync(path.join(stagingDir, "junk.txt"), "x");
    fs.writeFileSync(
      path.join(env.userData, "updates", "transaction.json"),
      JSON.stringify({
        id,
        phase: "prepared",
        oldVersion: "0.4.1",
        newVersion: "0.6.0",
        installDir: env.installDir,
        stagingDir,
        backupDir: path.join(env.root, `.sweep-backup-${id}`),
        dbBackupDir: path.join(env.userData, "updates", `db-backup-${id}`)
      })
    );
    const { updater } = makeUpdater(env, async () => jsonResponse({}));
    expect(updater.getState().phase).toBe("idle");
    expect(fs.existsSync(stagingDir)).toBe(false);
    expect(fs.existsSync(path.join(env.userData, "updates", "transaction.json"))).toBe(false);
  });

  it("новая версия после переключения ждёт подтверждения (pendingConfirmId)", () => {
    const env = makeEnv();
    const id = "u-test-applying";
    const stagingDir = path.join(env.root, `.sweep-update-${id}`);
    fs.mkdirSync(path.join(env.userData, "updates"), { recursive: true });
    fs.writeFileSync(
      path.join(env.userData, "updates", "transaction.json"),
      JSON.stringify({
        id,
        phase: "applying",
        oldVersion: "0.4.1",
        newVersion: "0.6.0",
        installDir: env.installDir,
        stagingDir,
        backupDir: path.join(env.root, `.sweep-backup-${id}`),
        dbBackupDir: path.join(env.userData, "updates", `db-backup-${id}`),
        keepBackup: false,
        releaseUrl: "https://github.com/REALLY-beep/sweep-24/releases/tag/v0.6.0",
        updatedAt: 5
      })
    );
    const { updater } = makeUpdater(env, async () => jsonResponse({}), { currentVersion: "0.6.0" });
    expect(updater.pendingConfirmId).toBe(id);
    expect(updater.getState()).toMatchObject({ phase: "applying", currentVersion: "0.6.0", canCheck: false });
  });

  it("старая версия после отката фиксирует результат и убирает резервную копию базы", () => {
    const env = makeEnv();
    const id = "u-test-rolled";
    const stagingDir = path.join(env.root, `.sweep-update-${id}`);
    const dbBackupDir = path.join(env.userData, "updates", `db-backup-${id}`);
    fs.mkdirSync(path.join(env.userData, "updates"), { recursive: true });
    fs.mkdirSync(stagingDir, { recursive: true });
    fs.mkdirSync(dbBackupDir, { recursive: true });
    fs.writeFileSync(path.join(dbBackupDir, "sweep.db"), "old-db");
    fs.writeFileSync(path.join(env.userData, "updates", "transaction.json"), JSON.stringify({
      id,
      phase: "applying",
      oldVersion: "0.4.1",
      newVersion: "0.6.0",
      installDir: env.installDir,
      stagingDir,
      backupDir: path.join(env.root, `.sweep-backup-${id}`),
      dbBackupDir
    }));
    fs.writeFileSync(
      path.join(env.userData, "updates", "switch-result.json"),
      JSON.stringify({ id, stage: "rolled-back", ok: false, error: "New version did not confirm startup." })
    );
    const { updater } = makeUpdater(env, async () => jsonResponse({}));
    const st = updater.getState();
    expect(st.phase).toBe("idle");
    expect(st.lastResult).toMatchObject({ status: "rolled-back", fromVersion: "0.4.1", toVersion: "0.6.0" });
    expect(st.lastResult.message).toMatch(/автоматически восстановлена версия 0\.4\.1/);
    expect(fs.existsSync(stagingDir)).toBe(false);
    expect(fs.existsSync(dbBackupDir)).toBe(false);
    expect(fs.existsSync(path.join(env.userData, "updates", "transaction.json"))).toBe(false);
    expect(fs.existsSync(path.join(env.userData, "updates", "last-result.json"))).toBe(true);
  });

  it("старая версия при неясном результате сохраняет резервную папку и копию базы", () => {
    const env = makeEnv();
    const id = "u-test-failed";
    const backupDir = path.join(env.root, `.sweep-backup-${id}`);
    const dbBackupDir = path.join(env.userData, "updates", `db-backup-${id}`);
    fs.mkdirSync(path.join(env.userData, "updates"), { recursive: true });
    fs.mkdirSync(backupDir, { recursive: true });
    fs.writeFileSync(path.join(backupDir, "marker.txt"), "old");
    fs.mkdirSync(dbBackupDir, { recursive: true });
    fs.writeFileSync(path.join(dbBackupDir, "sweep.db"), "old-db");
    fs.writeFileSync(path.join(env.userData, "updates", "transaction.json"), JSON.stringify({
      id,
      phase: "applying",
      oldVersion: "0.4.1",
      newVersion: "0.6.0",
      installDir: env.installDir,
      stagingDir: path.join(env.root, `.sweep-update-${id}`),
      backupDir,
      dbBackupDir
    }));
    fs.writeFileSync(
      path.join(env.userData, "updates", "switch-result.json"),
      JSON.stringify({ id, stage: "launched", ok: true, error: "", newPid: 4242 })
    );
    const { updater } = makeUpdater(env, async () => jsonResponse({}));
    const st = updater.getState();
    expect(st.lastResult).toMatchObject({ status: "failed", backupKept: true });
    expect(st.lastResult.message).toMatch(/резервная папка сохранена/);
    expect(fs.existsSync(backupDir)).toBe(true);
    expect(fs.existsSync(dbBackupDir)).toBe(true);
    expect(fs.existsSync(path.join(env.userData, "updates", "transaction.json"))).toBe(false);
  });
});

function waitUntil(predicate: () => boolean, timeoutMs = 20_000, stepMs = 100): Promise<boolean> {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    const tick = () => {
      if (predicate()) return resolve(true);
      if (Date.now() >= deadline) return resolve(false);
      setTimeout(tick, stepMs);
    };
    tick();
  });
}

describe.runIf(process.platform === "win32")("createUpdater: полный цикл с настоящим PowerShell-помощником", () => {
  it(
    "check → download → Prepare → apply → Switch → подтверждение новой версии → очистка",
    { timeout: 90_000 },
    async () => {
      const root = tempDir();
      const userData = path.join(root, "userdata");
      fs.mkdirSync(userData, { recursive: true });

      // Старая «чистая» portable-установка: только известные сборке файлы, чтобы резервную папку можно было удалить
      const installDir = path.join(root, "SWEEP-24");
      fs.mkdirSync(path.join(installDir, "resources", "app"), { recursive: true });
      fs.writeFileSync(path.join(installDir, "SWEEP-24.exe"), "OLD-EXE", "utf8");
      fs.writeFileSync(path.join(installDir, "resources", "app", "main.cjs"), "// old", "utf8");
      fs.writeFileSync(
        path.join(installDir, "resources", "app", "package.json"),
        JSON.stringify({ name: "sweep-24-desktop", version: "0.5.0" }),
        "utf8"
      );

      // Новая версия 0.6.0: дерево для ZIP + фейковый SWEEP-24.exe (копия node с preload, пишущим подтверждение)
      const newAppDir = path.join(root, "new-build");
      const appDir = makeAppTree(newAppDir, "0.6.0");
      fs.writeFileSync(path.join(newAppDir, "marker.txt"), "new-version", "utf8");
      try {
        fs.linkSync(process.execPath, path.join(newAppDir, "SWEEP-24.exe"));
      } catch {
        fs.copyFileSync(process.execPath, path.join(newAppDir, "SWEEP-24.exe"));
      }
      fs.writeFileSync(path.join(appDir, "main.cjs"), "// new main", "utf8");

      const preloadPath = path.join(root, "fake-preload.cjs");
      const confirmPath = path.join(userData, "updates", "update-confirm.json");
      fs.writeFileSync(
        preloadPath,
        [
          '"use strict";',
          'const fs = require("node:fs");',
          'const path = require("node:path");',
          "try {",
          '  const target = process.env.FAKE_SWEEP_CONFIRM_FILE || "";',
          '  const id = process.env.SWEEP_UPDATE_ID || "";',
          '  if (target && id) {',
          "    fs.mkdirSync(path.dirname(target), { recursive: true });",
          '    fs.writeFileSync(target, JSON.stringify({ id, version: "0.6.0", at: Date.now() }), "utf8");',
          "  }",
          "} catch (err) {",
          "  // ignore",
          "} finally {",
          "  process.exit(0);",
          "}",
          ""
        ].join("\n"),
        "utf8"
      );

      const zipPath = path.join(root, "release.zip");
      const zipScript = path.join(root, "make-zip.ps1");
      fs.writeFileSync(
        zipScript,
        [
          "param([string]$SourceDir, [string]$ZipPath)",
          "$ErrorActionPreference = 'Stop'",
          "Add-Type -AssemblyName System.IO.Compression.FileSystem",
          "[System.IO.Compression.ZipFile]::CreateFromDirectory($SourceDir, $ZipPath)",
          ""
        ].join("\r\n"),
        "ascii"
      );
      const zipRes = spawnSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", zipScript, "-SourceDir", newAppDir, "-ZipPath", zipPath],
        { encoding: "utf8", timeout: 60_000 }
      );
      expect(zipRes.status, zipRes.stderr).toBe(0);
      const zipBytes = fs.readFileSync(zipPath);
      const zipHash = sha256(zipBytes);
      const rel = releaseJson("0.6.0", zipBytes, { digest: zipHash });

      const fetchImpl = async (url: string) => {
        if (url.includes("api.github.com")) return jsonResponse(rel);
        if (url.endsWith(".sha256")) {
          return new Response(`${zipHash}  ${expectedZipName("0.6.0")}\n`, { status: 200 });
        }
        return new Response(zipBytes, { status: 200, headers: { "content-length": String(zipBytes.length) } });
      };

      const savedEnv = {
        NODE_OPTIONS: process.env.NODE_OPTIONS,
        FAKE_SWEEP_CONFIRM_FILE: process.env.FAKE_SWEEP_CONFIRM_FILE,
        SWEEP_UPDATE_ID: process.env.SWEEP_UPDATE_ID
      };
      process.env.NODE_OPTIONS = `--require="${preloadPath.replace(/\\/g, "/")}"`;
      process.env.FAKE_SWEEP_CONFIRM_FILE = confirmPath;
      delete process.env.SWEEP_UPDATE_ID;

      try {
        const logs: string[] = [];
        const spawnCalls: Array<{ command: string; args: string[]; options: any }> = [];
        const old = makeUpdater(envOf(root, userData, installDir, REAL_HELPER), fetchImpl, {
          currentVersion: "0.5.0",
          log: (line: string) => logs.push(line),
          requestQuit: () => {},
          oldProcessTimeoutSec: 1,
          confirmTimeoutSec: 25,
          confirmCleanupDelayMs: 100,
          spawnImpl: (command: string, args: string[], spawnOptions: any) => {
            spawnCalls.push({ command, args, options: spawnOptions });
            return spawn(command, args, spawnOptions);
          },
          prepareDbBackup: async (tx: any) => {
            fs.mkdirSync(tx.dbBackupDir, { recursive: true });
            fs.writeFileSync(path.join(tx.dbBackupDir, "sweep.db"), "DB-SNAPSHOT", "utf8");
          }
        });
        const checked = await old.updater.check({ refresh: true });
        expect(checked.phase).toBe("available");

        const downloaded = await old.updater.download();
        expect(downloaded.phase, `download error: ${downloaded.error ?? "none"} logs: ${logs.join(" | ")}`).toBe("ready");
        expect(downloaded.canApply).toBe(true);
        const tx = JSON.parse(fs.readFileSync(path.join(userData, "updates", "transaction.json"), "utf8"));
        expect(tx).toMatchObject({ phase: "prepared", oldVersion: "0.5.0", newVersion: "0.6.0", keepBackup: false });
        expect(fs.existsSync(tx.stagingDir)).toBe(true);
        expect(fs.existsSync(path.join(userData, "updates", expectedZipName("0.6.0")))).toBe(false);
        const updatesDir = path.join(userData, "updates");
        const prepareCall = spawnCalls.find((call) => call.args.includes("Prepare"));
        expect(prepareCall?.options.cwd).toBe(updatesDir);

        const applying = await old.updater.apply();
        expect(applying.phase).toBe("applying");
        expect(applying.canCheck).toBe(false);
        const switchCall = spawnCalls.find((call) => call.args.includes("-EncodedCommand"));
        expect(switchCall?.options.cwd).toBe(updatesDir);
        const launcherScript = Buffer.from(switchCall!.args[switchCall!.args.length - 1], "base64").toString("utf16le");
        expect(launcherScript).toContain(`$workDir = '${updatesDir.replace(/'/g, "''")}'`);
        expect(launcherScript).toContain("-WorkingDirectory $workDir");

        // Помощник ждёт выхода «старого процесса» (фиктивный PID), меняет папки и запускает новую версию
        const switched = await waitUntil(
          () =>
            fs.existsSync(path.join(installDir, "marker.txt")) &&
            fs.readFileSync(path.join(installDir, "marker.txt"), "utf8") === "new-version",
          25_000
        );
        const helperLogPath = path.join(userData, "updates", "updater.log");
        const switchResultPath = path.join(userData, "updates", "switch-result.json");
        const diag =
          `логи обновлятора: ${logs.join(" | ")}\n` +
          `helper.log: ${fs.existsSync(helperLogPath) ? fs.readFileSync(helperLogPath, "utf8") : "(нет)"}\n` +
          `switch-result: ${fs.existsSync(switchResultPath) ? fs.readFileSync(switchResultPath, "utf8") : "(нет)"}`;
        expect(switched, diag).toBe(true);

        // «Новая версия» стартует: updater видит транзакцию applying и ждёт подтверждения
        const fresh = makeUpdater(envOf(root, userData, installDir, REAL_HELPER), fetchImpl, {
          currentVersion: "0.6.0",
          confirmCleanupDelayMs: 50
        });
        expect(fresh.updater.pendingConfirmId).toBe(tx.id);
        expect(fresh.updater.getState().phase).toBe("applying");

        const confirmed = await fresh.updater.confirmStarted(tx.id);
        expect(confirmed, `логи: ${logs.join(" | ")}`).toBe(true);
        const finalState = fresh.updater.getState();
        expect(finalState.phase).toBe("up-to-date");
        expect(finalState.latestVersion).toBe("0.6.0");
        expect(finalState.lastResult).toMatchObject({ status: "success", fromVersion: "0.5.0", toVersion: "0.6.0", backupKept: false });

        // После подтверждения: новая версия на месте, резервная папка, копия базы и транзакция удалены
        expect(fs.existsSync(path.join(installDir, "SWEEP-24.exe"))).toBe(true);
        expect(fs.readFileSync(path.join(installDir, "resources", "app", "main.cjs"), "utf8")).toBe("// new main");
        expect(fs.existsSync(tx.backupDir)).toBe(false);
        expect(fs.existsSync(tx.stagingDir)).toBe(false);
        expect(fs.existsSync(tx.dbBackupDir)).toBe(false);
        expect(fs.existsSync(path.join(userData, "updates", "transaction.json"))).toBe(false);
        const savedResult = JSON.parse(fs.readFileSync(path.join(userData, "updates", "last-result.json"), "utf8"));
        expect(savedResult).toMatchObject({ status: "success", fromVersion: "0.5.0", toVersion: "0.6.0", backupKept: false });
      } finally {
        for (const [key, value] of Object.entries(savedEnv)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    }
  );
});

function envOf(root: string, userData: string, installDir: string, helperSourcePath: string): Env {
  return { root, userData, installDir, helperPath: helperSourcePath };
}
