# Contributing to SWEEP (24)

Thanks for your interest! Issues and pull requests are welcome.

## Ground rules

- Be respectful — see [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
- Report security problems privately as described in [SECURITY.md](SECURITY.md), not in public issues.
- Never commit personal data: databases (`data/`, `*.db`), logs, `.env` files, real OLX listings, real-data screenshots, tokens or personal absolute paths. The landing screenshot must be taken in **demo mode** with synthetic data.
- Keep the project independent: no OLX branding/logos in new assets; OLX is referenced only as a data source with the disclaimer.
- Do not add CAPTCHA bypassing, automatic messages to sellers or scraping of private data. Release 1.0 runs on two tiers: the free console (feed, valuation, risk flags, searches with one active search, in-app signals) and the paid SWEEP (24) subscription (unlimited active searches, PC ↔ server sync, Telegram notifications, digest, fast mode; **Telegram Stars only in the user console, Mini App and bot**, manual renewal only, no auto-renewal or trial). The USDT (TON) and Kaspi backend (APIs, TON API verification, receipt anti-fraud, admin review and tariff fields) is preserved for future use and hidden from users by default (`legacyPayments: true` re-enables the old bot screens); do not remove it without a product decision. Actual tier limits live in the subscription layer (`server/services/subscriptions.ts`, `payments.ts`), while the neutral capability contract (`shared/capabilities.ts`) keeps 17 capabilities (14 implemented + 3 planned) and enables only implemented ones (the `beta` key is shown as «РЕЛИЗ» / «Релиз 1.0»). Do not add ways to bypass payment checks, bans or admin-only authorization (all `/api/admin/*` routes require the bot owner's Telegram identity even from the local console).

## Development setup

Requirements: Node.js 24+ (the project uses built-in `node:sqlite`), npm, Git. Python 3 + Pillow are only needed to regenerate the icon (`python scripts/make-icon.py`). Inno Setup 6+ (`ISCC.exe` found via `ISCC_PATH`, standard Inno Setup folders or `PATH`) is only needed to build the per-user Windows installer (`npm run desktop:installer`, which also runs `npm run desktop:package`).

```bash
npm ci
npm run dev        # API + simulator on 127.0.0.1:8790 and Vite on http://localhost:5173
npm test           # offline Vitest suite (882 tests in 68 files; report the totals from your run)
npm run typecheck
npm run build
```

The default mode is `demo`: it never contacts OLX.kz. If you test live mode manually, use your own local database and do not commit it.

## Making changes

1. Open an issue first for larger features or changes to the API/data model.
2. Fork the repository and create a topic branch from `main`.
3. Follow the existing style: strict TypeScript, small focused functions, Russian UI copy, English code identifiers/comments where surrounding code is English (the codebase mixes English identifiers with Russian user-facing text and some Russian comments — match the file you edit).
4. Add or update tests:
   - domain logic → `server/domain/*.test.ts` or `server/services/queries.test.ts`;
   - OLX adapter parsing/polling (category feed and arbitrary text-query mode) → `server/ingest/olx.test.ts`;
   - HTTP API (including `watchlistId` feed filtering, listing `category`, immediate query-search check and the safe create/delete audit log) → `server/app.test.ts`, `server/app.query.test.ts`, `server/app.watchlists.test.ts` using Fastify `inject` with an in-memory database;
   - arbitrary query-search checks, backfill/queue isolation and loop → `server/services/queryWatch.test.ts` and `server/app.query.test.ts`;
   - server lifecycle/static/CSP and ingest start/stop → `server/runtime.test.ts`;
   - capability contract and access state → `shared/capabilities.ts`, `server/services/capabilities.test.ts`;
   - subscription tariff contract (including 10 USDT (TON) defaults and validation), normalization and settings patch → `shared/subscription.test.ts`; TON address normalization/validation and crc16 → `shared/tonAddress.test.ts`;
   - subscription state, search limit, maintenance, reminders and bans → `server/services/subscriptions.test.ts`, `server/runtime.subscription.test.ts`, `server/routes/subscriptionGates.test.ts`;
   - linked console subscription/payment mirror (`sync.subscription_mirror` / `sync.subscription_payments_mirror`), device-token access to `/api/subscription` and `/api/subscription/payments`, legacy `403`/`404` fallback, mirror clearing and the scheduler → `server/services/syncClient.test.ts`, `server/app.sync.test.ts`, `server/routes/subscriptionRoutes.test.ts`;
   - Telegram Stars and Kaspi payments, receipt parsing and anti-fraud checks → `server/services/payments.test.ts`, `server/services/kaspiReceipt.test.ts`;
   - USDT (TON) payments: wallet deep links and micro-unit conversion (`shared/usdtLinks.test.ts`), TON API request/parsing (`server/services/usdtTon.test.ts`), invoices/offsets/memo matching/activation/polling (`server/services/usdtPayments.test.ts`), runtime watcher and shutdown (`server/runtime.usdt.test.ts`), and the `payments` table migration (`server/db.test.ts`); TON API calls are always mocked via `usdtFetchImpl`/`fetch` with no live network;
   - subscription/admin HTTP routes and admin services/audit → `server/routes/subscriptionRoutes.test.ts`, `server/routes/adminRoutes.test.ts`, `server/services/admin.test.ts`;
   - subscription panel (Stars-only checkout hero, status/progress, CTA `?start=stars`, steps, hidden legacy USDT/Kaspi rows and `usdtInvoice`, payment history), admin UI and tariff forms (including the reserved USDT price/address) → `src/components/SubscriptionPanel.test.ts`, `src/lib/adminForm.test.ts`, `src/pages/AdminPage.test.ts`, `src/pages/admin/AdminPanels.test.ts`, `src/pages/console/SettingsView.test.ts` (settings layout: the desktop panel under Telegram in the left column, unique section numbers, ≤1200 px single-column order); bot Stars-only screen, `/start stars`/`/start sub`, legacy callback redirects and legacy USDT/Kaspi flows with `legacyPayments: true` → `server/services/telegramBot.test.ts`;
   - notification settings, queue, dispatcher, price history and price-drop rules → `shared/notifications.test.ts`, `server/services/notifications.test.ts`, `server/services/priceHistory.test.ts`, `server/app.notifications.test.ts`, `server/runtime.notifications.test.ts`;
   - fast mode settings, API, bot switch and wake behavior → `server/services/fastMode.test.ts`, `server/app.fastMode.test.ts`, `server/services/telegramBot.test.ts`, plus query-watch/runtime/notification and SettingsView tests;
   - bot/Mini App display of old price and drops → `server/services/telegramBot.test.ts`, `src/lib/format.test.ts`, `src/pages/console/WatchlistsView.test.ts`;
   - diagnostics, access/build endpoint and GitHub release check → `server/services/diagnostics.test.ts`, `server/services/updates.test.ts`, `server/app.status.test.ts`;
   - desktop updater and Windows-only PowerShell helper → `desktop/updater.test.ts`, `desktop/apply-update.test.ts`;
   - CLI scripts → `server/scripts/seed.test.ts`.

   Keep tests offline: no real OLX/Telegram/TON API requests, use temporary or in-memory databases, mock fetch/TON API responses and clean up environment variables (`SWEEP_DB`, `SWEEP_DEMO_DB`, `TELEGRAM_*`, `TONAPI_API_KEY`, `USDT_POLL_MS`, etc.) in tests.
   For Telegram changes, mock the Bot API, SDK and secret storage. Check local-only administration, pairing expiry, owner verification, transfer preview and mobile layout at 390 px. All `/api/admin/*` routes require the owner's Telegram identity even from the local console, and admin changes are written to `admin_audit`; never include credentials, init data, pairing links, real receipts or payment data in fixtures, screenshots or logs. For USDT (TON) changes, mock TON API responses via `usdtFetchImpl`/`fetch` and never use real wallets, seed phrases, private keys or real transfer histories in fixtures, screenshots or logs.
5. Run `npm run typecheck`, `npm test` and `npm run build` before opening a PR. Changes in `desktop/main.cjs` and `desktop/preload.cjs` have no automated tests — smoke-test them in a packaged Windows build (`npm run desktop:package`) (background mode default-on with missing/invalid `desktop-settings.json` and respected `background:false`, close `×` and minimize `—` to tray, one-time hint with persisted `hintShown`, tray open/Exit, explicit exit bypassing hide, autostart, settings persisted in `desktop-settings.json`) and describe what you checked in the PR. When touching `scripts/installer.iss` or `scripts/package-installer.mjs`, run `npm run desktop:installer` on Windows and verify a silent per-user install (`/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /DIR=...`), that the installed folder matches the portable ZIP layout (no uninstaller files inside `{app}`, so `hasUserExtras()` stays false), the Start Menu/Desktop shortcuts, Setup EXE version resources and `.sha256`, and that uninstall removes program files while keeping `%APPDATA%\SWEEP 24`. Never commit personal paths, tokens or real user data from the test.
6. If your change affects test counts, version references or features, update `README.md`, `README.ru.md`, `src/pages/console/ManualView.tsx` and `CHANGELOG.md`.
7. Keep UI changes accessible: keyboard reachable, `aria-label`s on icon-only controls, no horizontal overflow at 390 px, check both light and dark themes.

## Commit and pull request guidelines

- Write clear, imperative commit messages (e.g. `Fix alerted filter in /api/listings`).
- Keep commits scoped; do not mix formatting-only churn with behavior changes.
- Fill in the pull request template: what changed, why, how it was tested, and UI screenshots if relevant (demo data only).
- CI must pass on Ubuntu and Windows (typecheck, tests, build).

## Licensing

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
