# SWEEP (24)

**Every sweep, every lot.** · **Один обход — все лоты.**

[![CI](https://github.com/REALLY-beep/sweep-24/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/REALLY-beep/sweep-24/actions/workflows/ci.yml)
![License](https://img.shields.io/badge/license-MIT-black)
![Node](https://img.shields.io/badge/node-%3E%3D24-black)
![Version](https://img.shields.io/badge/version-0.8.7-black)

**Русская версия:** [README.ru.md](README.ru.md)

SWEEP (24) is an open-source listing monitor for OLX.kz: a Windows desktop app and a self-hosted web console. It polls the public "Mobile phones" feed across Kazakhstan every 25 seconds, estimates phone lots against the market, flags suspicious bait listings, matches natural-language saved searches and sends alerts to the feed and to Telegram. Saved searches without a recognized phone model run as OLX text queries for arbitrary goods (laptops, consoles and more): relevant offers — including older listings — are matched locally and shown with an honest «БЕЗ ОЦЕНКИ» verdict. External notifications go through a queue with priorities, quiet hours, digests and retries, and the desktop app stays in the system tray after the window is closed or minimized (background mode is on by default) and can start at sign-in. The current 0.8 line is a **public beta**: the console, landing, onboarding and status window carry a visible «БЕТА» badge, and all implemented capabilities are open.

> **Disclaimer.** SWEEP (24) is an independent project. It is not an official OLX product and is not affiliated with OLX Group. In live mode the sweep reads the public OLX.kz JSON feed at a moderate pace, does not solve or bypass CAPTCHAs, and never messages sellers automatically. In demo mode every listing, seller, price and crawl event is **synthetic** — the generator runs locally and does not contact olx.kz.

![SWEEP (24) console: interception feed and lot inspector (demo data)](public/console-shot.png)

*The screenshot is captured in demo mode with synthetic data.*

## Features

| Module | What it does | Where |
|---|---|---|
| **Desktop app** | Windows x64 Electron app: a standalone window, embedded Fastify core + SQLite, data in `%APPDATA%\SWEEP 24`. Live mode by default; strict CSP and an external-link allowlist. Background mode in the system tray is on by default (close/minimize hide to tray; one-time hint) and autostart at sign-in is optional. | `SWEEP-24.exe` from Releases |
| **Interception feed** | Lots with verdict, discount to market, city, catch time, listing age at detection and time after the OLX refresh, 0–100 score and category chip for non-phone query lots. Filters by verdict (including «Без оценки»), city, price from/to, sort order, favorites, "matched my searches" and one specific search; CRM statuses. Open OLX lots with a double-click, `Ctrl+Enter` or the «Открыть на OLX» button. Demo mode adds an "Inject lot" button and manual sweep. | `/console` |
| **First-run tutorial** | Five-step mini tutorial shown on the first console launch (welcome and mode, feed verdicts, searches, coverage and status, manual); remembered in `localStorage` and reopenable via the "Обучение" button in the top bar or from the manual. Step 1 explains the public beta, demo/live mode, that background mode is on by default (`×`/`—` hide to tray) and that autostart can be enabled in Settings; step 2 explains arbitrary searches and opening OLX lots; step 4 introduces the «Статус работы» button, its live indicator and the Settings section. | `/console` |
| **Public beta & access model** | Visible «БЕТА» badge in the console, landing, onboarding and status window. Neutral capability contract (`shared/capabilities.ts`: levels `beta` / `free` / `pro`, 14 implemented + 3 planned capabilities) exposed by `GET /api/access`. In beta every implemented capability is enabled and all planned ones stay disabled; there are no accounts, restrictions or payment flows. | Console, landing, `/api/access` |
| **Work status & diagnostics** | The «Статус работы» button in the top bar shows the live feed state and opens a window with local self-diagnostics (API/core, SQLite `quick_check`, data folder and free space, last sweep/blocks/errors, Telegram, mode, access mode, build channel, version), a verdict («Всё работает» / «Есть замечания» / «Есть проблемы»), «Проверить снова» with no extra OLX requests, a copyable report and a logs-folder shortcut. | Top bar, `/console` |
| **Soft auto-update** | Desktop only: checks the latest stable GitHub release, downloads the portable ZIP with progress and cancel, verifies SHA-256, extracts to a staging folder, switches the app folder on restart and confirms startup; rolls back the previous version and database snapshot automatically on failure. The web version only shows update availability and a GitHub link. | «Статус работы» → Updates |
| **Valuation** | Phone market estimate from the average of comparable OLX lots (the market is 80% of the adjusted OLX average, the range is 60–100%), adjusted for storage, city, condition, battery health and completeness. When there are no OLX comparables yet, the model/storage/condition prior is used. The inspector explains every step, the range and confidence. Non-phone query lots get an honest «БЕЗ ОЦЕНКИ» verdict without a numeric market estimate. | Lot inspector |
| **Risk flags** | Six flags (`too_cheap`, `prepay`, `no_photo`, `new_seller`, `damage_text`, `no_model`) separate real deals from bait; a high-severity flag forces the "CHECK" verdict even for a huge discount. | Lot inspector |
| **Natural-language searches** | Plain phrases like "айфон 13 pro до 270к не битый" or "pixel 8a Шымкент" become structured phone filters: model, storage, budget, city, conditions. Each search can have its own name (field above the keywords, up to 80 characters; without a name the keywords are shown) and can be renamed via `PATCH /api/watchlists/:id`. Queries without a recognized phone model — "ноутбук ASUS Vivobook 16 до 250к", "playstation 5" — run as OLX text queries across arbitrary goods (no category restriction, older offers allowed), are matched locally and saved as generic lots with category metadata. The parse preview is shown before saving; creating a search checks OLX immediately and reports `matched`. Each search can mute external notifications and set its own discount threshold. | `/console/watchlists` |
| **Alerts** | Matches with active searches always go to the in-app alert log and feed; when Telegram is configured, notifications for genuinely new lots go through the queue. Discovery backfill/creation checks and alerts for an existing lot newly matching a search stay in-app only. | `/console/watchlists`, `/console` |
| **Notifications** | Telegram queue in SQLite: "instant" and "digest" modes (15–1440 min, up to 10 signals per message), priorities 1–3, quiet hours crossing midnight, global and per-search discount thresholds, global filter ("all" or deals-only) and inclusive listing price range from/to, up to 5 attempts with 1 / 5 / 15 / 60 min pauses and `Retry-After` support, test delivery at most once per 30 s, channel/queue/last-error status. | `/console/settings` |
| **Background & autostart** | Desktop app on Windows: background mode is on by default (missing/invalid settings still default to on; an explicit `background: false` is respected). `×` (close) and `—` (minimize) hide the console to the system tray while the core, OLX.kz polling, query searches and notifications keep running; the first hide shows a one-time hint. The tray icon reopens the window and has an "Exit" item that fully quits; explicit exit and updates bypass hiding. Autostart at sign-in starts hidden in the tray when background mode is on. Settings live in `%APPDATA%\SWEEP 24\desktop-settings.json` (including the internal one-time hint flag). | `/console/settings` (desktop app) |
| **Coverage** | 24-hour activity chart, 20-city table (lots, deals, average catch time, last successful sweep, status), Telegram channel status and crawl log with `ok` / `blocked` / `error` marks. | `/console/coverage` |
| **CRM without spreadsheets** | Favorites and statuses (`new` / `contacted` / `bought` / `declined`) are stored in SQLite from the feed and the inspector. | `/console` |
| **Manual** | Technical passport: pipeline, valuation formula, verdict/flag tables, query syntax (phones and arbitrary goods), notifications and background mode, limitations, diagnostics, and the public beta / access model with the core/window lifecycle boundary. | `/console/manual` |
| **Themes** | Light and dark themes in one palette (black / warm paper + red accent), persisted in `localStorage` and applied before first paint. | Landing and console |

Catalog: **40 models × 10 brands** (Apple, Samsung, Xiaomi/Redmi/Poco, Google Pixel, OnePlus, Realme, Tecno, Infinix, Honor, Nothing) and **20 cities of Kazakhstan** in the ontology and coverage table (Almaty, Astana, Shymkent, Karaganda, Aktobe, Taraz, Pavlodar, Ust-Kamenogorsk, Semey, Atyrau, Kostanay, Kyzylorda, Aktau, Uralsk, Petropavlovsk, Turkestan, Taldykorgan, Temirtau, Kokshetau, Ekibastuz). In live mode the OLX feed is nationwide, so lots from smaller towns (Kaskelen, Temirtau, Otegen Batyr, etc.) are kept with the city exactly as OLX reports it.

## Desktop app (Windows x64)

Download the latest archive from [GitHub Releases](https://github.com/REALLY-beep/sweep-24/releases):

- `SWEEP-24-0.8.7-win32-x64.zip` — portable folder with `SWEEP-24.exe`; no browser, Node.js or server installation required.
- `SWEEP-24-0.8.7-win32-x64.zip.sha256` — SHA-256 checksum computed by the Release workflow and attached next to the ZIP asset.

The ZIP is built and checked by the Release workflow on Windows (tag push `v0.8.7`); the same archive contains `LICENSE` and `THIRD-PARTY-NOTICES.txt` inside `resources\app`.

Verify and run on Windows (PowerShell):

```powershell
((Get-Content .\SWEEP-24-0.8.7-win32-x64.zip.sha256) -split '\s+')[0] | ForEach-Object {
  if ((Get-FileHash .\SWEEP-24-0.8.7-win32-x64.zip -Algorithm SHA256).Hash -ne $_) { throw "SHA-256 mismatch" }
}
Expand-Archive .\SWEEP-24-0.8.7-win32-x64.zip -DestinationPath .\SWEEP-24
.\SWEEP-24\SWEEP-24.exe
```

What to know:

- **Unpack the whole archive.** `SWEEP-24.exe` needs the adjacent `resources\app` directory; it does not work on its own.
- **Live mode is on by default.** The app requests `https://www.olx.kz/api/v1/offers/?offset=0&limit=50&category_id=85` through Chromium's network stack (`electron net.fetch`), the same stack a browser tab uses. Saved searches without a recognized phone model run separate text queries (`?offset=0&limit=50&query=...` without `category_id`) every `OLX_QUERY_MS` (default 5 minutes); at startup they perform a silent backfill that keeps relevant older offers without sending Telegram notifications, and subsequent passes notify only genuinely new lots. Each query check pages through the results: the first page may enqueue Telegram, then up to four additional pages per pass (250 ms apart) are checked as in-app only; the saved deep-scan cursor lives in the database (`query_watch_deep_offsets`) so restarts continue where they left off, and a full page without a `links.next` link still counts as more results. Creating a model-less search checks up to 20 additional pages within the 8-second immediate-check budget and hands the unfinished cursor to the background loop. The first phone sweep after launch requests up to two pages (up to 100 listings) to pick up fresh lots beyond the first page; the 24-hour age cutoff is a freshness filter for the phone feed, not a complete 24-hour backfill. Subsequent phone sweeps request one page every 25 seconds. Pages are processed independently: if the second page fails, the first page is still stored and the two-page attempt repeats on the next sweep.
- **Data lives in `%APPDATA%\SWEEP 24`:** `sweep.db` (live database), `sweep-demo.db` (separate demo database), `desktop-settings.json` (background mode and autostart settings plus the internal one-time `hintShown` flag), `window-state.json`, `logs\main.log` (rotated at 512 KB, two backups `main.log.1` / `main.log.2`), `updates\` (downloaded update artifacts, temporary database snapshots and update logs) and an optional `.env`. Databases and settings persist between runs and never mix. Updates never move or replace this folder.
- **Demo mode:** create `%APPDATA%\SWEEP 24\.env` with the line `INGEST_MODE=demo`. The app switches to the synthetic stream and `sweep-demo.db`; the UI clearly marks data as demo. Remove the line (or set `INGEST_MODE=olx`) to return to live mode.
- **First launch:** the console opens with a five-step mini tutorial (Russian UI): welcome, signal feed and verdicts, natural-language searches, coverage and status, manual. Completion is stored in `localStorage` (`sweep-24-onboarding`), so the tutorial appears only once; reopen it anytime with the "Обучение" button in the top bar or the button in the Manual. The first step states that the app is in public beta with all implemented capabilities open, that desktop background mode is on by default (`×` and `—` hide to tray), and that autostart can be enabled in Settings.
- **Public beta & access:** the console sidebar/top bar/footer, landing page, onboarding and status window show a «БЕТА» badge. `GET /api/access` and the status window show the access level, build channel and version: the default is `beta` + `public` from `package.json`; `SWEEP_CHANNEL` (environment or `%APPDATA%\SWEEP 24\.env`) overrides the desktop build-channel label (`public` / `personal`). In beta all 14 implemented capabilities are enabled, including background mode and the tray; the 3 planned capabilities (cloud monitoring, sync, official bot) are listed in the contract but stay disabled until implemented. There is no sign-in, gating or payment flow.
- **Work status («Статус работы»):** the button in the top-right corner of the console shows whether the feed is live right now and opens the status window. Section 1 runs local diagnostics — API/core and version, SQLite `PRAGMA quick_check`, data-folder write access and free space, last sweep/blocks/errors from the crawl log, Telegram configuration, active mode and the «Режим доступа и сборка» check (access level, channel, enabled/planned capabilities) — and makes no extra OLX.kz requests. «Проверить снова» repeats only these local checks; the report can be copied in one click and attached to a bug report.
- **Soft auto-update (desktop only):** section 2 of the status window checks the latest stable `vX.Y.Z` release on GitHub (once in the background after startup and on demand; no GitHub token is used). When a newer version with the exact asset `SWEEP-24-<version>-win32-x64.zip` is available, the app downloads it with progress and a cancel button, verifies its size and SHA-256 against the GitHub API `digest` and the attached `.sha256` file (and refuses the update if checksums are missing or conflict), and unpacks it safely into a staging folder next to the app (zip-slip, ADS, absolute paths, duplicates, symlinks, reserved names and size/count limits are rejected). Nothing is replaced until you press «Перезапустить и обновить»; «Позже» keeps the prepared update for the next launch. On restart a helper waits for the app to exit, moves the old program folder to a backup, puts the new one in place, launches the new `SWEEP-24.exe` and waits for confirmation (embedded server health, database `quick_check`, console window loaded). On success the backup folder and temporary DB snapshot are deleted; if the new version fails to start or confirm within the timeout, the old folder and a consistent database snapshot (taken before the switch with `VACUUM INTO`, with stale `-wal`/`-shm` cleaned) are restored and the old version is relaunched automatically. No installer and no administrator rights are needed; `%APPDATA%\SWEEP 24` (databases, searches, favourites, `.env`, logs) is never moved. If you keep your own files inside the program folder, the backup folder is kept after a successful update instead of being deleted. Read-only install folders, unsupported platforms and releases without a verified archive fall back to a manual download link on GitHub.
- **Window & links:** the app opens `/console` in its own window. External links open in the system browser only for allowlisted HTTPS hosts: `olx.kz` and its subdomains, GitHub, Telegram, and common donation hosts. Extend the list with `SWEEP_ALLOWED_EXTERNAL_HOSTS=host1,host2` in the environment or in `%APPDATA%\SWEEP 24\.env` — wildcards such as `*.example.com` and internationalized domain names are supported, and entries are normalized via URL parsing. Everything else is refused and logged. A second launch focuses the existing window instead of starting another core.
- **Local core:** the embedded server listens on `127.0.0.1` on the first free port among 8790–8792 (or any free port). The browser is not opened.
- **Background, tray and autostart (v0.7.1):** the Settings → Desktop app section has two toggles. Background mode is on by default (also when `desktop-settings.json` is missing or invalid; an explicitly saved `background: false` stays off): `×` (close) and `—` (minimize) hide the console in the system tray while the core, OLX.kz polling, query searches and the notification queue keep running. On the first hide (or a hidden `--autostart` start) the app shows a one-time hint explaining that the console keeps working; the flag is saved as `hintShown` in `desktop-settings.json` before display, and clicking the balloon reopens the window. The tray icon brings the window back (click/double-click, «Открыть пульт» item) and has an «Выход» item that fully stops the core and quits the app; explicit exit and installing an update bypass hide-to-tray and exit cleanly. If the tray icon cannot be created, closing the window behaves as before — the app quits — and Settings shows a warning. Turning background mode off brings a hidden window back on screen and removes the icon. "Start at sign-in" registers autostart (packaged builds only; on Windows with the `--autostart` argument): with background mode on it starts hidden in the tray, otherwise with the window open. Settings live in `%APPDATA%\SWEEP 24\desktop-settings.json` and never touch databases or searches; in desktop builds older than 0.7.1 the section shows a note to update.
- **The app watches the feed while the computer is on and the app is running** — with the window open or hidden in the tray. With background mode enabled `×` and `—` hide the window, and monitoring stops only when the PC is off or the app is exited explicitly (the tray «Выход» item, installing an update) or background mode is turned off and the window is closed. For 24/7 monitoring with the PC off, run the web version on a server or VPS. Internally the core and ingest lifecycle are separated (`startIngest` / `stopIngest` / `isIngestRunning` and `stopCore()` in `desktop/main.cjs`): hiding the window into the tray leaves the core untouched, while explicit quit stops the core before the process ends.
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
- `/console/watchlists` — «Мои поиски»: natural-language phone searches and arbitrary OLX text queries, per-search notification rules and the match journal;
- `/console/coverage` — 20-city coverage, 24-hour chart, Telegram channel status and crawl log;
- `/console/settings` — Telegram notifications (channel and queue, test delivery, delivery mode, discount threshold, quiet hours) and desktop background/autostart settings;
- `/console/manual` — product manual: pipeline, valuation formula, flags, query syntax, notifications and background mode, limits, diagnostics, access/build model and the core/window lifecycle boundary.

The same «Статус работы» button is available in the web console: it runs local diagnostics (including access level, build channel and version) and checks GitHub for the latest release, showing its version, notes and a GitHub link. The web version never downloads or installs updates itself, and the server exposes no install, download or restart endpoints — update the web console manually from the new release or with `git pull`, `npm ci` and `npm run build`; the `data/` folder stays in place. `GET /api/access` returns the neutral access state (`beta` by default, `public` channel, version from `package.json`); optional `channel` / `accessLevel` options of `buildApp()` and `startRadar()` are intended for embedding and tests.

Default port is **8790**. Change it with `PORT` in `.env` (for `npm run dev`, update the Vite proxy target in `vite.config.ts` too). The server binds to **`127.0.0.1`** by default. If `HOST` is set to a non-loopback address (for example `0.0.0.0`), the core logs a prominent warning: remote access is **unauthenticated by default**, so never expose the port to the internet without a reverse proxy and your own access protection.

### VPS notes

A small VPS works well for 24/7 monitoring: install Node.js 24+, clone the repo, `npm ci`, `npm run build`, set `INGEST_MODE=olx` in `.env`, run `npm start` under a process manager (systemd, pm2, etc.) and put nginx/Caddy with TLS and authentication in front if you need remote access. Keep `HOST=127.0.0.1` when a reverse proxy runs on the same host. The database is a single SQLite file: `SWEEP_DB` (default `./data/sweep.db`) for live mode and `SWEEP_DEMO_DB` (default `./data/sweep-demo.db`) for demo mode. If `SWEEP_DB` is set explicitly, it applies to both modes unless `SWEEP_DEMO_DB` is also set.

### Development

```bash
npm run dev
```

Starts the API/simulator on `127.0.0.1:8790` and Vite on `http://localhost:5173` with an `/api` proxy to `8790`.

```bash
npm test        # 403 tests in 32 files (domain, ingest, API, Telegram integration, query watch, runtime, notifications, scripts, capabilities/diagnostics/updates, desktop updater and PowerShell helper)
npm run inspect # summary of the demo database (SWEEP_DEMO_DB or data/sweep-demo.db); add -- --db <path> for another file
```

## How it works

```
source (OLX JSON API | demo) → promo & freshness filter → dedupe → normalization → searches → valuation → risks → alert
```

1. **Ingest.** The source adapter returns raw cards: `OlxKzAdapter` polls the public JSON feed of the "Mobile phones" category (25 s interval) and runs text queries without `category_id` for searches without a recognized phone model (every `OLX_QUERY_MS`, 5 min by default, with a silent startup backfill and several result pages per pass); the demo generator runs locally.
2. **Dedupe.** Repeats never create a new row: the key is `(source, external_id)`, where `external_id` is the OLX listing id.
3. **Normalization.** For phone lots, model, storage, RAM, city, district, condition, battery health, bundle and damage hints are extracted from the title, description and OLX parameters. For arbitrary query offers phone attribute extraction is skipped: the OLX category is kept and model, brand, storage and RAM stay empty.
4. **Query parsing.** Natural language → model(s), storage, price range, city, "no defects", keywords; phrases without a phone model (e.g. «ноутбук», «playstation 5») become keyword queries for the arbitrary-goods path.
5. **Valuation.** Phone lots use prior + comparables, adjustments, range, confidence and step-by-step explanation. Generic non-phone query lots are checked locally against price/city/condition/keywords and receive `unknown` / «БЕЗ ОЦЕНКИ» with no numeric estimate, range or discount.
6. **Risks.** `too_cheap`, `prepay`, `no_photo`, `new_seller`, `damage_text`, `no_model`.
7. **Alert.** A row in `alerts` and a highlight in the feed; when Telegram is configured and external notifications are enabled, a genuinely new match is enqueued into `notifications`, from where the dispatcher delivers it instantly or as a digest taking priority, quiet hours and retries into account. Startup backfill, search-creation checks and alerts for an existing lot newly matching a search stay in-app only.

### Valuation, verdicts and risks

Valuation is probabilistic and intentionally explainable:

- **Prior** — table price for the model, storage, condition and city (regional factor). It is used only when there are no valid OLX comparables yet.
- **Comparables** — similar listings from the database over the last 24 hours. Each is normalized to "good condition in Almaty" and to the target storage using model prior ratios; outliers outside 0.55–1.5× of the prior are dropped. When the target storage is known and at least 3 comparables have exactly that storage, only they are used. Listings with unspecified storage never count toward that threshold and join the fallback pool only when fewer than 3 same-storage comparables exist (together with other-storage comparables after normalization).
- With **at least one** valid OLX comparable: `OLX average = mean(normalized comparables) × target adjustments`; `market = 0.8 × OLX average`, and the market range is `0.6 × OLX average` … `1.0 × OLX average`. Without valid comparables the prior is adjusted instead.
- Adjustments: battery ≥ 90% gives +1.5%, battery < 80% gives −4%, full bundle gives +1.5%.
- Market range with comparables is 60–100% of the adjusted OLX average; the prior fallback keeps its symmetric spread. Values are rounded to 1,000 ₸.
- The **0–100 score** grows with discount and catch freshness (listing age at detection), accounts for confidence, condition and urgency; risk flags lower it.

| Verdict | Condition |
|---|---|
| `deal` · DEAL | discount to market ≥ +14%; no high-severity flags and no medium `too_cheap` (medium `no_photo`, `new_seller` and `damage_text` do not block a deal) |
| `fair` · FAIR | discount in −8% … +14% |
| `overpriced` · OVERPRICED | price is more than 8% above market |
| `suspicious` · CHECK | a high-severity flag (e.g. `prepay` or a too-generous discount), or medium `too_cheap`; score capped at 32 |
| `unknown` · NO ESTIMATE | model not recognized (phone) or non-phone goods from an arbitrary query — no numeric estimate, range or discount is produced |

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
- `ноутбук ASUS Vivobook 16 до 250к`
- `playstation 5`

What the parser (`server/domain/normalize.ts`) understands:

- **Typos and slang:** "айфон", "пм" → Pro Max, "редми ноут", "поко", QWERTY/ЙЦУКЕН layout mix-ups and fuzzy token matching.
- **Storage:** `256`, `128 ГБ`, `8/256`.
- **Budget:** `до 250к`, `до 250 000`, `от 100 до 200к`, `200-250к` (`к` = thousands).
- **City:** names, cases and aliases, e.g. "Шымкент", "чимкент", "Алматы", "Астана", "Усть-Каменогорск", "УСК".
- **Condition:** "не битый", "без дефектов", "не вскрывался" → `excludeDamaged` (drops damaged lots).
- **Keywords:** other meaningful words (e.g. "чек", "комплект") are required in the text with word-form awareness.
- **Several models:** "pixel 8 8a" → Pixel 8 and Pixel 8a in one search.
- **Arbitrary goods:** when the query contains no recognized phone model (and no phone-only model number is misread from laptop names such as "Vivobook 16"), the search runs as an OLX text query. Keywords, budget, city, condition exclusions and numeric storage filters are still applied locally; non-phone lots skip phone attribute extraction and get an honest `unknown` / «БЕЗ ОЦЕНКИ» verdict.

`POST /api/parse` returns the structure and tokens for preview. `POST /api/watchlists` saves a search and returns it with `matched`: for a search without a recognized phone model the runtime immediately runs an OLX query check that pages through up to 20 additional pages within the 8-second budget (`queue: false`; errors or timeouts keep the search, save any partial results and return `matched: 0`), storing the unfinished deep-scan cursor for the background loop, which continues every `OLX_QUERY_MS` (5 min by default, silent startup backfill, then `queue: true` so only genuinely new lots can reach Telegram). Phone searches with a model keep using the category feed's 24-hour retro-check and return `matched: 0` from the immediate hook. A search has an optional name (`name`, up to 80 characters; in the create form the «НАЗВАНИЕ ПОИСКА» field sits above «КЛЮЧЕВЫЕ СЛОВА»); a blank name falls back to the query text, and `PATCH` can rename a search or reset the name. Limits: query length 3–240 characters, up to 40 searches; a query with no model, storage or keywords is rejected as not meaningful.

## API

All responses are JSON; errors are `{ "error": "..." }`. HTML responses carry a strict Content-Security-Policy header; all responses send `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY` and `Referrer-Policy: no-referrer`.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/health` | server health and ingest mode (`olx` or `demo`) |
| GET | `/api/access` | neutral access state: level (`beta` / `free` / `pro`), label, channel, version and the 17-capability list (`enabled` only for implemented capabilities) |
| GET | `/api/meta` | cities, models, verdict and confidence labels |
| GET | `/api/stats` | 24-hour summary, best deal, hourly activity, Telegram state (`telegram` — channel active, `telegramConfigured` — bot configured, `notificationsPending` — queued rows) |
| GET | `/api/listings` | feed: `q`, `verdict`, `city`, `model`, `minDiscount`, `minPrice`, `maxPrice`, `sort`, `favorite=1`, `alerted=1`, `status`, `watchlistId` (only lots alerted by that search; invalid values return `400`), `limit`, `offset`; each item includes `category`, `refreshedAt`, `discoveryLatencyMs` and `discoveryKind` |
| GET | `/api/listings/:id` | full listing detail, including `category` |
| PATCH | `/api/listings/:id` | `{ favorite?: boolean, status?: "new" \| "contacted" \| "bought" \| "declined" }` |
| POST | `/api/parse` | `{ query }` → parsed query and tokens |
| GET | `/api/watchlists` | list saved searches (including `name`, `notify` and `minDiscountPct`) |
| POST | `/api/watchlists` | `{ query, name?, notify?, minDiscountPct? }` → create a search, run its initial check and return `{ ...watchlist, matched }`. `name` is an optional display name (up to 80 characters, whitespace collapsed; blank falls back to `query`). Phone searches run the 24-hour retro-check (`queue: false`); model-less query searches immediately check OLX (`queue: false`, paging through up to 20 additional pages within the 8 s budget) and return the number of `matched` lots. Neither initial check enqueues external notifications; errors/timeouts there never fail creation (`matched: 0`) |
| PATCH | `/api/watchlists/:id` | partial update: `{ name?, active?, notify?, minDiscountPct? }` — rename (`null` or a blank string resets to showing `query`), pause/resume, per-search external notifications and local discount threshold (`null` — no separate threshold); an empty object is rejected |
| DELETE | `/api/watchlists/:id` | delete a search |
| GET | `/api/notifications` | notification settings and channel status: `configured`, `enabled`, `mode`, `quietNow`, `pending`, `sent24h`, `failed24h`, `lastSentAt`, `nextAttemptAt`, `lastError` |
| PATCH | `/api/notifications/settings` | partially update settings: `{ enabled?, mode?, digestMinutes?, minDiscountPct?, quietHours?: { enabled?, start?, end? } }`; validation errors return `400` with the updated state in the body |
| GET | `/api/telegram/status` | connection state without creating a pairing link |
| POST, PATCH, DELETE, GET | `/api/telegram/*` | local only: setup, pairing, disconnect, Mini App URL, export, preview and import |
| POST | `/api/notifications/test` | test delivery to Telegram (empty body or `{}`): `409` without Telegram, `429` on a repeat within 30 s, `502` on a Telegram failure |
| GET | `/api/alerts` | latest alerts (`?limit=24`) |
| GET | `/api/coverage` | sweep summary, 20 cities, recent crawl log and Telegram state (`telegram`, `telegramConfigured`, `notificationsPending`) |
| GET | `/api/diagnostics` | local self-diagnostics for the «Статус работы» window: checks (including `access`: level, channel, version, enabled/planned counts), verdict, `channel` / `access` fields and text report (no extra OLX.kz requests) |
| GET | `/api/updates` | latest stable GitHub release check for the web version (`?refresh=1` bypasses the 30 min cache no more than once per 10 s); reports availability only, never installs anything |
| POST | `/api/demo/tick` | `{ count?: 1..3 }` — extra synthetic tick; returns `409` in live mode |

Desktop updates are driven only through the narrow preload bridge (`window.sweepDesktop.updates`) and IPC in `desktop/main.cjs`; they are not reachable over HTTP. The same bridge exposes `window.sweepDesktop.preferences` with read and update calls for two boolean settings — `background` and `autostart`; the IPC handler verifies the sender (main window, top frame, origin and `/console` path) and rejects any other fields or types. Background mode defaults to on when `desktop-settings.json` is missing or invalid; `background: false` is persisted and respected. The main process also stores the internal one-time `hintShown` flag in that file, but it is not writable through IPC.

## Demo mode

- In the desktop app, demo mode is enabled by `INGEST_MODE=demo` in `%APPDATA%\SWEEP 24\.env` and uses the separate `sweep-demo.db`. In the web version it is the default (`INGEST_MODE=demo`).
- `npm run seed` rebuilds the demo database (`data/sweep-demo.db` by default) into a deterministic snapshot: **180 listings, 8 searches, 15 alerts**, including clear examples of deals, bait and overpriced lots. To reset the demo snapshot in a database that already contains live OLX rows, pass `--force` (`npm run seed -- --force --db data/sweep.db`); without it the script refuses and exits non-zero.
- The simulator (`server/ingest/simulator.ts`) adds 0–2 synthetic lots every `DEMO_TICK_MS` (default 4,000 ms), writes a crawl-log record every 4 ticks (occasionally `blocked`, to demonstrate 403 handling), prunes lots older than 48 hours every 120 ticks and keeps the database under ~4,000 rows.
- Demo listings are labeled as demo/synthetic in the UI; external links on demo lots are not clickable (an OLX link appears only for rows with source `olx`).
- No requests to olx.kz are made in demo mode.

## Live OLX.kz mode

The adapter lives in `server/ingest/olx.ts`. It is on by default in the desktop app; enable it in the web version with `INGEST_MODE=olx`:

- **Source:** public JSON feed `https://www.olx.kz/api/v1/offers/?offset=0&limit=50&category_id=85` (category "Mobile phones", all of Kazakhstan). Settings: `OLX_API_URL`, `OLX_CATEGORY_ID`, `OLX_LIMIT` (up to 50). Saved searches without a recognized phone model additionally run OLX text queries at the same base endpoint with `?offset=0&limit=50&query=<keywords>` and **no** `category_id`, so arbitrary goods (laptops, consoles and more) are covered too. Query checks run sequentially every `OLX_QUERY_MS` (default 300,000 ms / 5 min) with a per-watchlist silent startup backfill (`queue: false`) that finishes independently for each search; each pass reads the first page plus up to four additional pages (250 ms apart), stores the next deep-scan offset in the database so restarts continue from it, and treats a full page without `links.next` as having more results; backfilled and newly created searches use `queue: true` for genuinely new lots, a failing search does not starve the rest, local exponential backoff is capped at 15 minutes, and an OLX `Retry-After` header is respected as a minimum pause.
- **Promo is dropped:** organic listings are selected via `metadata.source.organic`, so paid promo inserts never enter the feed.
- **Fresh posts only (phone feed):** for the category feed, listings with `created_time` older than `OLX_MAX_AGE_HOURS` (default 24 h) are skipped. The OLX feed is ordered by bump time (`last_refresh_time`), so old bumped listings are skipped as `stale` instead of being treated as new. Query-mode searches do not apply this age cutoff: older relevant offers are allowed, matched locally (price/city/condition/keywords/numeric filters) before insertion, and stored as generic category-tagged lots with empty phone attributes and `unknown` / «БЕЗ ОЦЕНКИ» valuation.
- **KZT price only:** listings without a price (barter, "negotiable" with zero) or in another currency are skipped; the price comes from the `price` parameter.
- **Pacing and first run:** a sequential loop with `OLX_POLL_MS` = 25,000 ms (minimum 10,000 ms). The first phone sweep after each app start requests up to two pages (offset 0 and 50, 1.2 s pause) to catch fresh lots that moved past the first page; subsequent sweeps request one page every ~25 s. Dedupe by `(source='olx', external_id)` prevents duplicates in both modes; an existing OLX lot that newly matches a created/active search still gets an in-app alert without Telegram enqueue (`queue: false`). Pages are processed independently: if the second page fails, lots from the first page are still saved, the sweep is logged as `error`/`blocked` with a partial note, and the two-page backfill is attempted again on the next sweep.
- **403/429 and errors:** on 403/429 an `OlxBlockedError` is raised, a `blocked` crawl record is written and the loop backs off using `Retry-After` when present or exponential backoff up to 15 minutes. Network errors back off up to 5 minutes. CAPTCHAs are never solved or bypassed; the loop returns to the normal interval after the next successful sweep.
- **Networking in the desktop app:** requests use `electron net.fetch` (Chromium network stack), the same stack a browser page uses. On some networks Node's `fetch` receives HTTP 403 from OLX while Electron's `net.fetch` receives HTTP 200.
- **Geography:** city comes from `location.city.name` (or region / "Казахстан" if missing) and is stored exactly as OLX reports it, including small towns; district comes from `location.district.name` when it is meaningful (not a number, at most 60 characters). The coverage table lists the 20 ontology cities; in live mode every city's last-sweep time is the last successful nationwide sweep.
- **What OLX API does not provide:** seller rating and listing count. For a live lot the inspector says "рейтинг не передаётся OLX" instead of a rating and hides the listings counter; the "NEW" badge is based on account registration date (`user.created`, younger than 30 days).
- **Latency:** a lot has two different timings. "Age" (`latencyMs`) is how old the listing was from `created_time` until detection; it feeds the freshness score and is labelled «Возраст на момент обнаружения» in the inspector. "After OLX refresh" (`discoveryLatencyMs`) is the time from `last_refresh_time` (the listing bump on OLX) until detection by an ordinary category poll; this is the measurement averaged in `/api/stats` and `/api/coverage` and shown in Coverage. The averages exclude the startup two-page backfill (`backfill`), arbitrary query-search lots (`query`) and legacy rows without a measurement; when no usable samples exist, average and p95 are `null` and rendered as `—`. A large value like 800 s on a fresh lot is its age from publication, not poll delay: the feed is polled every 25 s, but when a listing appears in the OLX feed is up to OLX (moderation/bumps). The first successful sweep after launch requests up to two pages; this is not a complete 24-hour backfill.
- **Retention:** live lots older than 14 days (not favorited and still `new`) are deleted together with their alerts. Crawl-log records older than 7 days are pruned automatically when sweeps are recorded. The 40-search limit and phone-feed 24-hour retro-check work the same as in demo mode; arbitrary query searches keep older matching offers (no 24-hour age cutoff) and their startup/creation checks alert in-app only. A generic lot first found by an arbitrary query is enriched in place if the phone feed later sees the same OLX id (phone attributes, valuation and phone-search alerts; id, favorite, status, existing alerts and queued notifications are preserved). Previously seen OLX ids are kept in `olx_seen_offers`, so lots deleted by retention are not reinserted or re-notified when the same active offer reappears.
- **No automatic messages to sellers:** the console only shows the lot and the estimate; you make the call or send the message yourself.
- **New sources** (Avito, Kolesa, etc.) plug in as another adapter that feeds raw cards into the same pipeline.

## Telegram notifications

**Desktop setup.** In Telegram, open the autonomous bot @sweep24_kz_bot via https://t.me/sweep24_kz_bot — the link is all you need, with no token or @BotFather. To receive notifications about your searches from the local console, open «Настройки» → «Telegram» → «Зайти» and connect a personal bot once: create it with @BotFather using `/newbot`, enter its token once in SWEEP and choose «Сохранить и зайти». Press Start in the chat within ten minutes. Keep the single-use link private. Wait for «Подключено» and use «Проверить связь» to send a test. No `.env` file or manual chat ID is needed. The wizard walks through the steps, explains link expiry, issues a new link without re-entering the token and shows a reminder on getting notifications on the phone. The Mini App is optional: it needs a public HTTPS address, while the bot and notifications work without it.

Electron encrypts the token with safeStorage before writing it to SQLite. The standalone server uses AES-256-GCM with a 32-byte key from `SWEEP_SECRET_KEY` or a generated `data/.secret.key` (override path with `SWEEP_SECRET_KEY_FILE`, file mode 0600). Disconnect unlinks the chat and skips pending messages. Removing the configuration also deletes the stored token. Monitoring continues in the tray; local monitoring and the bot stop when the PC is off. Chat commands: `/help`, `/status`, `/searches`, `/alerts`, `/favorites`, `/settings`, `/pause`, `/resume`.

**Transfer.** Download `sweep-transfer-v1.json` under «Перенос данных» or via `/export`. In the same mode (demo or OLX), upload up to 1 MiB, review the preview and confirm. Duplicate searches are skipped, notification settings are replaced and favorites and statuses are applied to known listings. The file omits credentials but can contain private searches.

**Mini App.** Under «Мини-приложение», enter a public HTTPS URL for this console without query parameters (tunnel or VPS reverse proxy). Before publishing, set `SWEEP_REQUIRE_AUTH=1`, preserve the public Host, set forwarding headers and verify that anonymous remote API requests return 401. Keep the origin port private. Send `/app` to the bot and tap «Открыть пульт». Reopen after five minutes to renew signed launch data. Connection administration is local only. Close public access before clearing the URL.

How it works:

- **Queue in SQLite.** When a new lot matches at least one active search (`matchAndAlert` in `server/domain/alerts.ts`), the in-app alert is created immediately and a row is inserted into the `notifications` table for Telegram — one per lot (`dedupe_key = listing.id`). If the same lot later matches another search while the row is still pending, the watchlist list is merged and the priority is raised (never lowered). Delivered rows are never sent again. The retro-check when a phone search is created, the immediate query-search check (`POST /api/watchlists`), startup query backfill, alerts for existing lots newly matching a search, the demo snapshot and `silent` sweeps do not enqueue anything.
- **Per-search rules.** Each search card has a "Notify" toggle (`notify`) and a local discount threshold (`minDiscountPct`). The global threshold from Settings is checked first; the local threshold is an additional one (`null` — no separate local threshold). Suspicious lots (`suspicious`) bypass both thresholds: that is a risk, not a deal. A lot without a discount does not pass when a threshold is set.
- **Priorities.** Priority 1 — suspicious lots, discount ≥ 20% or score ≥ 80; priority 2 — discount ≥ 10%; everything else — priority 3. Higher priority is sent and included in a digest first.
- **Delivery modes.** "Instant" (`instant`) — one message per signal, at most three per dispatcher tick (a tick is 30 s) to avoid a storm after quiet hours. "Digest" (`digest`) — one message every 15–1440 minutes (default 60), up to 10 signals per message; if more are waiting, the message states how many remain and the rest go into the next issue.
- **Quiet hours.** Nothing is sent during the configured local-time interval (default 23:00–08:00, disabled). When the end is earlier than the start, the interval crosses midnight. Once quiet hours end the queue drains automatically; start and end must not be equal.
- **Retries.** Up to 5 attempts. After a failed attempt the pause is 1, 5, 15 and 60 minutes (after the fifth failure the row becomes `failed`), but never shorter than Telegram's `Retry-After` (capped at 15 minutes). HTTP 429, 5xx, network errors and timeouts (8 s) are retried; other 4xx are permanent errors without retries. In instant mode a retryable error breaks the current tick so Telegram is not hammered.
- **Retention and expiry.** Pending rows older than 24 hours become `skipped` ("stale"); sent rows are kept for 14 days, errors for 30 days, skipped for 7 days. The queue survives restarts: the dispatcher starts after `app.listen` and picks up what is waiting, and on core shutdown it stops first before the database is closed. When old lots are pruned, their pending queue rows are deleted.
- **Switch and settings.** If "External notifications" is turned off in Settings, new external notifications are not queued while existing ones keep waiting; in-app alerts keep appearing. Settings (`enabled`, `mode`, `digestMinutes`, `minDiscountPct`, `quietHours`) live in the database `meta` table and survive demo snapshot resets; the shared channel and queue status is used in `/api/stats`, `/api/coverage`, diagnostics, Coverage and the sidebar.
- **Test delivery.** The "Send test" button in Settings sends a message without listing data or secrets at most once per 30 seconds (an earlier repeat returns `429`).
- **Message content.** City, title, price, discount to market, score and a link; digests use compact lines. The link is included only for canonical `https://*.olx.kz` URLs; the bot token is redacted in logs. No automatic messages are sent to sellers.

In demo mode Telegram is **disabled by default**, so synthetic lots never reach real chats. For testing set `TELEGRAM_ALLOW_DEMO=1` (or `true`): queued rows then get a `DEMO` prefix and omit the listing link.

## Configuration

Copy `.env.example` to `.env`; the core reads the file on start and variables already present in the environment take precedence. In the web version `.env` lives in the project root; in the desktop app — in `%APPDATA%\SWEEP 24\.env`. The desktop app loads its `.env` before building the external-link allowlist, so `SWEEP_ALLOWED_EXTERNAL_HOSTS` works from `.env` as well. `SWEEP_USER_DATA` is the exception: set it in the environment before launch, because it determines the data directory (and thus where `.env` is read from).

| Variable | Default | Description |
|---|---|---|
| `PORT` | `8790` | API and web UI port; the desktop app tries 8790–8792, then any free port |
| `HOST` | `127.0.0.1` | listen address; a non-loopback address logs a security warning (remote access is open by default) |
| `INGEST_MODE` | `demo` (web) / `olx` (desktop) | `olx` — live OLX.kz feed; `demo` — synthetic stream |
| `DEMO_TICK_MS` | `4000` | demo tick interval in ms (minimum 1500) |
| `SWEEP_DB` | `./data/sweep.db` | live SQLite file for the web version; an explicit value is used for both modes unless `SWEEP_DEMO_DB` is set. Desktop uses `%APPDATA%\SWEEP 24\sweep.db` and `sweep-demo.db` |
| `SWEEP_DEMO_DB` | `./data/sweep-demo.db` | demo-mode SQLite file for the web version; desktop uses `%APPDATA%\SWEEP 24\sweep-demo.db` |
| `OLX_API_URL` | `https://www.olx.kz/api/v1/offers/` | public OLX JSON feed endpoint |
| `OLX_CATEGORY_ID` | `85` | OLX category ("Mobile phones") |
| `OLX_LIMIT` | `50` | feed page size (1–50) |
| `OLX_POLL_MS` | `25000` | OLX phone-feed poll interval in ms (minimum 10,000) |
| `OLX_QUERY_MS` | `300000` | interval in ms between arbitrary OLX text-query checks for searches without a recognized phone model (minimum 100) |
| `OLX_MAX_AGE_HOURS` | `24` | maximum `created_time` age for fresh lots in the phone category feed, hours (query-mode searches allow older offers) |
| `SWEEP_REQUIRE_AUTH` | off | `1` requires Telegram authentication for remote API access even without a Mini App URL |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | — | legacy compatibility: enable the notification queue and Telegram delivery; delivery mode, quiet hours and discount threshold are set in console Settings |
| `TELEGRAM_ALLOW_DEMO` | off | `1` or `true` allows Telegram delivery in demo mode (`DEMO` prefix, no link) |
| `SWEEP_SECRET_KEY`, `SWEEP_SECRET_KEY_FILE` | generated `data/.secret.key` | standalone server only: 32-byte AES-256-GCM key for the personal bot token (hex or base64), or a path to the key file |
| `SWEEP_USER_DATA` | — | desktop only: override the data directory; must be set in the environment before launch |
| `SWEEP_ALLOWED_EXTERNAL_HOSTS` | — | desktop only: extra comma-separated HTTPS hosts (or `*.example.com` wildcards; IDN supported) allowed to open in the system browser; may be set in `.env` or the environment |
| `VITE_DONATE_URL` | repo URL | build-time link for the "Support the project" button on the landing page |

## Testing

`npm test` runs **403 tests in 32 files** with Vitest (no network access, no live OLX):

- `shared/notifications.test.ts` (10) — defaults and limits of notification settings, validation of partial patches (including a `null` threshold, digest range, `HH:MM`, rejection of equal quiet-hour start and end, notification filter `all`/`deals`, price range from/to and reset to `null`), resilient parsing of corrupted settings, quiet hours and midnight crossing, `nextQuietEnd`, the discount threshold with the `suspicious` bypass, the deals-only filter and inclusive price range, priorities 1–3.
- `server/domain/normalize.test.ts` (20) — typos, slang, "пм" = Pro Max, storage, price ranges (including mixed grouped/plain formats with an explicit currency and recognized model numbers), RAM/storage pairs (`8gb/128gb`, `8/256`), exclusion of model spans (`Samsung S24+ 256GB`, `iPhone 16/256`) and RAM-labelled capacities (`16 ГБ ОЗУ 256 ГБ`), multiple models, keywords, attribute extraction, `5G` vs GB, damage-text edge cases, Damerau–Levenshtein distance, preserved meaningful numbers for model-less queries (`playstation 5`, `Vivobook 16`), and non-phone context/Apple-brand checks preventing notebook numbers and MacBook/iPad/Watch/AirPods phrases from being parsed as iPhone models.
- `server/domain/matcher.test.ts` (10) — matching by model/storage/price/city, dropping damaged lots for "не битый", keyword word forms, numeric keyword exactness including glued spelling (`playstation5` vs PlayStation 4), multiple models per search, joined model names, RAM/storage pairs in saved searches, and generic modelless lots matched by keywords/price/city/condition plus attached storage tokens (`16GB`, `16ГБ`, `1 ТБ`, without false positives on model numbers or wrong capacities).
- `server/domain/valuation.test.ts` (12) — city/condition prior, discount and explanation, 80% of the average OLX comparable with a 60–100% range, at least one comparable replacing the prior, comparable normalization and storage isolation when at least three exact comparables exist (unspecified storage is used only in the fallback pool), `suspicious` for a too-generous discount from a new seller, battery and `overpriced`, `unknown`/`none` without a model, negation-aware risk detection including coordinated nouns, refusal verbs, word boundaries («Мне нужна предоплата», «Без предоплаты не отправляю») and first-person refusals («Не требую предоплату»).
- `server/domain/telegram.test.ts` (9) — demo delivery off by default and opt-in `TELEGRAM_ALLOW_DEMO`, `DEMO` prefix and no link, URL canonicalization/escaping, 429 retry and delivery error logging.
- `server/domain/seed.test.ts` (23) — starter watchlists are seeded once, demo Telegram isolation (with `TELEGRAM_ALLOW_DEMO=1` the alert is enqueued with a `DEMO` prefix and no link instead of being sent straight from the tick), database-mode marker and reset guard (live/unclassified data is preserved unless `--force`), source-scoped simulator/pruning on a shared database, transactional demo-write guards for `tickOnce`/demo `recordSweep`/`pruneListings` and the complete unclassified-database sequence, source-filtered comparables, nested savepoint rollback, permanent simulator stop when the database changes owner, simulator refusal on live data, crawl-run retention (7 days) and database indexes.
- `server/ingest/olx.test.ts` (45) — price parsing, promo/freshness filtering, malformed response envelopes, empty organic results, RAM/storage pair extraction and model/RAM false positives (`S24+`, `iPhone 16/256`, `ОЗУ`), partial-page polling, backoff and option defaults, discovery-latency calculation (`validRefreshedAt`/`computeDiscoveryLatencyMs`, `discovery_kind` `category`/`backfill`/`query`, future or missing `last_refresh_time` → `null`), per-page received timestamps (`receivedAt`) and preservation of first detection and diagnostics when the phone feed enriches a generic lot, plus arbitrary query mode: `buildQueryUrl` with `query`/`offset`/`limit` and no `category_id` (even when present in a configured `OLX_API_URL`), older offers allowed with null phone attributes and OLX category extraction, strict explicit `active` status and `KZT` currency validation, `fetchQueryListings` parsing, seen-history protection against resurrecting deleted lots, and transactional phone-feed enrichment of generic lots (preserving id/favorite/status/alerts, merging pending notifications and never duplicating sent ones).
- `server/scripts/seed.test.ts` (4) — seed CLI writes to the demo database by default, refuses to reset an unclassified or live-marked database without `--force`, and allows repeat demo seeding.
- `server/services/queries.test.ts` (18) — feed search: "айфон" → iPhone case-insensitively, city typos and joined words, `%`/`_` escaping, resilience to bad `limit`/`offset`, feed filters (including `minPrice` alone and combined with `maxPrice`, and inverted ranges), watchlist retro-check isolation, coverage mode filtering (including source-scoped deals, hourly activity and latency), rolling hourly buckets for non-hour-aligned `now`, nullable `okRatePct`, search names (normalization and validation, creation with/without a name, reset to `query`, name in the search list, listing detail and alerts) and discovery-latency statistics/diagnostics (separate `latencyMs` and `discoveryLatencyMs`, exclusion of query/backfill/legacy and negative or null measurements, `null` instead of zero when there are no samples).
- `server/app.test.ts` (22) — Fastify `inject` integration tests in demo mode on an in-memory database: health/headers, meta, stats (including the usable latency sample count), listing pagination/filters/sorting/`alerted` (including `minPrice` alone and with `maxPrice` and `400` for invalid values), detail and 404 (including `matchedWatchlists[].name`), CRM PATCH validation, parse validation, watchlists CRUD and validation (including names: creation, rename, reset, `400` for too long or non-string values), alerts (`watchlistName`), coverage, demo tick and its 1..3 clamp, `409` for `/api/demo/tick` on disabled/unclassified/live databases, plus `olx`-mode behavior (empty stats, `409` on `/api/demo/tick`).
- `server/app.query.test.ts` (6) — `GET /api/listings` `watchlistId` filtering and validation (including empty/invalid values → `400`), `category` in listing DTOs, `currentMatches` vs lifetime `matchesTotal`, `POST /api/watchlists` for query searches returning `matched` from the runtime check hook with refreshed counts even on hook failure/timeout while still creating the search with `matched: 0`, and the name in the response, and model-based phone searches skipping the query hook.
- `server/services/queryWatch.test.ts` (20) — query-mode check lifecycle: `isQueryWatchlist`, saving only relevant older offers as generic lots with null phone attributes and dedupe `(source='olx', external_id)`, local price/city/keyword/numeric matching (including numeric query terms and wrong-variant rejection), an existing lot newly matching a search getting an in-app alert without Telegram queue, `queue:false` on backfill vs `queue:true` on periodic passes, active-only sequential batches, per-search failure isolation (status `error` without stopping the remaining searches), OLX blocking returning `status: "blocked"` with `retryAfterMs`, seen-history retention across deleted listings, per-watchlist startup backfill recovery with new searches in periodic mode, long `Retry-After` respected as a minimum pause, multi-page deep scanning per check with dedupe and cursor continuation, `deadline` stopping new pages (including during the pause between pages), treating a full page without `links.next` as more results, persisting deep-scan cursors in SQLite with corrupt-data tolerance and continuing from the stored offset after a loop restart, query-lot attributes (`discoveryKind: "query"`, `discoveryLatencyMs: null`, `refreshedAt` from `last_refresh_time`, future `last_refresh_time` → `null`) in the database and detail DTO, and clean loop stop.
- `server/runtime.test.ts` (21) — loopback/IPv6 host handling, `.env` loading rules, embedded server startup with a demo database, database-mode detection/marker and live→demo refusal on a shared database, legacy demo backfill (including removal of orphaned notification queue rows while live rows survive), transactional OLX initialization with rollback, demo→OLX match-counter migration and an idempotent OLX restart, concurrent simulator stop on a shared file, static `index.html` with CSP and SPA fallbacks, API 404/405, OLX loop partial backfill/backoff, clean shutdown, separated ingest lifecycle: `stopIngest()` keeps API/database alive while `startIngest()` resumes both demo and OLX pipelines, disabled demo ingest is a no-op, `close()` is idempotent, channel/access propagate to `/api/access` and diagnostics, a failed ingest start closes the core and releases the port and database, and the immediate create-search check reading multiple OLX pages and leaving no deep-scan cursor behind.
- `server/runtime.notifications.test.ts` (1) — the notification dispatcher starts with the core after `app.listen` and picks up a pending row from the database, marking it `sent`.
- `server/services/notifications.test.ts` (18) — migration of old databases (`notify`/`min_discount_pct`/`name` and `phone_processed_at`/`refreshed_at`/`discovery_latency_ms`/`discovery_kind` columns, preserving the legacy lot and idempotency), notification meta keys in `inspectDatabase`, keeping settings and clearing the queue on `seedDemo`, settings patch and validation, channel status (quiet hours, counters, last error), no enqueue without Telegram/with the channel disabled, one-lot-one-row dedupe with watchlist merging and priority raising, `notify=false` and global/local thresholds with the `suspicious` bypass, enqueue from `matchAndAlert` only with `queue: true`, instant delivery by priority limited to 3 per tick, retryable and permanent errors (pauses, `Retry-After`, 5 attempts → `failed`), quiet hours and disabled channel, digest (up to 10 signals, interval, remaining queue, retry on error), retention (`pending` 24 h → `skipped`, TTL for `sent`/`failed`/`skipped`) and test delivery (`409`, `200`, 30 s pause, `502` without the token in the text).
- `server/services/capabilities.test.ts` (7) — neutral capability contract: 17 unique IDs (14 implemented + 3 planned: cloud monitoring, sync, official bot), `parseAccessLevel` normalization/rejection, channel labels, `beta`/`free`/`pro` policy where only implemented capabilities are enabled (planned ones stay disabled even in `pro`, and `desktop.background` is now implemented and enabled), package-backed defaults, explicit overrides, and `isCapabilityEnabled`.
- `server/services/diagnostics.test.ts` (9) — diagnostics checks for a fresh demo core, OLX mode before/after the first sweep grace period, `blocked`/`error`/stale crawl runs, Telegram configuration and `TELEGRAM_ALLOW_DEMO` through the shared channel status (including a configured but disabled channel), data-folder write access and file database size, corrupted `quick_check` handling and crawl-log read failures; report formatting, including the `access` check, channel/access DTO fields and report lines, and explicit `pro`/`personal`/version overrides.
- `server/services/updates.test.ts` (18) — strict stable `vX.Y.Z` version parsing and comparison, release asset URL allowlist, normalization of drafts/prereleases/foreign assets/invalid digests, HTTP 404/403/429/5xx and timeout errors, web update checker caching (30 min TTL, 10 s forced refresh gap, error TTL, request coalescing); web status never allows installation.
- `server/app.status.test.ts` (8) — `GET /api/diagnostics`, `GET /api/access` and `GET /api/updates` integration tests: payload, default public beta access state (14 enabled capabilities out of 17) and explicit access/channel/version overrides, caching, `refresh` validation (`400` on invalid values), GitHub error handling without `500`, and absence of any install/download/apply HTTP endpoints (including `/api/access`).
- `server/app.notifications.test.ts` (5) — Fastify integration tests: `GET /api/notifications` (defaults and status without Telegram), `PATCH /api/notifications/settings` (validation and persistence), `POST /api/notifications/test` (`409` without Telegram, `200` with delivery, `429` on a repeat within 30 s), `POST`/`PATCH /api/watchlists` with `notify` and `minDiscountPct` (including validation and an empty patch), and the shared channel status in `/api/stats`, `/api/coverage` and `/api/diagnostics`.
- `src/lib/format.test.ts` (1) — duration formatting (`formatDurationMs`: seconds, minutes, hours, days and a dash for `null`/negative/non-finite values).
- `src/lib/priceFilter.test.ts` (2) — price input normalization (digits only, at most 15 digits) and conversion to a query parameter (`priceParam`: an empty string disables the filter, a non-numeric value is ignored).
- `src/lib/telegramFeedback.test.ts` (15) — Telegram connection phases (empty, waiting, link expiry at the exact boundary, no false "expired" after successful linking, compatibility mode), safe error messages for `configure`/`link`/`polling`/`test`/`mini` (including 401/409/429, network and decryption) and no secrets in user-facing texts.
- `src/components/TelegramConnect.test.ts` (6) — static render of the initial screen with the «Зайти» button and the autonomous @sweep24_kz_bot link, waiting timer, post-connection reminder, and restrictions for the Mini App, remote web console and compatibility mode.
- `server/app.telegram.test.ts` (18) — bot setup (token validation, missing secure storage, `getMe` 401 and network error, no token in DTO), one-time pairing (10-minute TTL, re-linking invalidates the previous code, expired and reused code, another owner), disconnect, HTTPS Mini App URL validation, sliding Mini App session after initData expiry, and 401/403 responses for remote administration and the protected API.
- `server/domain/telegramAuth.test.ts` (3) — Mini App session issue/verify, rejection of a forged session or missing owner, and the 5-minute `initData` age window.
- `server/services/telegramBot.test.ts` (10) — inline main menu with three buttons, callbacks answering without waiting for message editing, section navigation, `/settings` keyboard, deals-only filter, price from/to input with «к» suffix and reset, validation errors and `parsePriceInput` edge cases.
- `src/lib/feedPreferences.test.ts` (3) — stored feed city/sort/«по моим поискам» preferences, defaults and corrupted data handling.
- `desktop/updater.test.ts` (21) — pure updater helpers (versions, `.sha256` parsing, release normalization, prepared-app validation, user-file detection, support checks, switch-launcher working directory), update check/caching, download progress/cancel/size/checksum failures, transaction recovery (`ready`, `applying`, rolled-back and failed results) and, on Windows, a full check → download → prepare → apply → confirm cycle with the real PowerShell helper, asserting both helper spawns use the updates folder as their working directory.
- `desktop/apply-update.test.ts` (7, Windows only) — `Prepare` safely extracts a valid ZIP and rejects zip-slip, duplicate and ADS/colon entries and entry-count/ZIP-missing errors; `Switch` swaps folders, launches the new version, confirms startup (including when the helper starts with its working directory inside the install folder), rolls back without confirmation while restoring the database snapshot and removing stale `-wal`/`-shm`, and refuses to run when the backup folder already exists.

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
    alerts.ts           matching against active searches, alert creation and notification enqueue
    telegram.ts         Telegram Bot API delivery, formatting of signals, digests and the test message
    demo.ts / seed.ts   synthetic lot generator and demo snapshot (180 listings)
  services/
    capabilities.ts     neutral access state provider (beta/free/pro, build channel, package-backed defaults)
    notifications.ts    notification settings, queue, dispatcher (retries, quiet hours, digests), test delivery and shared channel status
    queryWatch.ts       arbitrary OLX text-query checks for model-less searches: local matching, dedupe, silent backfill and periodic loop
    queries.ts          API queries: feed search (including watchlistId), stats, coverage, searches, alerts
    diagnostics.ts      local self-diagnostics for the «Статус работы» window (checks, access/build info, verdict, text report)
    updates.ts          cached GitHub release check for the web version (stable vX.Y.Z, asset allowlist)
  ingest/
    simulator.ts        demo ticks, crawl log, pruning old rows
    olx.ts              public OLX.kz JSON feed adapter (category feed + arbitrary query mode), promo/freshness/price parsing, backoff
  scripts/              seed.ts, inspect.ts
  *.test.ts             domain, ingest, API, query watch, runtime, notifications, capabilities, diagnostics/updates and scripts tests
shared/
  capabilities.ts       neutral capability contract: levels, 17 capability IDs (14 implemented + 3 planned), access state builder
  notifications.ts      notification settings contracts, defaults and validation, quiet hours, discount threshold, priorities (shared by server and UI)
  notifications.test.ts tests for the pure notification rules (7)
  types.ts              DTOs shared by server and client (including diagnostics, access, notifications and update state)
desktop/
  main.cjs              Electron: window, port selection, userData, net.fetch, log rotation, link allowlist, update IPC/confirmation, tray and background mode, autostart, settings in desktop-settings.json, stopCore() lifecycle helper
  preload.cjs           narrow contextBridge API (window.sweepDesktop): updates, background/autostart settings and logs folder
  updater.cjs           portable soft auto-update: check, download, SHA-256, prepare, apply, confirmation and recovery
  apply-update.ps1      PowerShell helper: safe ZIP extraction (Prepare) and folder switch/rollback (Switch)
  package.json          desktop app metadata (main: main.cjs)
  icon.ico              app icon (generated by scripts/make-icon.py)
  *.test.ts             updater and PowerShell helper tests (28; helper tests run on Windows only)
  build/, dist/         generated by npm run desktop:build (ignored)
scripts/
  build-desktop.mjs     esbuild bundle of the core into desktop/build/server.cjs + dist/ copy
  package-desktop.mjs   @electron/packager from a clean staging dir + LICENSE/notices + validated ZIP + SHA-256
  make-icon.py          generates build/icon.png and desktop/icon.ico (Pillow)
src/
  main.tsx, App.tsx     React 19 + react-router-dom 7
  pages/LandingPage.tsx landing page with the "Support the project" plaque
  pages/console/        ConsoleLayout, FeedView, WatchlistsView, CoverageView, SettingsView, ManualView
  components/           ui.tsx (brand, LED, verdicts, screens), BetaBadge.tsx («БЕТА»), Inspector.tsx (lot card), StatusModal.tsx («Статус работы»: diagnostics, updates, report), Onboarding.tsx, ThemeToggle.tsx
  lib/                  API client, usePolling, formatting, labels, build.ts, theme.ts, desktop.ts, olx.ts (allowlisted OLX opening), useDesktopUpdater.ts
  styles/               base.css, console.css, landing.css (light/dark themes)
public/
  console-shot.png      demo-data screenshot used on the landing page (1440×900)
  theme-init.js         external pre-paint theme script (keeps CSP free of inline scripts)
data/                   SQLite databases created on demand (sweep.db live, sweep-demo.db demo; ignored)
```

Storage is a single SQLite file per mode: `data/sweep.db` (live) and `data/sweep-demo.db` (demo) for the web version, `%APPDATA%\SWEEP 24\sweep.db` (live) and `sweep-demo.db` (demo) for the desktop app; tables `listings` (with `category` and `phone_processed_at`), `watchlists`, `alerts`, `notifications`, `crawl_runs`, `olx_seen_offers` (lightweight history of seen OLX external ids that outlives listing retention), `meta` (notification settings and dispatcher service marks). In the desktop app `desktop-settings.json` sits next to them in `%APPDATA%\SWEEP 24` with boolean background and autostart settings plus the internal one-time `hintShown` flag; in the web version the desktop settings section shows an explanation. No external services besides the public OLX.kz feed and Telegram Bot API (optional). `server/runtime.ts` exports `startRadar({ root, distDir, dbPath, demoDbPath, envFile, port, host, mode, defaultMode, tickMs, olxPollMs, fetchImpl, version, channel, accessLevel, log })` and `createOlxLoop(db, adapter, pollMs, log, pageDelayMs?)`; the returned instance exposes `channel`, `access`, `isIngestRunning()`, `startIngest()`, `stopIngest()` and `close()`, so the core can be embedded into another process or tested deterministically.

## Privacy and repository hygiene

- `data/`, `release/`, `build/`, `dist/`, `desktop/build/`, `desktop/dist/`, `node_modules/`, `.env*` (except `.env.example`), logs and SQLite files are git-ignored.
- The repository contains no personal databases, no real OLX listings and no secrets. `public/console-shot.png` is captured in demo mode with synthetic data.
- The desktop app stores all data locally in `%APPDATA%\SWEEP 24`; nothing is sent anywhere except OLX.kz in live mode, Telegram when configured, and GitHub (`api.github.com` for the release check after startup and on demand, and release asset downloads only when you confirm them). The web version contacts GitHub only when the status window checks for updates.

## Support the project

SWEEP (24) is free and open source under the MIT license; in the 0.8 public beta every implemented feature, including background mode and notifications, is available to everyone, with no tiers, accounts or locked implemented capabilities. If the console saves you time, you can support development via the **"Поддержать проект"** button on the landing page. The link is configurable at build time with `VITE_DONATE_URL` (it falls back to this GitHub repository), and the donation is voluntary — it does not unlock any extra features.

## Contributing

Issues and pull requests are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md). Please report security issues privately as described in [SECURITY.md](SECURITY.md), and follow the [Code of Conduct](CODE_OF_CONDUCT.md). Changes are tracked in [CHANGELOG.md](CHANGELOG.md).

## Limitations and roadmap

- **Live web mode** uses Node's `fetch`: on some networks OLX answers 403 (the desktop app uses Chromium's `net.fetch` and works there). If the web version gets 403, use the desktop app or the same network stack.
- **Public JSON API dependency:** the response format and endpoint availability may change without notice; the adapter does not bypass CAPTCHAs or protections. On 403/429 it backs off and logs `blocked`.
- **Seller rating/history** is not exposed by the OLX API: the `new_seller` flag relies only on account registration date (younger than 30 days).
- **Valuation is heuristic** (priors + comparables from the same feed); calibrate it against actual deals for your market. Phone models outside the 40-model ontology, and arbitrary non-phone query lots, receive "NO ESTIMATE" / «БЕЗ ОЦЕНКИ» and no numeric market estimate, range or discount.
- **No CAPTCHA bypass, no automatic messages or calls to sellers** — by design.
- **No accounts or profiles:** the console is single-user and trusts direct local requests; do not expose it to the internet without a reverse proxy and access protection.
- **Desktop builds** target Windows x64 only and are not code-signed: SmartScreen may warn on first launch. Updates are portable (the app folder is swapped by the built-in updater with automatic rollback); there is no installer and no admin-rights requirement. There are no macOS/Linux builds.
- **The desktop app monitors while the PC is on** and the app is running — with the window open or in background mode in the tray. When the PC is off or the app is explicitly exited (the tray "Exit" item, installing an update), monitoring stops. For 24/7 use without a running PC, run the web version on a server/VPS.
- **External notifications are Telegram only** and only while the console process is running: delivery and retries come from the queue, and anything unsent for 24 hours is marked stale. Push/PWA notifications and a mobile app are not implemented. Price-drop and repost tracking for existing lots is not part of the notification queue yet. Arbitrary text searches use the same public OLX endpoint with a `query` parameter, so they depend on that endpoint and still filter locally; they do not provide phone market valuation.
- **Next steps:** price-drop and repost tracking, AI features, stability and metrics for the OLX feed, a second source adapter (Avito/Kolesa), PWA notifications, code signing, broader ontology and deal-history calibration.

## License and legal notice

MIT License — see [LICENSE](LICENSE).

SWEEP (24) is an independent project. OLX, Avito, Kolesa and device names are trademarks of their respective owners. When using live mode, respect the platform's rules and the laws of the Republic of Kazakhstan; the author does not guarantee the availability of third-party endpoints and is not liable for use of the tool.
