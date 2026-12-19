# Changelog

All notable changes to SWEEP (24) are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.6.0] — 2026-12-19

### Added

- **Public beta badge:** the visible «БЕТА» mark is shown in the console sidebar, page top bar and footer, on the landing page (navigation, hero and footer), in the first onboarding step and in the «Статус работы» header, diagnostics banner and footer. The badge title explains that all implemented capabilities are open during the public beta.
- **Neutral capability model** (`shared/capabilities.ts`, `server/services/capabilities.ts`):
  - `AccessLevel` is `beta | free | pro`; `buildAccessState()` produces a neutral `AccessStateDTO` (level, label, title, description, `beta` flag, channel, channel label, version and a list of capability DTOs).
  - 16 capability IDs: 11 implemented core/desktop capabilities and 5 planned ones (`desktop.background`, `cloud.monitoring`, `cloud.sync`, `bot.official`, `mini-app`). Implemented capabilities are enabled in `beta`/`free`/`pro`; planned capabilities stay `enabled: false` in every level because only `stage: "implemented"` can be enabled.
  - `GET /api/access` returns the resolved access state without parameters, network calls or side effects. `buildApp()` and `startRadar()` accept optional `channel` and `accessLevel`; the defaults are `public` (from `package.json`) and `beta`. There is no authentication, gating or billing logic in v0.6.
- **Diagnostics access/build details:** `DiagnosticsDTO` now carries `channel` and `access`, and the diagnostic report includes «Канал сборки: …», «Доступ: …» plus a seventh informational check «Режим доступа и сборка» (`access`) showing the level, channel, version and enabled/planned capability counts. The «Статус работы» banner and footer display access mode, build channel and version; `api.access()` was added to the frontend API client.
- **Core/ingest lifecycle separation** (`server/runtime.ts`): `RadarInstance` now exposes `channel`, `access`, `isIngestRunning()`, `startIngest()` and `stopIngest()`. The HTTP core and database remain available while ingest is stopped, ingest starts only after the port is listening and can be restarted safely; `close()` remains idempotent and stops ingest, the HTTP server and the database. If ingest fails to start, the core is closed cleanly.
- **Desktop lifecycle preparation** (`desktop/main.cjs`): explicit `stopCore()` separates stopping the core from window/process lifecycle. Current Windows behaviour is preserved — closing the last window still quits the application and stops the core; there is no tray or background mode in v0.6. The desktop app passes `version: app.getVersion()` and the build channel (`SWEEP_CHANNEL` from the environment or `%APPDATA%\SWEEP 24\.env`, otherwise `desktop/package.json`) to `startRadar()` and logs access/build info at startup.
- Manual section «07 / Доступ и сборка» explaining the public beta, the neutral capability model and the core/window lifecycle boundary; updated status section, hero facts, «В КОРОБКЕ» list and onboarding first step.
- Tests: `server/services/capabilities.test.ts` (7) for the capability contract, levels, channel labels, defaults and `isCapabilityEnabled`; extended diagnostics tests (now 9), status API tests (now 8, including `/api/access` and custom access/channel/version) and runtime tests (now 20, including demo/OLX ingest stop/start, access/channel propagation and cleanup after a failed ingest start). The suite is now **222 tests in 16 files**.

### Changed

- Version bumped to 0.6.0 in `package.json`, `desktop/package.json`, `package-lock.json` and the frontend fallback; Windows release archives are named `SWEEP-24-0.6.0-win32-x64.zip`.
- README (English and Russian), manual, onboarding and contributing guide now describe the public beta, the `shared/capabilities.ts` contract, `GET /api/access`, diagnostics access/channel/version fields and the lifecycle boundary. The contributing ground rule was clarified: no access restrictions or gating of implemented features in the public repository, which stays fully functional under the MIT license, and the neutral capability contract keeps all implemented capabilities enabled.
- `SWEEP_CHANNEL` is documented in `.env.example` as an optional desktop build-channel label (`public` by default, `personal` for developer builds); it does not change capabilities in beta.

### Fixed

- The desktop build channel is resolved after loading `%APPDATA%\SWEEP 24\.env`, so `SWEEP_CHANNEL` set in `.env` takes effect consistently with other desktop variables.
- Startup failures while starting the ingest pipeline after the HTTP port is bound now close the server and database instead of leaving a partially started core.
- The landing navigation beta badge is hidden at medium and narrow widths (≤1020 px, with slimmer navigation gaps) to avoid horizontal overflow; the hero and footer badges remain visible at all supported widths.

## [0.5.0] — 2026-12-19

### Added

- **«Статус работы» window** opened from the console top bar (it replaces the passive live chip and shows the feed state plus a red dot when a prepared update is ready or being applied):
  - **Diagnostics** (`GET /api/diagnostics`, `server/services/diagnostics.ts`): API/core and version, SQLite `PRAGMA quick_check` with listing and saved-search counts, data folder write access and free space, last sweep/block/error state from the crawl log, Telegram configuration and active mode. The overall verdict is «Всё работает» / «Есть замечания» / «Есть проблемы»; diagnostics makes no additional OLX.kz requests, «Проверить снова» re-runs only local checks. The text report can be copied to the clipboard; the desktop app can open the logs folder, and the manual links to «Покрытие» and logs.
  - **Web update check** (`GET /api/updates`, `server/services/updates.ts`): cached lookup of the latest stable `vX.Y.Z` GitHub release (30 min TTL, `?refresh=1` with a 10 s minimum gap, 10 s timeout). The web version only shows whether a newer version exists, release notes and a GitHub link; it never downloads, installs or restarts anything, and no install/download/apply HTTP endpoints exist.
  - **Desktop soft auto-update** (`desktop/updater.cjs`, `desktop/main.cjs`, `desktop/preload.cjs`, `desktop/apply-update.ps1`): background check after startup → download `SWEEP-24-<version>-win32-x64.zip` with progress and cancel → verify size and SHA-256 against the GitHub API `digest` and the attached `.sha256` file (refuses when checksums are missing or conflict) → safe extraction into a staging folder next to the app (zip-slip, ADS/colon, absolute paths, duplicates, symlinks, reserved names, entry count and size limits) → «Перезапустить и обновить» / «Позже» → a detached PowerShell helper waits for the old process to exit, renames the current install folder to a backup, moves the staging folder into place, launches the new `SWEEP-24.exe` with `SWEEP_UPDATE_ID` and waits for startup confirmation (server health, DB check, console window loaded). On success the backup folder and DB snapshot are deleted; on failure the previous folder and a consistent database snapshot are restored (stale `-wal`/`-shm` removed) and the old version is relaunched. `%APPDATA%\SWEEP 24` is never moved; before switching, a consistent snapshot of the active database is created via `VACUUM INTO` and kept until confirmation. If user files are mixed into the install folder, the backup directory is kept instead of being deleted. Unsupported platforms/architectures, read-only install folders and releases without a verified archive show a manual GitHub download link instead.
  - Narrow `window.sweepDesktop` preload bridge (`contextBridge` + validated IPC channels `updates:status/check/download/cancel/apply/changed` and `app:openLogs`), available only in the desktop main window; the strict CSP is unchanged.
- Manual section «06 / Статус и обновления» (with a TOC entry and a button in the manual aside) describing diagnostics, the update flow and manual web updates; onboarding step 4 now explains the «Статус работы» button and its indicator.
- Tests: `server/services/updates.test.ts` (18), `server/services/diagnostics.test.ts` (8), `server/app.status.test.ts` (6), `desktop/updater.test.ts` (20, including a full check → download → prepare → apply → confirm cycle with the real PowerShell helper) and Windows-only `desktop/apply-update.test.ts` (6: safe extraction, zip-slip/ADS/duplicate rejection, folder switch, confirmation, rollback with database restore and stale WAL/SHM cleanup). The suite is now **209 tests in 15 files**.

### Changed

- Version bumped to 0.5.0; Windows release archives are named `SWEEP-24-0.5.0-win32-x64.zip`.
- Desktop packaging and the Release workflow now include and verify `preload.cjs`, `updater.cjs` and `apply-update.ps1` (ASCII-only for Windows PowerShell 5.1 compatibility) inside `resources/app`; packaging fails if unexpected files appear in the ZIP.
- `buildApp()` and `startRadar()` accept `version`, `startedAt`, `dbPath` and `updateFetchImpl` options, and `RadarInstance` exposes `dbPath` (used for diagnostics and the pre-update database snapshot).
- The desktop app now checks GitHub Releases once in the background after startup and contacts GitHub only for update checks and user-approved downloads; OLX.kz requests are unchanged.

## [0.4.1] — 2026-12-19

### Added

- First-run mini tutorial in the console: a five-step tour (welcome and current mode, signal feed and verdicts, natural-language searches, coverage and status, manual) shown automatically on the first launch, remembered in `localStorage` (`sweep-24-onboarding`) and reopenable from the "Обучение" button in the top bar or from the Manual. The first step explains whether demo or live mode is active.

### Changed

- Version bumped to 0.4.1; Windows release archives are now named `SWEEP-24-0.4.1-win32-x64.zip`.

## [0.4.0] — 2026-12-18

First public release under the **SWEEP (24)** name ("One sweep — every lot" / «Один обход — все лоты»), MIT license.

### Added

- Open-source release: English and Russian README, MIT license, contributing guide, security policy, code of conduct and issue/PR templates.
- GitHub Actions CI (typecheck, tests, build on Ubuntu and Windows with Node 24), CodeQL analysis, Dependabot and a Release workflow that builds the Windows x64 portable ZIP with a SHA-256 checksum for `v*` tags.
- Integration tests for the Fastify API (`server/app.test.ts`) in demo mode on an in-memory database, covering health/meta/stats, feed filters and sorting, the `alerted` filter, listing detail and CRM PATCH validation, query parsing, watchlist CRUD/validation, alerts, coverage, demo tick clamping and `olx`-mode behavior (`409` on demo tick).
- Runtime tests (`server/runtime.test.ts`) for loopback detection, `.env` loading, static `index.html` delivery with a strict CSP, SPA fallbacks and clean shutdown.
- Landing page donation plaque «Поддержать проект» with a configurable `VITE_DONATE_URL` link (falls back to the repository URL); all commercial-plan content removed.
- Strict Content-Security-Policy: response header from Fastify and a meta tag injected into the production HTML build, with the pre-paint theme script moved to an external `public/theme-init.js`.
- Electron external-link allowlist (HTTPS only; `olx.kz` subdomains, GitHub, Telegram and common donation hosts; extendable with `SWEEP_ALLOWED_EXTERNAL_HOSTS`).
- In-session log rotation for the desktop app (`main.log` rotated at 512 KB into two backups).
- Prominent warning when `HOST` is set to a non-loopback address, since the console has no authentication.
- `VITE_DONATE_URL`, `SWEEP_DEMO_DB`, `TELEGRAM_ALLOW_DEMO` and desktop-only `SWEEP_ALLOWED_EXTERNAL_HOSTS` configuration variables documented in `.env.example` (including the environment-only `SWEEP_USER_DATA` and the shared-database caveat when `SWEEP_DB` is set without a separate demo path).

- `TELEGRAM_ALLOW_DEMO` configuration variable; Telegram delivery in demo mode is off by default and, when explicitly enabled, prefixes messages with `DEMO` and omits listing links.
- `SWEEP_DEMO_DB` (default `./data/sweep-demo.db`) so web demo mode no longer shares `data/sweep.db` with live mode; `npm run seed` defaults to the demo database and refuses to reset a database with live rows unless `--force` is passed.
- Database indexes for listing dedupe and crawl-history lookups, plus a 7-day crawl-log retention policy applied when sweeps are recorded.
- Offline tests for the OLX adapter (price parsing, promo/freshness filtering, malformed envelopes, RAM/storage pairs, partial-page polling, backoff) and for Telegram delivery; the suite now has **151 tests in 10 files**.
- `THIRD-PARTY-NOTICES.txt` inside the desktop distribution together with the project `LICENSE`; packaging now uses a clean staging directory and validates the resulting ZIP.
- Release workflow validation: the `v*` tag must match the manifests, manual dispatches are build-only (publishing happens only on tag pushes), and the ZIP contents are verified before upload.
- Donation fallback link and IDN/wildcard host normalization for the desktop external-link allowlist.

### Changed

- Rebranded the application to **SWEEP (24)**: UI labels, window title, AppUserModelId, installer metadata, icon letter, ZIP name `SWEEP-24-0.4.0-win32-x64.zip`, executable `SWEEP-24.exe`, data directory `%APPDATA%\SWEEP 24`, theme storage key `sweep-24-theme`.
- Desktop databases renamed to `sweep.db` and `sweep-demo.db`; the web database and environment variables are now `SWEEP_DB` (default `./data/sweep.db`), `SWEEP_DEMO_DB` (default `./data/sweep-demo.db`) and `SWEEP_USER_DATA`.
- The landing page screenshot and caption now state that the console is shown with synthetic demo data.
- Hardened `.gitignore` (`.env*` except `.env.example`, `data/`, `release/`, `desktop/build/`, `desktop/dist/`, `build/`, databases, logs).
- The desktop packaging script now writes a `.sha256` checksum next to the ZIP, throws on compression errors and removes incomplete archives.
- Desktop `.env` is loaded before the external-link allowlist is built, so `SWEEP_ALLOWED_EXTERNAL_HOSTS` can be configured in `%APPDATA%\SWEEP 24\.env`; `SWEEP_USER_DATA` must still be set before launch.
- Unknown models now produce `null` market estimate, range and discount (`method: "none"`, verdict «БЕЗ ОЦЕНКИ») instead of zero estimates; they are excluded from numeric discount statistics.
- Comparables are normalized to the target storage using model prior ratios; when the target storage is known and at least three comparables share exactly that storage, they isolate the estimate, while unspecified-storage listings join only the fallback pool when fewer than three exact comparables exist.
- The feed loads pages with real `offset`/`limit` pagination, shows alert counts from the listing itself and exposes stale/offline states in the feed and header; coverage shows an unavailable success rate when there are no sweeps and filters `lastSweepAt` by the current mode's successful runs.
- Search preview in Watchlists is disabled while it does not match the current query; the desktop header reflects API connectivity, stale data and ingest state instead of always showing «В ЭФИРЕ».
- README and console manual wording now matches the implementation (valuation rules, risk flags, two-page startup sweep without a guaranteed 24-hour backfill, free open-source distribution with no commercial tiers).

### Fixed

- Web demo and live modes no longer share one database; switching from live to demo cannot wipe live data. Even in an explicit shared database, demo mode cannot delete or rewrite live rows: a database-mode marker distinguishes demo, live and unclassified files, demo auto-seeding runs only for genuinely empty databases, guard and reset execute in one transaction, simulator and retention/pruning are scoped to `source = 'demo'`, and the simulator refuses to start on live or unclassified demo databases (`npm run seed -- --force` is required to reset live or nonempty unclassified data).
- `GET /api/listings?alerted=1` now actually filters to listings with alerts (previously the UI toggle «По моим поискам» sent the parameter but the server ignored it).
- Hardened API validation: malformed query parameters, non-string JSON bodies, invalid CRM `PATCH` payloads and non-finite demo tick counts return HTTP `400` instead of `500` or silent success.
- Creating a watchlist now retro-checks only the new search, and deleting all searches is no longer undone on restart (starter searches are seeded once via a metadata flag).
- Price-range parsing accepts mixed grouped/plain formats with an explicit currency (`200 000-250000 тг`) and no longer consumes model/storage numbers; RAM/storage pairs (`8gb/128gb`, `8/256`, `6гб/128`) are parsed as storage (shared between saved-search parsing and the OLX adapter) instead of RAM, `5G` is no longer treated as storage, joined model names no longer become contradictory keywords, and damage detection no longer triggers on words like «сколько» or «несколько».
- Risk detection handles Russian negation and Unicode word forms (`без предоплаты`, `переведите на карту`), coordinated negations and refusal verbs (`без залога и предоплаты`, `предоплату не беру`, `не в залоге`), and `коробки нет` is no longer read as a complete bundle.
- OLX adapter keeps its timeout/abort active while reading the response body, validates response envelopes, treats an explicit empty organic list as authoritative, preserves first-page results when the second startup page fails, and validates positive rounded prices.
- Telegram escaping, canonical URL checks, bounded retries on HTTP 429 and sanitized error logging.
- `GET /api/coverage` reports `lastSweepAt` from successful sweeps only, filters source-specific data by the active mode and now returns source-filtered `deals24h`, `hourly` and `avgLatencySec`; `okRatePct` is `null` when there are no sweeps. The coverage dashboard no longer mixes global `/api/stats` into mode-specific totals, and the fetched counter is labeled as organic offers before deduplication.
- Frontend requests have bounded timeouts and are aborted on unmount or refresh; polling allows one in-flight request at a time, keeps previous data on errors and guards both success and error updates. The watchlist list, alerts journal and coverage view now render initial-error states and cached-data warnings with retry using `lastSuccessAt`; keyboard navigation no longer conflicts with verdict tabs and favorite/patch responses cannot replace the selected inspector item.
- `npm run inspect` loads `.env`, defaults to the demo database (`SWEEP_DEMO_DB` or `data/sweep-demo.db`) and accepts an explicit `--db <path>` or positional path without creating missing files.
- Desktop builds clean `desktop/build` before bundling; packaging stages only `build/server.cjs` and rejects unexpected files in `build/` both in `resources/app` on disk and in the ZIP.
- Release workflow manifest validation reads `package-lock.json` with `ConvertFrom-Json -AsHashtable`, so PowerShell handles npm's empty root package key.
- Demo lot titles no longer duplicate storage (e.g. `8/256/256GB`), invalid IPv6 `HOST=::1` URLs are formatted correctly, and starter watchlist seeding is persistent.
- Demo-write protection is enforced inside write transactions, not only at runtime startup: `tickOnce`, demo `recordSweep` and `pruneListings` reject live and unclassified databases (including an unmarked database with only a saved search) with `DemoWriteBlockedError`, while `/api/demo/tick` additionally returns HTTP 409 when demo ingest is disabled for the database; the complete unclassified-database sequence (`inspectDatabase` → blocked tick → `seedDemo` without `--force` refused) is covered by API tests.
- Concurrent runtimes can no longer mix data in a shared database file: OLX initialization (`cleanupLegacyDemo`, starter watchlists and the `olx` marker) runs in one transaction, every simulator tick re-checks database ownership inside `BEGIN IMMEDIATE`, and a simulator that loses ownership stops permanently with a warning; valuation comparables are filtered by source (`demo`/`olx`), and migration to OLX recounts saved-search match counters from retained live alerts without resetting lifetime counters on a pure OLX database.
- Prepayment detection requires a real word boundary before `не` (so «Мне нужна предоплата» and «Мне нужен залог» are flagged), recognizes conditional demands («Без предоплаты не отправляю») before stripping negations, keeps independent affirmative clauses after «без …» («Без залога, предоплата обязательна»), and understands first-person refusals («Не требую предоплату», «Предоплату не требую», «Предоплата мне не нужна»).
- Price ranges no longer absorb recognized model numbers (`pixel 8 400 000-500000 тг` → 400 000–500 000 тг), while storage pairs and single capacities ignore model spans (`Samsung S24+ 256GB`, `iPhone 16/256`) and explicitly RAM-labelled capacities (`16 ГБ ОЗУ 256 ГБ` → storage 256 ГБ).
- Coverage and stats histograms use 24 rolling one-hour buckets anchored at `now − 24 ч`, so listings at the start of the window are not dropped when `now` is not hour-aligned, and bucket totals always match the 24-hour totals.
- The desktop packaging script removes version-specific ZIP/checksum artifacts before preflight validation, and frontend API requests rethrow an external abort that happens while reading an HTTP error body.

## [0.3.0] — earlier

Internal revision of the project before the public open-source release. Not published separately.
