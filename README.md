# SWEEP (24)

**Every sweep, every lot.** · **Один обход — все лоты.**

[![CI](https://github.com/REALLY-beep/sweep-24/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/REALLY-beep/sweep-24/actions/workflows/ci.yml)
![License](https://img.shields.io/badge/license-MIT-black)
![Node](https://img.shields.io/badge/node-%3E%3D24-black)
![Version](https://img.shields.io/badge/version-0.6.0-black)

**Русская версия:** [README.ru.md](README.ru.md)

SWEEP (24) is an open-source listing monitor for OLX.kz: a Windows desktop app and a self-hosted web console. It polls the public "Mobile phones" feed across Kazakhstan every 25 seconds, estimates each lot against the market, flags suspicious bait listings, matches natural-language saved searches and sends alerts to the feed and to Telegram. The current 0.6 line is a **public beta**: the console, landing, onboarding and status window carry a visible «БЕТА» badge, and all implemented capabilities are open.

> **Disclaimer.** SWEEP (24) is an independent project. It is not an official OLX product and is not affiliated with OLX Group. In live mode the sweep reads the public OLX.kz JSON feed at a moderate pace, does not solve or bypass CAPTCHAs, and never messages sellers automatically. In demo mode every listing, seller, price and crawl event is **synthetic** — the generator runs locally and does not contact olx.kz.

![SWEEP (24) console: interception feed and lot inspector (demo data)](public/console-shot.png)

*The screenshot is captured in demo mode with synthetic data.*

## Features

| Module | What it does | Where |
|---|---|---|
| **Desktop app** | Windows x64 Electron app: a standalone window, embedded Fastify core + SQLite, data in `%APPDATA%\SWEEP 24`. Live mode by default; strict CSP and an external-link allowlist. | `SWEEP-24.exe` from Releases |
| **Interception feed** | Fresh lots with verdict, discount to market, city, catch time and 0–100 score. Filters by verdict, city, sort order, favorites and "matched my searches"; CRM statuses. Demo mode adds an "Inject lot" button and manual sweep. | `/console` |
| **First-run tutorial** | Five-step mini tutorial shown on the first console launch (welcome and mode, feed verdicts, searches, coverage and status, manual); remembered in `localStorage` and reopenable via the "Обучение" button in the top bar or from the manual. Step 1 explains the public beta and that closing the desktop window ends the app; step 4 introduces the «Статус работы» button and its live indicator. | `/console` |
| **Public beta & access model** | Visible «БЕТА» badge in the console, landing, onboarding and status window. Neutral capability contract (`shared/capabilities.ts`: levels `beta` / `free` / `pro`, 11 implemented + 5 planned capabilities) exposed by `GET /api/access`. In beta every implemented capability is enabled and all planned ones stay disabled; there are no accounts, restrictions or payment flows. | Console, landing, `/api/access` |
| **Work status & diagnostics** | The «Статус работы» button in the top bar shows the live feed state and opens a window with local self-diagnostics (API/core, SQLite `quick_check`, data folder and free space, last sweep/blocks/errors, Telegram, mode, access mode, build channel, version), a verdict («Всё работает» / «Есть замечания» / «Есть проблемы»), «Проверить снова» with no extra OLX requests, a copyable report and a logs-folder shortcut. | Top bar, `/console` |
| **Soft auto-update** | Desktop only: checks the latest stable GitHub release, downloads the portable ZIP with progress and cancel, verifies SHA-256, extracts to a staging folder, switches the app folder on restart and confirms startup; rolls back the previous version and database snapshot automatically on failure. The web version only shows update availability and a GitHub link. | «Статус работы» → Updates |
| **Valuation** | Market estimate from a model/storage/condition prior blended with the median of comparable lots, adjusted for battery health and completeness. The inspector explains every step, the range and confidence. | Lot inspector |
| **Risk flags** | Six flags (`too_cheap`, `prepay`, `no_photo`, `new_seller`, `damage_text`, `no_model`) separate real deals from bait; a high-severity flag forces the "CHECK" verdict even for a huge discount. | Lot inspector |
| **Natural-language searches** | Plain phrases like "айфон 13 pro до 270к не битый" or "pixel 8a Шымкент" become structured filters: model, storage, budget, city, conditions. The parse preview is shown before saving. | `/console/watchlists` |
| **Alerts** | Matches with active searches go to the alert log and the feed; when `TELEGRAM_*` is configured they are also sent to Telegram. | `/console/watchlists`, `/console` |
| **Coverage** | 24-hour activity chart, 20-city table (lots, deals, average catch time, last successful sweep, status) and crawl log with `ok` / `blocked` / `error` marks. | `/console/coverage` |
| **CRM without spreadsheets** | Favorites and statuses (`new` / `contacted` / `bought` / `declined`) are stored in SQLite from the feed and the inspector. | `/console` |
| **Manual** | Technical passport: pipeline, valuation formula, verdict/flag tables, query syntax, limitations, diagnostics, and the public beta / access model with the lifecycle boundary. | `/console/manual` |
| **Themes** | Light and dark themes in one palette (black / warm paper + red accent), persisted in `localStorage` and applied before first paint. | Landing and console |

Catalog: **40 models × 10 brands** (Apple, Samsung, Xiaomi/Redmi/Poco, Google Pixel, OnePlus, Realme, Tecno, Infinix, Honor, Nothing) and **20 cities of Kazakhstan** in the ontology and coverage table (Almaty, Astana, Shymkent, Karaganda, Aktobe, Taraz, Pavlodar, Ust-Kamenogorsk, Semey, Atyrau, Kostanay, Kyzylorda, Aktau, Uralsk, Petropavlovsk, Turkestan, Taldykorgan, Temirtau, Kokshetau, Ekibastuz). In live mode the OLX feed is nationwide, so lots from smaller towns (Kaskelen, Temirtau, Otegen Batyr, etc.) are kept with the city exactly as OLX reports it.

## Desktop app (Windows x64)

Download the latest archive from [GitHub Releases](https://github.com/REALLY-beep/sweep-24/releases):

- `SWEEP-24-0.6.0-win32-x64.zip` — portable folder with `SWEEP-24.exe`; no browser, Node.js or server installation required.
- `SWEEP-24-0.6.0-win32-x64.zip.sha256` — SHA-256 checksum computed by the Release workflow and attached next to the ZIP asset.

The ZIP is built and checked by the Release workflow on Windows (tag push `v0.6.0`); the same archive contains `LICENSE` and `THIRD-PARTY-NOTICES.txt` inside `resources\app`.

Verify and run on Windows (PowerShell):

```powershell
((Get-Content .\SWEEP-24-0.6.0-win32-x64.zip.sha256) -split '\s+')[0] | ForEach-Object {
  if ((Get-FileHash .\SWEEP-24-0.6.0-win32-x64.zip -Algorithm SHA256).Hash -ne $_) { throw "SHA-256 mismatch" }
}
Expand-Archive .\SWEEP-24-0.6.0-win32-x64.zip -DestinationPath .\SWEEP-24
.\SWEEP-24\SWEEP-24.exe
```

What to know:

- **Unpack the whole archive.** `SWEEP-24.exe` needs the adjacent `resources\app` directory; it does not work on its own.
- **Live mode is on by default.** The app requests `https://www.olx.kz/api/v1/offers/?offset=0&limit=50&category_id=85` through Chromium's network stack (`electron net.fetch`), the same stack a browser tab uses. The first sweep after launch requests up to two pages (up to 100 listings) to pick up fresh lots beyond the first page; the 24-hour age cutoff is a freshness filter, not a complete 24-hour backfill. Subsequent sweeps request one page every 25 seconds. Pages are processed independently: if the second page fails, the first page is still stored and the two-page attempt repeats on the next sweep.
- **Data lives in `%APPDATA%\SWEEP 24`:** `sweep.db` (live database), `sweep-demo.db` (separate demo database), `window-state.json`, `logs\main.log` (rotated at 512 KB, two backups `main.log.1` / `main.log.2`), `updates\` (downloaded update artifacts, temporary database snapshots and update logs) and an optional `.env`. Databases and settings persist between runs and never mix. Updates never move or replace this folder.
- **Demo mode:** create `%APPDATA%\SWEEP 24\.env` with the line `INGEST_MODE=demo`. The app switches to the synthetic stream and `sweep-demo.db`; the UI clearly marks data as demo. Remove the line (or set `INGEST_MODE=olx`) to return to live mode.
- **First launch:** the console opens with a five-step mini tutorial (Russian UI): welcome, signal feed and verdicts, natural-language searches, coverage and status, manual. Completion is stored in `localStorage` (`sweep-24-onboarding`), so the tutorial appears only once; reopen it anytime with the "Обучение" button in the top bar or the button in the Manual. The first step states that the app is in public beta with all implemented capabilities open and that closing the window exits the app.
- **Public beta & access:** the console sidebar/top bar/footer, landing page, onboarding and status window show a «БЕТА» badge. `GET /api/access` and the status window show the access level, build channel and version: the default is `beta` + `public` from `package.json`; `SWEEP_CHANNEL` (environment or `%APPDATA%\SWEEP 24\.env`) overrides the desktop build-channel label (`public` / `personal`). In beta all 11 implemented capabilities are enabled; the 5 planned capabilities (background/tray, cloud monitoring, sync, official bot, Mini App) are listed in the contract but stay disabled until implemented. There is no sign-in, gating or payment flow.
- **Work status («Статус работы»):** the button in the top-right corner of the console shows whether the feed is live right now and opens the status window. Section 1 runs local diagnostics — API/core and version, SQLite `PRAGMA quick_check`, data-folder write access and free space, last sweep/blocks/errors from the crawl log, Telegram configuration, active mode and the «Режим доступа и сборка» check (access level, channel, enabled/planned capabilities) — and makes no extra OLX.kz requests. «Проверить снова» repeats only these local checks; the report can be copied in one click and attached to a bug report.
- **Soft auto-update (desktop only):** section 2 of the status window checks the latest stable `vX.Y.Z` release on GitHub (once in the background after startup and on demand; no GitHub token is used). When a newer version with the exact asset `SWEEP-24-<version>-win32-x64.zip` is available, the app downloads it with progress and a cancel button, verifies its size and SHA-256 against the GitHub API `digest` and the attached `.sha256` file (and refuses the update if checksums are missing or conflict), and unpacks it safely into a staging folder next to the app (zip-slip, ADS, absolute paths, duplicates, symlinks, reserved names and size/count limits are rejected). Nothing is replaced until you press «Перезапустить и обновить»; «Позже» keeps the prepared update for the next launch. On restart a helper waits for the app to exit, moves the old program folder to a backup, puts the new one in place, launches the new `SWEEP-24.exe` and waits for confirmation (embedded server health, database `quick_check`, console window loaded). On success the backup folder and temporary DB snapshot are deleted; if the new version fails to start or confirm within the timeout, the old folder and a consistent database snapshot (taken before the switch with `VACUUM INTO`, with stale `-wal`/`-shm` cleaned) are restored and the old version is relaunched automatically. No installer and no administrator rights are needed; `%APPDATA%\SWEEP 24` (databases, searches, favourites, `.env`, logs) is never moved. If you keep your own files inside the program folder, the backup folder is kept after a successful update instead of being deleted. Read-only install folders, unsupported platforms and releases without a verified archive fall back to a manual download link on GitHub.
- **Window & links:** the app opens `/console` in its own window. External links open in the system browser only for allowlisted HTTPS hosts: `olx.kz` and its subdomains, GitHub, Telegram, and common donation hosts. Extend the list with `SWEEP_ALLOWED_EXTERNAL_HOSTS=host1,host2` in the environment or in `%APPDATA%\SWEEP 24\.env` — wildcards such as `*.example.com` and internationalized domain names are supported, and entries are normalized via URL parsing. Everything else is refused and logged. A second launch focuses the existing window instead of starting another core.
- **Local core:** the embedded server listens on `127.0.0.1` on the first free port among 8790–8792 (or any free port). The browser is not opened.
- **The app sweeps while the computer is on and the app is running.** Closing the last window on Windows still quits the app and stops the core; there is no tray or background mode in v0.6. Internally the core and ingest lifecycle are already separated (`startIngest` / `stopIngest` / `isIngestRunning` and `stopCore()` in `desktop/main.cjs`) as preparation for a future background mode. For 24/7 monitoring with the PC off, run the web version on a server or VPS.
- **Unsigned build:** the executable has no code signature, so SmartScreen may show "Windows protected your PC" → "More info" → "Run anyway".
- **Data folder override (debugging):** `SWEEP_USER_DATA` — set it in the environment before launch; it chooses the data directory (and therefore the `.env` path). Other desktop variables may be set either in `.env` or the environment; variables already present in the environment take precedence.

Build from source (requires **Node.js 24+**, Windows for packaging):

```powershell
npm ci
npm run desktop:start     # build UI + core bundle, launch Electron
npm run desktop:package   # release\SWEEP-24-win32-x64\SWEEP-24.exe + ZIP + SHA-256
```

`npm run desktop:build` only produces `dist/`, `desktop/dist/` and `desktop/build/server.cjs` (esbuild). The icon is regenerated with `python scripts/make-icon.py` (requires Pillow). The app is built on Electron 45 (bundled Node 24 with `node:sqlite`) and packaged with `@electron/packager`.

## Web version / self-hosted server

Requires **Node.js 24+** (uses the built-in `node:sqlite` module; no separate database server).

```bash
npm ci
npm run seed    # optional: rebuilds the demo database data/sweep-demo.db (--force is required to reset a DB with live rows)
npm run build   # typecheck + Vite production build to dist/
npm start       # http://127.0.0.1:8790
```

By default the web version starts in **demo mode** (`INGEST_MODE=demo`), so you can explore it without touching OLX. For live mode copy `.env.example` to `.env`, set `INGEST_MODE=olx` and restart: the adapter starts polling the same public OLX.kz JSON feed with Node's `fetch`. If OLX answers 403/429 from your IP, the event is logged as `blocked` and the adapter backs off and retries later — no CAPTCHA bypass. Some networks receive 403 on Node's `fetch`; in that case use the desktop app, which uses Chromium's `net.fetch`.

Routes:

- `/` — landing page with a live console board (the source label depends on the mode: live OLX.kz feed or synthetic demo stream), plus a "Support the project" plaque;
- `/console` — interception feed and lot inspector (valuation, risks, CRM statuses);
- `/console/watchlists` — natural-language searches and the alert log;
- `/console/coverage` — 20-city coverage, 24-hour chart and crawl log;
- `/console/manual` — product manual: pipeline, valuation formula, flags, query syntax, limits, diagnostics, access/build model and the core/window lifecycle boundary.

The same «Статус работы» button is available in the web console: it runs local diagnostics (including access level, build channel and version) and checks GitHub for the latest release, showing its version, notes and a GitHub link. The web version never downloads or installs updates itself, and the server exposes no install, download or restart endpoints — update the web console manually from the new release or with `git pull`, `npm ci` and `npm run build`; the `data/` folder stays in place. `GET /api/access` returns the neutral access state (`beta` by default, `public` channel, version from `package.json`); optional `channel` / `accessLevel` options of `buildApp()` and `startRadar()` are intended for embedding and tests.

Default port is **8790**. Change it with `PORT` in `.env` (for `npm run dev`, update the Vite proxy target in `vite.config.ts` too). The server binds to **`127.0.0.1`** by default. If `HOST` is set to a non-loopback address (for example `0.0.0.0`), the core logs a prominent warning: there is **no authentication** in the console, so never expose the port to the internet without a reverse proxy and your own access protection.

### VPS notes

A small VPS works well for 24/7 monitoring: install Node.js 24+, clone the repo, `npm ci`, `npm run build`, set `INGEST_MODE=olx` in `.env`, run `npm start` under a process manager (systemd, pm2, etc.) and put nginx/Caddy with TLS and authentication in front if you need remote access. Keep `HOST=127.0.0.1` when a reverse proxy runs on the same host. The database is a single SQLite file: `SWEEP_DB` (default `./data/sweep.db`) for live mode and `SWEEP_DEMO_DB` (default `./data/sweep-demo.db`) for demo mode. If `SWEEP_DB` is set explicitly, it applies to both modes unless `SWEEP_DEMO_DB` is also set.

### Development

```bash
npm run dev
```

Starts the API/simulator on `127.0.0.1:8790` and Vite on `http://localhost:5173` with an `/api` proxy to `8790`.

```bash
npm test        # 222 tests in 16 files (domain, ingest, API, runtime, scripts, capabilities/diagnostics/updates, desktop updater and PowerShell helper)
npm run inspect # summary of the demo database (SWEEP_DEMO_DB or data/sweep-demo.db); add -- --db <path> for another file
```

## How it works

```
source (OLX JSON API | demo) → promo & freshness filter → dedupe → normalization → searches → valuation → risks → alert
```

1. **Ingest.** The source adapter returns raw cards: `OlxKzAdapter` polls the public JSON feed of the "Mobile phones" category (25 s interval); the demo generator runs locally.
2. **Dedupe.** Repeats never create a new row: the key is `(source, external_id)`, where `external_id` is the OLX listing id.
3. **Normalization.** Model, storage, RAM, city, district, condition, battery health, bundle and damage hints are extracted from the title, description and OLX parameters.
4. **Query parsing.** Natural language → model(s), storage, price range, city, "no defects", keywords.
5. **Valuation.** Prior + comparables, adjustments, range, confidence, step-by-step explanation.
6. **Risks.** `too_cheap`, `prepay`, `no_photo`, `new_seller`, `damage_text`, `no_model`.
7. **Alert.** A row in `alerts`, a highlight in the feed, and a Telegram message when the bot is configured.

### Valuation, verdicts and risks

Valuation is probabilistic and intentionally explainable:

- **Prior** — table price for the model, storage, condition and city (regional factor).
- **Comparables** — similar listings from the database over the last 24 hours. Each is normalized to "good condition in Almaty" and to the target storage using model prior ratios; outliers outside 0.55–1.5× of the prior are dropped. When the target storage is known and at least 3 comparables have exactly that storage, only they are used and the estimate is isolated from other listings. Listings with unspecified storage never count toward that threshold and join the fallback pool only when fewer than 3 same-storage comparables exist (together with other-storage comparables after normalization).
- With **≥ 3** valid comparables: `market = 0.5 × prior + 0.5 × median(comparables)`; otherwise the prior alone is used.
- Adjustments: battery ≥ 90% gives +1.5%, battery < 80% gives −4%, full bundle gives +1.5%.
- Market range is ±5–16% depending on comparable spread and confidence, rounded to 1,000 ₸.
- The **0–100 score** grows with discount and catch freshness, accounts for confidence, condition and urgency; risk flags lower it.

| Verdict | Condition |
|---|---|
| `deal` · DEAL | discount to market ≥ +14%; no high-severity flags and no medium `too_cheap` (medium `no_photo`, `new_seller` and `damage_text` do not block a deal) |
| `fair` · FAIR | discount in −8% … +14% |
| `overpriced` · OVERPRICED | price is more than 8% above market |
| `suspicious` · CHECK | a high-severity flag (e.g. `prepay` or a too-generous discount), or medium `too_cheap`; score capped at 32 |
| `unknown` · NO ESTIMATE | model not recognized — no numeric estimate, range or discount is produced |

| Flag | When it fires | Severity |
|---|---|---|
| `too_cheap` | discount ≥ 46% (high); ≥ 38% from a seller without a trusted history (medium); 36%+ otherwise (low) | high / medium / low |
| `prepay` | text asks for prepayment, deposit or a card transfer | high |
| `no_photo` | listing has no photos | medium |
| `new_seller` | seller has no history; medium when discount ≥ 30% | low / medium |
| `damage_text` | text mentions defects while condition is not marked as damaged | medium |
| `no_model` | model not recognized | low |

Thresholds and weights live in `server/domain/valuation.ts` and `server/domain/ontology.ts` and can be calibrated for your market.

### Natural-language searches

Example phrases:

- `айфон 13 pro до 270к не битый`
- `pixel 8 8a до 190к`
- `редми ноут 13 про 256 до 110к чек`
- `samsung s24 ultra до 370к`
- `oneplus 12 до 240к`

What the parser (`server/domain/normalize.ts`) understands:

- **Typos and slang:** "айфон", "пм" → Pro Max, "редми ноут", "поко", QWERTY/ЙЦУКЕН layout mix-ups and fuzzy token matching.
- **Storage:** `256`, `128 ГБ`, `8/256`.
- **Budget:** `до 250к`, `до 250 000`, `от 100 до 200к`, `200-250к` (`к` = thousands).
- **City:** names, cases and aliases, e.g. "Шымкент", "чимкент", "Алматы", "Астана", "Усть-Каменогорск", "УСК".
- **Condition:** "не битый", "без дефектов", "не вскрывался" → `excludeDamaged` (drops damaged lots).
- **Keywords:** other meaningful words (e.g. "чек", "комплект") are required in the text with word-form awareness.
- **Several models:** "pixel 8 8a" → Pixel 8 and Pixel 8a in one search.

`POST /api/parse` returns the structure and tokens for preview; `POST /api/watchlists` saves a search, immediately checks it against the last 24 hours and matches every new lot afterwards. Limits: query length 3–240 characters, up to 40 searches; a query with no model, storage or keywords is rejected as not meaningful.

## API

All responses are JSON; errors are `{ "error": "..." }`. HTML responses carry a strict Content-Security-Policy header; all responses send `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY` and `Referrer-Policy: no-referrer`.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/health` | server health and ingest mode (`olx` or `demo`) |
| GET | `/api/access` | neutral access state: level (`beta` / `free` / `pro`), label, channel, version and the 16-capability list (`enabled` only for implemented capabilities) |
| GET | `/api/meta` | cities, models, verdict and confidence labels |
| GET | `/api/stats` | 24-hour summary, best deal, hourly activity, Telegram status |
| GET | `/api/listings` | feed: `q`, `verdict`, `city`, `model`, `minDiscount`, `maxPrice`, `sort`, `favorite=1`, `alerted=1`, `status`, `limit`, `offset` |
| GET | `/api/listings/:id` | full listing detail |
| PATCH | `/api/listings/:id` | `{ favorite?: boolean, status?: "new" \| "contacted" \| "bought" \| "declined" }` |
| POST | `/api/parse` | `{ query }` → parsed query and tokens |
| GET | `/api/watchlists` | list saved searches |
| POST | `/api/watchlists` | `{ query }` → create a search and run a 24-hour retro-check |
| PATCH | `/api/watchlists/:id` | `{ active: boolean }` — pause/resume |
| DELETE | `/api/watchlists/:id` | delete a search |
| GET | `/api/alerts` | latest alerts (`?limit=24`) |
| GET | `/api/coverage` | sweep summary, 20 cities, recent crawl log |
| GET | `/api/diagnostics` | local self-diagnostics for the «Статус работы» window: checks (including `access`: level, channel, version, enabled/planned counts), verdict, `channel` / `access` fields and text report (no extra OLX.kz requests) |
| GET | `/api/updates` | latest stable GitHub release check for the web version (`?refresh=1` bypasses the 30 min cache no more than once per 10 s); reports availability only, never installs anything |
| POST | `/api/demo/tick` | `{ count?: 1..3 }` — extra synthetic tick; returns `409` in live mode |

Desktop updates are driven only through the narrow preload bridge (`window.sweepDesktop.updates`) and IPC in `desktop/main.cjs`; they are not reachable over HTTP.

## Demo mode

- In the desktop app, demo mode is enabled by `INGEST_MODE=demo` in `%APPDATA%\SWEEP 24\.env` and uses the separate `sweep-demo.db`. In the web version it is the default (`INGEST_MODE=demo`).
- `npm run seed` rebuilds the demo database (`data/sweep-demo.db` by default) into a deterministic snapshot: **180 listings, 8 searches, 15 alerts**, including clear examples of deals, bait and overpriced lots. To reset the demo snapshot in a database that already contains live OLX rows, pass `--force` (`npm run seed -- --force --db data/sweep.db`); without it the script refuses and exits non-zero.
- The simulator (`server/ingest/simulator.ts`) adds 0–2 synthetic lots every `DEMO_TICK_MS` (default 4,000 ms), writes a crawl-log record every 4 ticks (occasionally `blocked`, to demonstrate 403 handling), prunes lots older than 48 hours every 120 ticks and keeps the database under ~4,000 rows.
- Demo listings are labeled as demo/synthetic in the UI; external links on demo lots are not clickable (an OLX link appears only for rows with source `olx`).
- No requests to olx.kz are made in demo mode.

## Live OLX.kz mode

The adapter lives in `server/ingest/olx.ts`. It is on by default in the desktop app; enable it in the web version with `INGEST_MODE=olx`:

- **Source:** public JSON feed `https://www.olx.kz/api/v1/offers/?offset=0&limit=50&category_id=85` (category "Mobile phones", all of Kazakhstan). Settings: `OLX_API_URL`, `OLX_CATEGORY_ID`, `OLX_LIMIT` (up to 50).
- **Promo is dropped:** organic listings are selected via `metadata.source.organic`, so paid promo inserts never enter the feed.
- **Fresh posts only:** listings with `created_time` older than `OLX_MAX_AGE_HOURS` (default 24 h) are skipped. The OLX feed is ordered by bump time (`last_refresh_time`), so old bumped listings are skipped as `stale` instead of being treated as new.
- **KZT price only:** listings without a price (barter, "negotiable" with zero) or in another currency are skipped; the price comes from the `price` parameter.
- **Pacing and first run:** a sequential loop with `OLX_POLL_MS` = 25,000 ms (minimum 10,000 ms). The first sweep after each app start requests up to two pages (offset 0 and 50, 1.2 s pause) to catch fresh lots that moved past the first page; subsequent sweeps request one page every ~25 s. Dedupe by `external_id` prevents duplicates. Pages are processed independently: if the second page fails, lots from the first page are still saved, the sweep is logged as `error`/`blocked` with a partial note, and the two-page backfill is attempted again on the next sweep.
- **403/429 and errors:** on 403/429 an `OlxBlockedError` is raised, a `blocked` crawl record is written and the loop backs off using `Retry-After` when present or exponential backoff up to 15 minutes. Network errors back off up to 5 minutes. CAPTCHAs are never solved or bypassed; the loop returns to the normal interval after the next successful sweep.
- **Networking in the desktop app:** requests use `electron net.fetch` (Chromium network stack), the same stack a browser page uses. On some networks Node's `fetch` receives HTTP 403 from OLX while Electron's `net.fetch` receives HTTP 200.
- **Geography:** city comes from `location.city.name` (or region / "Казахстан" if missing) and is stored exactly as OLX reports it, including small towns; district comes from `location.district.name` when it is meaningful (not a number, at most 60 characters). The coverage table lists the 20 ontology cities; in live mode every city's last-sweep time is the last successful nationwide sweep.
- **What OLX API does not provide:** seller rating and listing count. For a live lot the inspector says "рейтинг не передаётся OLX" instead of a rating and hides the listings counter; the "NEW" badge is based on account registration date (`user.created`, younger than 30 days).
- **Latency:** "catch time" is the time from `created_time` until the console saw the listing. Lots caught right after publication are close to the poll interval; the first successful sweep after launch requests up to two pages, so older lots from those pages can raise average latency. This is not a complete 24-hour backfill. When a listing appears in the OLX feed is up to OLX.
- **Retention:** live lots older than 14 days (not favorited and still `new`) are deleted together with their alerts. Crawl-log records older than 7 days are pruned automatically when sweeps are recorded. The 40-search limit and 24-hour retro-check work the same as in demo mode.
- **No automatic messages to sellers:** the console only shows the lot and the estimate; you make the call or send the message yourself.
- **New sources** (Avito, Kolesa, etc.) plug in as another adapter that feeds raw cards into the same pipeline.

## Telegram notifications

Optional channel: without `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` it is a no-op and the UI shows "Telegram not configured".

```dotenv
TELEGRAM_BOT_TOKEN=123456:ABC...
TELEGRAM_CHAT_ID=123456789
```

A message is sent when a new lot matches at least one active search (`matchAndAlert` in `server/domain/alerts.ts`) and contains the city, title, price, discount to market, score and a link. The link is included only for canonical `https://*.olx.kz` URLs. Delivery failures and rate limits are logged (the bot token is redacted); HTTP 429 is retried a bounded number of times. No automatic messages are sent to sellers.

In demo mode Telegram is **disabled by default**, so synthetic lots never reach real chats. For testing set `TELEGRAM_ALLOW_DEMO=1` (or `true`): every message then gets a `DEMO` prefix and omits the listing link.

## Configuration

Copy `.env.example` to `.env`; the core reads the file on start and variables already present in the environment take precedence. In the web version `.env` lives in the project root; in the desktop app — in `%APPDATA%\SWEEP 24\.env`. The desktop app loads its `.env` before building the external-link allowlist, so `SWEEP_ALLOWED_EXTERNAL_HOSTS` works from `.env` as well. `SWEEP_USER_DATA` is the exception: set it in the environment before launch, because it determines the data directory (and thus where `.env` is read from).

| Variable | Default | Description |
|---|---|---|
| `PORT` | `8790` | API and web UI port; the desktop app tries 8790–8792, then any free port |
| `HOST` | `127.0.0.1` | listen address; a non-loopback address logs a security warning (no built-in auth) |
| `INGEST_MODE` | `demo` (web) / `olx` (desktop) | `olx` — live OLX.kz feed; `demo` — synthetic stream |
| `DEMO_TICK_MS` | `4000` | demo tick interval in ms (minimum 1500) |
| `SWEEP_DB` | `./data/sweep.db` | live SQLite file for the web version; an explicit value is used for both modes unless `SWEEP_DEMO_DB` is set. Desktop uses `%APPDATA%\SWEEP 24\sweep.db` and `sweep-demo.db` |
| `SWEEP_DEMO_DB` | `./data/sweep-demo.db` | demo-mode SQLite file for the web version; desktop uses `%APPDATA%\SWEEP 24\sweep-demo.db` |
| `OLX_API_URL` | `https://www.olx.kz/api/v1/offers/` | public OLX JSON feed endpoint |
| `OLX_CATEGORY_ID` | `85` | OLX category ("Mobile phones") |
| `OLX_LIMIT` | `50` | feed page size (1–50) |
| `OLX_POLL_MS` | `25000` | OLX poll interval in ms (minimum 10,000) |
| `OLX_MAX_AGE_HOURS` | `24` | maximum `created_time` age for fresh lots, hours |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | — | enable Telegram alert delivery |
| `TELEGRAM_ALLOW_DEMO` | off | `1` or `true` allows Telegram delivery in demo mode (`DEMO` prefix, no link) |
| `SWEEP_USER_DATA` | — | desktop only: override the data directory; must be set in the environment before launch |
| `SWEEP_ALLOWED_EXTERNAL_HOSTS` | — | desktop only: extra comma-separated HTTPS hosts (or `*.example.com` wildcards; IDN supported) allowed to open in the system browser; may be set in `.env` or the environment |
| `VITE_DONATE_URL` | repo URL | build-time link for the "Support the project" button on the landing page |

## Testing

`npm test` runs **222 tests in 16 files** with Vitest (no network access, no live OLX):

- `server/domain/normalize.test.ts` (17) — typos, slang, "пм" = Pro Max, storage, price ranges (including mixed grouped/plain formats with an explicit currency and recognized model numbers), RAM/storage pairs (`8gb/128gb`, `8/256`), exclusion of model spans (`Samsung S24+ 256GB`, `iPhone 16/256`) and RAM-labelled capacities (`16 ГБ ОЗУ 256 ГБ`), multiple models, keywords, attribute extraction, `5G` vs GB, damage-text edge cases, Damerau–Levenshtein distance.
- `server/domain/matcher.test.ts` (7) — matching by model/storage/price/city, dropping damaged lots for "не битый", keyword word forms, multiple models per search, joined model names, RAM/storage pairs in saved searches.
- `server/domain/valuation.test.ts` (11) — city/condition prior, discount and explanation, comparable blending and storage normalization, same-storage isolation when at least three exact comparables exist (unspecified storage is used only in the fallback pool), `suspicious` for a too-generous discount from a new seller, battery and `overpriced`, `unknown`/`none` without a model, negation-aware risk detection including coordinated nouns, refusal verbs, word boundaries («Мне нужна предоплата», «Без предоплаты не отправляю») and first-person refusals («Не требую предоплату»).
- `server/domain/telegram.test.ts` (9) — demo delivery off by default and opt-in `TELEGRAM_ALLOW_DEMO`, `DEMO` prefix and no link, URL canonicalization/escaping, 429 retry and delivery error logging.
- `server/domain/seed.test.ts` (23) — starter watchlists are seeded once, demo Telegram isolation, database-mode marker and reset guard (live/unclassified data is preserved unless `--force`), source-scoped simulator/pruning on a shared database, transactional demo-write guards for `tickOnce`/demo `recordSweep`/`pruneListings` and the complete unclassified-database sequence, source-filtered comparables, nested savepoint rollback, permanent simulator stop when the database changes owner, simulator refusal on live data, crawl-run retention (7 days) and database indexes.
- `server/ingest/olx.test.ts` (30) — price parsing, promo/freshness filtering, malformed response envelopes, empty organic results, RAM/storage pair extraction and model/RAM false positives (`S24+`, `iPhone 16/256`, `ОЗУ`), partial-page polling, backoff and option defaults.
- `server/scripts/seed.test.ts` (4) — seed CLI writes to the demo database by default, refuses to reset an unclassified or live-marked database without `--force`, and allows repeat demo seeding.
- `server/services/queries.test.ts` (11) — feed search: "айфон" → iPhone case-insensitively, city typos and joined words, `%`/`_` escaping, resilience to bad `limit`/`offset`, feed filters, watchlist retro-check isolation, coverage mode filtering (including source-scoped deals, hourly activity and latency), rolling hourly buckets for non-hour-aligned `now`, and nullable `okRatePct`.
- `server/app.test.ts` (22) — Fastify `inject` integration tests in demo mode on an in-memory database: health/headers, meta, stats, listing pagination/filters/sorting/`alerted`, detail and 404, CRM PATCH validation, parse validation, watchlists CRUD and validation, alerts, coverage, demo tick and its 1..3 clamp, `409` for `/api/demo/tick` on disabled/unclassified/live databases, plus `olx`-mode behavior (empty stats, `409` on `/api/demo/tick`).
- `server/runtime.test.ts` (20) — loopback/IPv6 host handling, `.env` loading rules, embedded server startup with a demo database, database-mode detection/marker and live→demo refusal on a shared database, legacy demo backfill, transactional OLX initialization with rollback, demo→OLX match-counter migration and an idempotent OLX restart, concurrent simulator stop on a shared file, static `index.html` with CSP and SPA fallbacks, API 404/405, OLX loop partial backfill/backoff, clean shutdown, and separated ingest lifecycle: `stopIngest()` keeps API/database alive while `startIngest()` resumes both demo and OLX pipelines, disabled demo ingest is a no-op, `close()` is idempotent, channel/access propagate to `/api/access` and diagnostics, and a failed ingest start closes the core and releases the port and database.
- `server/services/capabilities.test.ts` (7) — neutral capability contract: 16 unique IDs (11 implemented + 5 planned), `parseAccessLevel` normalization/rejection, channel labels, `beta`/`free`/`pro` policy where only implemented capabilities are enabled (planned ones stay disabled even in `pro`), package-backed defaults, explicit overrides, and `isCapabilityEnabled`.
- `server/services/diagnostics.test.ts` (9) — diagnostics checks for a fresh demo core, OLX mode before/after the first sweep grace period, `blocked`/`error`/stale crawl runs, Telegram configuration and `TELEGRAM_ALLOW_DEMO`, data-folder write access and file database size, corrupted `quick_check` handling and crawl-log read failures; report formatting, including the `access` check, channel/access DTO fields and report lines, and explicit `pro`/`personal`/version overrides.
- `server/services/updates.test.ts` (18) — strict stable `vX.Y.Z` version parsing and comparison, release asset URL allowlist, normalization of drafts/prereleases/foreign assets/invalid digests, HTTP 404/403/429/5xx and timeout errors, web update checker caching (30 min TTL, 10 s forced refresh gap, error TTL, request coalescing); web status never allows installation.
- `server/app.status.test.ts` (8) — `GET /api/diagnostics`, `GET /api/access` and `GET /api/updates` integration tests: payload, default public beta access state and explicit access/channel/version overrides, caching, `refresh` validation (`400` on invalid values), GitHub error handling without `500`, and absence of any install/download/apply HTTP endpoints (including `/api/access`).
- `desktop/updater.test.ts` (20) — pure updater helpers (versions, `.sha256` parsing, release normalization, prepared-app validation, user-file detection, support checks), update check/caching, download progress/cancel/size/checksum failures, transaction recovery (`ready`, `applying`, rolled-back and failed results) and, on Windows, a full check → download → prepare → apply → confirm cycle with the real PowerShell helper.
- `desktop/apply-update.test.ts` (6, Windows only) — `Prepare` safely extracts a valid ZIP and rejects zip-slip, duplicate and ADS/colon entries and entry-count/ZIP-missing errors; `Switch` swaps folders, launches the new version, confirms startup, rolls back without confirmation while restoring the database snapshot and removing stale `-wal`/`-shm`, and refuses to run when the backup folder already exists.

CI runs typecheck, tests and production build on Ubuntu and Windows with Node 24 (the PowerShell helper tests run on Windows only). The Release workflow additionally validates that the tag matches the manifests and verifies the ZIP contents before publishing.

## Project structure

```
server/
  index.ts              CLI wrapper: loads .env from the project root and starts the core
  runtime.ts            startRadar(): shared core for CLI and desktop app
  app.ts                Fastify 5 routes (/api/*), security headers and CSP
  db.ts                 SQLite schema (node:sqlite) and low-level queries
  domain/
    ontology.ts         20 cities, 40 models, brands, price priors
    text.ts             text normalization, layout mix-ups, Damerau–Levenshtein distance
    normalize.ts        parseQuery and extractAttributes
    matcher.ts          listing-to-search matching
    valuation.ts        valuation, verdicts, score, risk flags
    alerts.ts           matching against active searches and alert creation
    telegram.ts         optional Telegram Bot API delivery
    demo.ts / seed.ts   synthetic lot generator and demo snapshot (180 listings)
  services/
    capabilities.ts     neutral access state provider (beta/free/pro, build channel, package-backed defaults)
    queries.ts          API queries: feed search, stats, coverage, searches, alerts
    diagnostics.ts      local self-diagnostics for the «Статус работы» window (checks, access/build info, verdict, text report)
    updates.ts          cached GitHub release check for the web version (stable vX.Y.Z, asset allowlist)
  ingest/
    simulator.ts        demo ticks, crawl log, pruning old rows
    olx.ts              public OLX.kz JSON feed adapter, promo/freshness/price parsing, backoff
  scripts/              seed.ts, inspect.ts
  *.test.ts             domain, ingest, API, runtime, capabilities, diagnostics/updates and scripts tests (196)
shared/
  capabilities.ts       neutral capability contract: levels, 16 capability IDs, access state builder
  types.ts              DTOs shared by server and client (including diagnostics, access and update state)
desktop/
  main.cjs              Electron: window, port selection, userData, net.fetch, log rotation, link allowlist, update IPC/confirmation, stopCore() lifecycle helper
  preload.cjs           narrow contextBridge API (window.sweepDesktop) for the main window
  updater.cjs           portable soft auto-update: check, download, SHA-256, prepare, apply, confirmation and recovery
  apply-update.ps1      PowerShell helper: safe ZIP extraction (Prepare) and folder switch/rollback (Switch)
  package.json          desktop app metadata (main: main.cjs)
  icon.ico              app icon (generated by scripts/make-icon.py)
  *.test.ts             updater and PowerShell helper tests (26; helper tests run on Windows only)
  build/, dist/         generated by npm run desktop:build (ignored)
scripts/
  build-desktop.mjs     esbuild bundle of the core into desktop/build/server.cjs + dist/ copy
  package-desktop.mjs   @electron/packager from a clean staging dir + LICENSE/notices + validated ZIP + SHA-256
  make-icon.py          generates build/icon.png and desktop/icon.ico (Pillow)
src/
  main.tsx, App.tsx     React 19 + react-router-dom 7
  pages/LandingPage.tsx landing page with the "Support the project" plaque
  pages/console/        ConsoleLayout, FeedView, WatchlistsView, CoverageView, ManualView
  components/           ui.tsx (brand, LED, verdicts, screens), BetaBadge.tsx («БЕТА»), Inspector.tsx (lot card), StatusModal.tsx («Статус работы»: diagnostics, updates, report), Onboarding.tsx, ThemeToggle.tsx
  lib/                  API client, usePolling, formatting, labels, build.ts, theme.ts, desktop.ts, useDesktopUpdater.ts
  styles/               base.css, console.css, landing.css (light/dark themes)
public/
  console-shot.png      demo-data screenshot used on the landing page (1440×900)
  theme-init.js         external pre-paint theme script (keeps CSP free of inline scripts)
data/                   SQLite databases created on demand (sweep.db live, sweep-demo.db demo; ignored)
```

Storage is a single SQLite file per mode: `data/sweep.db` (live) and `data/sweep-demo.db` (demo) for the web version, `%APPDATA%\SWEEP 24\sweep.db` (live) and `sweep-demo.db` (demo) for the desktop app; tables `listings`, `watchlists`, `alerts`, `crawl_runs`, `meta`. No external services besides the public OLX.kz feed and Telegram Bot API (optional). `server/runtime.ts` exports `startRadar({ root, distDir, dbPath, demoDbPath, envFile, port, host, mode, defaultMode, tickMs, olxPollMs, fetchImpl, version, channel, accessLevel, log })` and `createOlxLoop(db, adapter, pollMs, log, pageDelayMs?)`; the returned instance exposes `channel`, `access`, `isIngestRunning()`, `startIngest()`, `stopIngest()` and `close()`, so the core can be embedded into another process or tested deterministically.

## Privacy and repository hygiene

- `data/`, `release/`, `build/`, `dist/`, `desktop/build/`, `desktop/dist/`, `node_modules/`, `.env*` (except `.env.example`), logs and SQLite files are git-ignored.
- The repository contains no personal databases, no real OLX listings and no secrets. `public/console-shot.png` is captured in demo mode with synthetic data.
- The desktop app stores all data locally in `%APPDATA%\SWEEP 24`; nothing is sent anywhere except OLX.kz in live mode, Telegram when configured, and GitHub (`api.github.com` for the release check after startup and on demand, and release asset downloads only when you confirm them). The web version contacts GitHub only when the status window checks for updates.

## Support the project

SWEEP (24) is free and open source under the MIT license; in the 0.6 public beta every implemented feature is available to everyone, with no tiers, accounts or locked implemented capabilities. If the console saves you time, you can support development via the **"Поддержать проект"** button on the landing page. The link is configurable at build time with `VITE_DONATE_URL` (it falls back to this GitHub repository), and the donation is voluntary — it does not unlock any extra features.

## Contributing

Issues and pull requests are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md). Please report security issues privately as described in [SECURITY.md](SECURITY.md), and follow the [Code of Conduct](CODE_OF_CONDUCT.md). Changes are tracked in [CHANGELOG.md](CHANGELOG.md).

## Limitations and roadmap

- **Live web mode** uses Node's `fetch`: on some networks OLX answers 403 (the desktop app uses Chromium's `net.fetch` and works there). If the web version gets 403, use the desktop app or the same network stack.
- **Public JSON API dependency:** the response format and endpoint availability may change without notice; the adapter does not bypass CAPTCHAs or protections. On 403/429 it backs off and logs `blocked`.
- **Seller rating/history** is not exposed by the OLX API: the `new_seller` flag relies only on account registration date (younger than 30 days).
- **Valuation is heuristic** (priors + comparables from the same feed); calibrate it against actual deals for your market. Models outside the 40-model ontology receive "NO ESTIMATE" and no numeric market estimate, range or discount.
- **No CAPTCHA bypass, no automatic messages or calls to sellers** — by design.
- **No accounts or profiles:** the console is single-user and has no authentication; do not expose it to the internet without a reverse proxy and access protection.
- **Desktop builds** target Windows x64 only and are not code-signed: SmartScreen may warn on first launch. Updates are portable (the app folder is swapped by the built-in updater with automatic rollback); there is no installer and no admin-rights requirement. There are no macOS/Linux builds.
- **Desktop monitors only while the PC is on**; for 24/7 use the web version on a server/VPS.
- **Alert channels:** web feed, desktop window and Telegram; push/PWA notifications and a mobile app are not implemented.
- **Next steps:** stability and metrics for the OLX feed, a second source adapter (Avito/Kolesa), PWA notifications, code signing, broader ontology and deal-history calibration.

## License and legal notice

MIT License — see [LICENSE](LICENSE).

SWEEP (24) is an independent project. OLX, Avito, Kolesa and device names are trademarks of their respective owners. When using live mode, respect the platform's rules and the laws of the Republic of Kazakhstan; the author does not guarantee the availability of third-party endpoints and is not liable for use of the tool.
