import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HELPER = path.join(HERE, "apply-update.ps1");
const POWERSHELL = "powershell.exe";

const tempDirs: string[] = [];

function tempDir(prefix = "sweep-helper-"): string {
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
      // файлы могут освобождаться с небольшой задержкой после завершения процессов
    }
  }
});

function runPowerShellFile(scriptPath: string, args: string[], env?: NodeJS.ProcessEnv, cwd?: string) {
  return spawnSync(POWERSHELL, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath, ...args], {
    encoding: "utf8",
    timeout: 90_000,
    env: env ?? process.env,
    ...(cwd ? { cwd } : {})
  });
}

function runHelper(action: "Prepare" | "Switch", manifestPath: string, env?: NodeJS.ProcessEnv, cwd?: string) {
  return runPowerShellFile(HELPER, ["-Action", action, "-Manifest", manifestPath], env, cwd);
}

function readJson(file: string): any {
  return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
}

function makeZip(srcDir: string, zipPath: string): void {
  const script = path.join(tempDir("sweep-zipscript-"), "make-zip.ps1");
  fs.writeFileSync(
    script,
    [
      "param([string]$SourceDir, [string]$ZipPath)",
      "$ErrorActionPreference = 'Stop'",
      "Add-Type -AssemblyName System.IO.Compression.FileSystem",
      "if (Test-Path -LiteralPath $ZipPath) { Remove-Item -LiteralPath $ZipPath -Force }",
      "[System.IO.Compression.ZipFile]::CreateFromDirectory($SourceDir, $ZipPath)",
      ""
    ].join("\r\n"),
    "ascii"
  );
  const res = runPowerShellFile(script, ["-SourceDir", srcDir, "-ZipPath", zipPath]);
  expect(res.status, `make-zip failed: ${res.stderr}`).toBe(0);
}

function makeEvilZip(zipPath: string, kind: "traversal" | "duplicate" | "ads"): void {
  const script = path.join(tempDir("sweep-zipscript-"), "make-evil.ps1");
  fs.writeFileSync(
    script,
    [
      "param([string]$ZipPath, [string]$Kind)",
      "$ErrorActionPreference = 'Stop'",
      "Add-Type -AssemblyName System.IO.Compression",
      "Add-Type -AssemblyName System.IO.Compression.FileSystem",
      "if (Test-Path -LiteralPath $ZipPath) { Remove-Item -LiteralPath $ZipPath -Force }",
      "$zip = [System.IO.Compression.ZipFile]::Open($ZipPath, 'Create')",
      "try {",
      "  if ($Kind -eq 'traversal') {",
      "    $names = @('../escape.txt')",
      "  } elseif ($Kind -eq 'duplicate') {",
      "    $names = @('a.txt', 'a.txt')",
      "  } else {",
      "    $names = @('resources/app/file.txt:stream')",
      "  }",
      "  foreach ($n in $names) {",
      "    $e = $zip.CreateEntry($n)",
      "    $s = $e.Open()",
      "    $b = [System.Text.Encoding]::ASCII.GetBytes('evil')",
      "    $s.Write($b, 0, $b.Length)",
      "    $s.Dispose()",
      "  }",
      "} finally { $zip.Dispose() }",
      ""
    ].join("\r\n"),
    "ascii"
  );
  const res = runPowerShellFile(script, ["-ZipPath", zipPath, "-Kind", kind]);
  expect(res.status, `make-evil-zip failed: ${res.stderr}`).toBe(0);
}

function makeFakeExe(destPath: string): void {
  try {
    fs.linkSync(process.execPath, destPath);
  } catch {
    fs.copyFileSync(process.execPath, destPath);
  }
}

function writeFakePreload(dir: string): string {
  const preloadPath = path.join(dir, "fake-sweep-preload.cjs");
  fs.writeFileSync(
    preloadPath,
    [
      '"use strict";',
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      "try {",
      '  const mode = process.env.FAKE_SWEEP_MODE || "";',
      '  const target = process.env.FAKE_SWEEP_CONFIRM_FILE || "";',
      '  const id = process.env.SWEEP_UPDATE_ID || "";',
      '  if (mode === "confirm" && target && id) {',
      "    fs.mkdirSync(path.dirname(target), { recursive: true });",
      '    fs.writeFileSync(target, JSON.stringify({ id, version: "0.6.0", at: Date.now() }), "utf8");',
      "  }",
      "} catch (err) {",
      "  // тестовый процесс не должен падать из-за гонок файловой системы",
      "} finally {",
      "  process.exit(0);",
      "}",
      ""
    ].join("\n"),
    "utf8"
  );
  return preloadPath;
}

function nvmFreeNodeOptions(preloadPath: string): string {
  // В NODE_OPTIONS обратные слэши внутри кавычек трактуются как экранирование — используем прямые.
  const portable = preloadPath.replace(/\\/g, "/");
  return `--require="${portable}"`;
}

function makeAppFolder(dir: string, marker: string, exe: string): void {
  fs.mkdirSync(path.join(dir, "resources", "app"), { recursive: true });
  fs.writeFileSync(path.join(dir, "marker.txt"), marker, "utf8");
  fs.writeFileSync(path.join(dir, "resources", "app", "main.cjs"), `// ${marker}`, "utf8");
  makeFakeExe(path.join(dir, "SWEEP-24.exe"));
}

describe.runIf(process.platform === "win32")("apply-update.ps1: Prepare", () => {
  it(
    "безопасно распаковывает корректный ZIP в staging и пишет результат",
    { timeout: 40_000 },
    () => {
      const root = tempDir();
      const src = path.join(root, "src");
      fs.mkdirSync(path.join(src, "resources", "app", "dist"), { recursive: true });
      fs.writeFileSync(path.join(src, "SWEEP-24.exe"), "MZ", "utf8");
      fs.writeFileSync(path.join(src, "resources", "app", "main.cjs"), "// main", "utf8");
      fs.writeFileSync(path.join(src, "resources", "app", "dist", "index.html"), "<html></html>", "utf8");
      const zipPath = path.join(root, "app.zip");
      makeZip(src, zipPath);

      const stagingDir = path.join(root, ".sweep-update-test1");
      const resultFile = path.join(root, "prepare-result.json");
      const manifest = path.join(root, "manifest.json");
      fs.writeFileSync(
        manifest,
        JSON.stringify({
          id: "test1",
          zipPath,
          stagingDir,
          logPath: path.join(root, "helper.log"),
          resultFile,
          maxEntries: 100,
          maxTotalBytes: 10_000_000
        })
      );
      const res = runHelper("Prepare", manifest);
      expect(res.status, res.stderr).toBe(0);
      const result = readJson(resultFile);
      expect(result).toMatchObject({ id: "test1", stage: "prepared", ok: true });
      expect(result.entries).toBeGreaterThanOrEqual(3);
      expect(fs.readFileSync(path.join(stagingDir, "SWEEP-24.exe"), "utf8")).toBe("MZ");
      expect(fs.readFileSync(path.join(stagingDir, "resources", "app", "dist", "index.html"), "utf8")).toBe("<html></html>");
      const log = fs.readFileSync(path.join(root, "helper.log"), "utf8");
      expect(log).toContain("STAGE prepared");
    }
  );

  it(
    "отклоняет path traversal, дубликаты и двоеточия (ADS) в именах записей",
    { timeout: 60_000 },
    () => {
      for (const kind of ["traversal", "duplicate", "ads"] as const) {
        const root = tempDir();
        const zipPath = path.join(root, "evil.zip");
        makeEvilZip(zipPath, kind);
        const stagingDir = path.join(root, ".sweep-update-evil");
        const resultFile = path.join(root, "prepare-result.json");
        const manifest = path.join(root, "manifest.json");
        fs.writeFileSync(
          manifest,
          JSON.stringify({
            id: `evil-${kind}`,
            zipPath,
            stagingDir,
            logPath: path.join(root, "helper.log"),
            resultFile,
            maxEntries: 100,
            maxTotalBytes: 10_000_000
          })
        );
        const res = runHelper("Prepare", manifest);
        expect(res.status, kind).not.toBe(0);
        const result = readJson(resultFile);
        expect(result.ok, kind).toBe(false);
        expect(result.stage, kind).toBe("failed");
        expect(String(result.error).length, kind).toBeGreaterThan(0);
        expect(fs.existsSync(path.join(root, "escape.txt")), kind).toBe(false);
        if (kind === "traversal") expect(result.error).toMatch(/Unsafe path segment/);
        if (kind === "duplicate") expect(result.error).toMatch(/Duplicate path/);
        if (kind === "ads") expect(result.error).toMatch(/Colon is not allowed/);
      }
    }
  );

  it(
    "отклоняет превышение лимита записей и отсутствующий ZIP",
    { timeout: 40_000 },
    () => {
      const root = tempDir();
      const src = path.join(root, "src");
      fs.mkdirSync(src, { recursive: true });
      fs.writeFileSync(path.join(src, "a.txt"), "a");
      fs.writeFileSync(path.join(src, "b.txt"), "b");
      const zipPath = path.join(root, "app.zip");
      makeZip(src, zipPath);

      const resultFile = path.join(root, "prepare-result.json");
      const manifest = path.join(root, "manifest.json");
      fs.writeFileSync(
        manifest,
        JSON.stringify({
          id: "limits",
          zipPath,
          stagingDir: path.join(root, ".sweep-update-limits"),
          logPath: path.join(root, "helper.log"),
          resultFile,
          maxEntries: 1,
          maxTotalBytes: 10_000_000
        })
      );
      const res = runHelper("Prepare", manifest);
      expect(res.status).not.toBe(0);
      expect(readJson(resultFile)).toMatchObject({ ok: false, stage: "failed" });
      expect(readJson(resultFile).error).toMatch(/too many entries/);

      const missingManifest = path.join(root, "manifest-missing.json");
      fs.writeFileSync(
        missingManifest,
        JSON.stringify({
          id: "missing",
          zipPath: path.join(root, "nope.zip"),
          stagingDir: path.join(root, ".sweep-update-missing"),
          logPath: path.join(root, "helper.log"),
          resultFile,
          maxEntries: 10,
          maxTotalBytes: 10_000_000
        })
      );
      const missing = runHelper("Prepare", missingManifest);
      expect(missing.status).not.toBe(0);
      expect(readJson(resultFile).error).toMatch(/Update ZIP not found/);
    }
  );
});

describe.runIf(process.platform === "win32")("apply-update.ps1: Switch", () => {
  function setupSwitch(mode: "confirm" | "none") {
    const root = tempDir();
    const preloadPath = writeFakePreload(root);
    const installDir = path.join(root, "install", "SWEEP-24");
    const stagingDir = path.join(root, "install", ".sweep-update-switch1");
    const backupDir = path.join(root, "install", ".sweep-backup-switch1");
    const userData = path.join(root, "userdata");
    const updatesDir = path.join(userData, "updates");
    const dbBackupDir = path.join(updatesDir, "db-backup-switch1");
    fs.mkdirSync(updatesDir, { recursive: true });
    fs.mkdirSync(dbBackupDir, { recursive: true });
    makeAppFolder(installDir, "old-version", process.execPath);
    makeAppFolder(stagingDir, "new-version", process.execPath);

    const confirmFile = path.join(updatesDir, "update-confirm.json");
    const resultFile = path.join(updatesDir, "switch-result.json");
    const manifest = path.join(updatesDir, "switch-manifest.json");
    fs.writeFileSync(
      manifest,
      JSON.stringify({
        id: "switch1",
        pid: 2_147_483_647,
        installDir,
        stagingDir,
        backupDir,
        exeName: "SWEEP-24.exe",
        oldVersion: "0.5.0",
        newVersion: "0.6.0",
        userData,
        updatesDir,
        confirmFile,
        resultFile,
        logPath: path.join(updatesDir, "updater.log"),
        dbBackupDir,
        dbFiles: ["sweep.db", "sweep-demo.db"],
        keepBackup: false,
        confirmTimeoutSec: 2,
        oldProcessTimeoutSec: 1
      })
    );
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_OPTIONS: nvmFreeNodeOptions(preloadPath),
      FAKE_SWEEP_MODE: mode,
      FAKE_SWEEP_CONFIRM_FILE: confirmFile
    };
    return { root, installDir, stagingDir, backupDir, userData, updatesDir, dbBackupDir, confirmFile, resultFile, manifest, env };
  }

  it(
    "меняет папки, запускает новую версию, ждёт подтверждения и фиксирует confirmed",
    { timeout: 45_000 },
    () => {
      const s = setupSwitch("confirm");
      fs.writeFileSync(path.join(s.dbBackupDir, "sweep.db"), "BACKUP-DB", "utf8");
      fs.writeFileSync(path.join(s.userData, "sweep.db"), "LIVE-DB", "utf8");

      const res = runHelper("Switch", s.manifest, s.env);
      expect(res.status, `stdout: ${res.stdout}\nstderr: ${res.stderr}`).toBe(0);
      const result = readJson(s.resultFile);
      expect(result).toMatchObject({ id: "switch1", stage: "confirmed", ok: true });
      // Новая версия теперь в папке установки, старая — в резервной
      expect(fs.readFileSync(path.join(s.installDir, "marker.txt"), "utf8")).toBe("new-version");
      expect(fs.readFileSync(path.join(s.backupDir, "marker.txt"), "utf8")).toBe("old-version");
      expect(fs.existsSync(s.stagingDir)).toBe(false);
      // База и её резервная копия при успешном переключении не трогаются (очистка — после подтверждения в приложении)
      expect(fs.readFileSync(path.join(s.userData, "sweep.db"), "utf8")).toBe("LIVE-DB");
      expect(fs.existsSync(path.join(s.dbBackupDir, "sweep.db"))).toBe(true);
      const log = fs.readFileSync(path.join(s.updatesDir, "updater.log"), "utf8");
      expect(log).toContain("STAGE backed-up");
      expect(log).toContain("STAGE switched");
      expect(log).toContain("STAGE launched");
      expect(log).toContain("STAGE confirmed");
    }
  );

  it(
    "переключается, даже если помощник запущен с рабочим каталогом внутри папки установки",
    { timeout: 45_000 },
    () => {
      const s = setupSwitch("confirm");
      const res = runHelper("Switch", s.manifest, s.env, s.installDir);
      expect(res.status, `stdout: ${res.stdout}\nstderr: ${res.stderr}`).toBe(0);
      expect(readJson(s.resultFile)).toMatchObject({ id: "switch1", stage: "confirmed", ok: true });
      expect(fs.readFileSync(path.join(s.installDir, "marker.txt"), "utf8")).toBe("new-version");
      expect(fs.readFileSync(path.join(s.backupDir, "marker.txt"), "utf8")).toBe("old-version");
    }
  );

  it(
    "без подтверждения откатывает папки, восстанавливает базу без WAL/SHM и перезапускает старую версию",
    { timeout: 45_000 },
    () => {
      const s = setupSwitch("none");
      // Резервная копия «старой» базы и «испорченная» база с WAL/SHM, оставшимися от новой версии
      fs.writeFileSync(path.join(s.dbBackupDir, "sweep.db"), "OLD-GOOD-DB", "utf8");
      fs.writeFileSync(path.join(s.userData, "sweep.db"), "NEW-BAD-DB", "utf8");
      fs.writeFileSync(path.join(s.userData, "sweep.db-wal"), "STALE-WAL", "utf8");
      fs.writeFileSync(path.join(s.userData, "sweep.db-shm"), "STALE-SHM", "utf8");

      const res = runHelper("Switch", s.manifest, s.env);
      expect(res.status, `stdout: ${res.stdout}\nstderr: ${res.stderr}`).toBe(2);
      const result = readJson(s.resultFile);
      expect(result).toMatchObject({ id: "switch1", stage: "rolled-back", ok: false });
      expect(String(result.error)).toMatch(/did not confirm startup/);

      // Старая версия возвращена на место, новая убрана в staging, резервная папка израсходована
      expect(fs.readFileSync(path.join(s.installDir, "marker.txt"), "utf8")).toBe("old-version");
      expect(fs.existsSync(s.backupDir)).toBe(false);
      expect(fs.readFileSync(path.join(s.stagingDir, "marker.txt"), "utf8")).toBe("new-version");

      // База восстановлена из согласованной копии, а WAL/SHM новой версии удалены
      expect(fs.readFileSync(path.join(s.userData, "sweep.db"), "utf8")).toBe("OLD-GOOD-DB");
      expect(fs.existsSync(path.join(s.userData, "sweep.db-wal"))).toBe(false);
      expect(fs.existsSync(path.join(s.userData, "sweep.db-shm"))).toBe(false);
      expect(fs.readFileSync(path.join(s.dbBackupDir, "sweep.db"), "utf8")).toBe("OLD-GOOD-DB");

      const log = fs.readFileSync(path.join(s.updatesDir, "updater.log"), "utf8");
      expect(log).toContain("STAGE rolled-back ERROR");
      expect(log).toContain("Restored database backup file: sweep.db");
    }
  );

  it(
    "не запускается при существующей резервной папке и не трогает установку",
    { timeout: 30_000 },
    () => {
      const s = setupSwitch("confirm");
      fs.mkdirSync(s.backupDir, { recursive: true });
      const res = runHelper("Switch", s.manifest, s.env);
      expect(res.status).not.toBe(0);
      const result = readJson(s.resultFile);
      expect(result).toMatchObject({ ok: false, stage: "failed" });
      expect(String(result.error)).toMatch(/Backup directory already exists/);
      expect(fs.readFileSync(path.join(s.installDir, "marker.txt"), "utf8")).toBe("old-version");
    }
  );
});
