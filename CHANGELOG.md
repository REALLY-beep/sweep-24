# Changelog

All notable changes to SWEEP (24) are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.9.9] — 2026-12-26

### Added

- **Notification city filter:** notification settings gained `city: string | null` (`null` — all cities). The directory of 20 cities, aliases and slugs lives in `shared/cities.ts` (`CITIES`, `cityByName`, `cityBySlug`, `cityFactor`, `canonicalCityName`, `normalizeNotificationCity`), re-exported from `server/domain/ontology.ts`; `passesCity` compares with aliases («Алма-Ата» → «Алматы») and unknown/empty cities never pass a selected city while still passing all-cities mode. `qualifyListingNotification` applies the filter to both `new` and `price_drop` Telegram notifications only — in-app signals, searches and the feed stay untouched; each user has their own city. In the bot, `/settings` has a «🏙 Город: …» button (`city`) opening a screen with «Все города» (`city:all`) and the 20 cities (`city:<slug>`, marked with `✓`); an unknown slug answers «Город не найден» without changing settings. The console has a `#set-city` select («Все города» or a city). `PATCH /api/notifications/settings` accepts `city?` (name/alias/slug normalized or `null`; invalid values → `400`), and old sync snapshots and `sweep-transfer-v1.json` exports without `city` are accepted as all cities while extra keys are still rejected.
- **Rebuilt bot menu and navigation:** the `/start` main menu now opens every main section in one tap — «📊 Статус», «🔔 Сигналы», «🔎 Поиски», «⭐ Избранное», «⚙️ Настройки», «💻 Подключенные устройства» и «🚀 Открыть пульт» (Mini App web_app button when configured). Screens share «🔄 Обновить» / «🏠 В меню» buttons and sub-screens add «⬅️ Назад»; the «В меню» label is unified everywhere, and `/app` now also has a «🏠 В меню» button. The «⚙️ Настройки» screen is grouped and shows the current state of every rule (pause/enable, delivery, filter, city, price, discount, quiet hours, fast mode, devices, export/import). The bot now mirrors the console settings that were missing: delivery mode and digest interval (`delivery`, `delivery:instant`, `delivery:digest`, `delivery:interval`), discount threshold (`discount`, `discount:set`, `discount:reset`) and quiet hours (`quiet`, `quiet:toggle`, `quiet:start`, `quiet:end`); messages are validated with `parseDiscountInput` and `parseClockInput`, a matching quiet-hours start/end is rejected, and «отмена» returns to the screen. All existing callbacks and commands remain compatible; `COMMANDS` descriptions are clearer and include `/searches` and `/favorites`. The bot no longer leaves duplicate menus in the chat: it stores the last screen message id per user (`telegram.screen_message`) and deletes the previous screen after successfully sending or editing the next one; deletion failures are ignored and user messages/notifications are untouched.

### Fixed

- **Stale local Telegram status on a linked PC:** `getNotificationStatus` now reports `lastError` and counts `failed24h` only for a locally configured Telegram channel; old `failed` queue rows (for example `Unauthorized` left over from a removed local bot) no longer appear in the status of a PC that simply syncs with the server. In «Настройки» → «Telegram и очередь» a PC linked to the sync server (`/api/sync/status` `linked: true`) without a local Telegram bot shows «Уведомления через сервер» instead of «Telegram не настроен», hides stale `lastError`, and replaces the local queue counters with a note that notifications are sent by the connected server (the phone); the shared notification rules stay editable. An unlinked PC without a local bot keeps «Telegram не настроен» and the local queue rows.

### Changed

- **Tests and version:** `server/services/notifications.test.ts` (28) adds a check that stale `failed` rows are hidden while the local channel is not configured and return when it is configured; `src/pages/console/SettingsView.test.ts` (10) covers the «Уведомления через сервер» label, hidden stale error and queue note for a server-linked PC without a local bot, and the unchanged unlinked state. The suite is now **604 tests in 46 files**. Version bumped to 0.9.9 in `package.json`, `desktop/package.json`, `package-lock.json` and `src/lib/build.ts`; release archive name updated to `SWEEP-24-0.9.9-win32-x64.zip`. `README.md`, `README.ru.md`, `src/pages/console/ManualView.tsx`, `AGENTS.md`, `CONTRIBUTING.md` and `COMPARISON*.md` updated.

## [0.9.4] — 2026-12-25

### Fixed

- **Accidental deletion of searches:** a saved search disappeared after the trash icon next to the «СЛЕДИТ» toggle was clicked twice within 3.2 s — the inline «УДАЛИТЬ?» state acted as an immediate second click target, with no dialog, no protection against a double click and no way to undo. `WatchlistsView.tsx` no longer deletes from the list row: the trash button opens a modal confirmation (`ConfirmDeleteDialog`, `role="alertdialog"`, `aria-modal`) with the search name, the keywords when they differ from the name, and separate «ОТМЕНА» / «УДАЛИТЬ ПОИСК» buttons. The confirm button stays disabled for 350 ms after the dialog opens (protects against a double/ghost click), both buttons are locked while the request is in flight («УДАЛЯЕМ…»), and Esc or a backdrop click closes the dialog.
- **Undo after deletion:** after a successful delete a 15-second banner shows «Поиск «…» удалён.» with an «ОТМЕНИТЬ» button that recreates the search through `POST /api/watchlists` with the previous name, query, `notify` and `minDiscountPct` (and pauses it with `PATCH /api/watchlists/:id` if it was paused). Errors are shown in a separate notice instead of failing silently; the old `confirmDel`/`is-confirm` flow and the `.delbtn.is-confirm` style are removed.

### Added

- **Safe audit trail for searches in the core log:** `POST /api/watchlists` and `DELETE /api/watchlists/:id` now write `[api] поиск создан` / `[api] поиск удалён` with the search id, name, query and request actor (IP, `X-Forwarded-For`, Origin, Referer, User-Agent); `AppOptions.log` is passed through from `runtime.ts` (desktop `logs\main.log`, Termux stdout). Header values are stripped of control characters and length-limited; tokens, cookies and `initData` are never logged. Failed deletes (`404`) leave no audit line.
- **Notification city filter:** notification settings gained `city: string | null` (`null` — all cities). The directory of 20 cities, aliases and slugs lives in `shared/cities.ts` (`CITIES`, `cityByName`, `cityBySlug`, `cityFactor`, `canonicalCityName`, `normalizeNotificationCity`), re-exported from `server/domain/ontology.ts`; `passesCity` compares with aliases («Алма-Ата» → «Алматы») and unknown/empty cities never pass a selected city while still passing all-cities mode. `qualifyListingNotification` applies the filter to both `new` and `price_drop` Telegram notifications only — in-app signals, searches and the feed stay untouched; each user has their own city. In the bot, `/settings` has a «🏙 Город: …» button (`city`) opening a screen with «Все города» (`city:all`) and the 20 cities (`city:<slug>`, marked with `✓`); an unknown slug answers «Город не найден» without changing settings. The console has a `#set-city` select («Все города» or a city). `PATCH /api/notifications/settings` accepts `city?` (name/alias/slug normalized or `null`; invalid values → `400`), and old sync snapshots and `sweep-transfer-v1.json` exports without `city` are accepted as all cities while extra keys are still rejected.

### Changed

- **Tests and version:** added `server/app.watchlists.test.ts` (1 test: create/delete audit lines, forwarding IP/Origin/Referer/UA, control-character cleanup, no secrets from `Authorization`/`Cookie`/`x-telegram-init-data`, no log entry on `404`), `server/services/telegramTransfer.test.ts` (2 tests: old export without `city`, alias normalization and unknown-city rejection) and `shared/cities.ts`; `src/pages/console/WatchlistsView.test.ts` grew from 2 to 6 tests (dialog title/keywords/buttons, 350 ms ready lock, busy state, no duplicate keywords line), and `shared/notifications.test.ts` (12), `server/services/notifications.test.ts` (27), `server/app.notifications.test.ts` (5), `shared/sync.test.ts` (14), `server/services/telegramBot.test.ts` (25) and `src/pages/console/SettingsView.test.ts` (8) now cover the notification city filter. The suite is now **590 tests in 46 files**. Version bumped to 0.9.4 in `package.json`, `desktop/package.json`, `package-lock.json` and `src/lib/build.ts`; release archive name updated to `SWEEP-24-0.9.4-win32-x64.zip`. `README.md`, `README.ru.md`, `src/pages/console/ManualView.tsx`, `AGENTS.md`, `CONTRIBUTING.md` and `COMPARISON*.md` updated.

## [0.9.3] — 2026-12-25

### Fixed

- **Bot pairing message without `#pair=`:** after «➕ Подключить устройство» (`pair_new`) the bot now shows the one-time `XXXX-XXXX` code separately and, when a Mini App URL is configured, the bare server origin (e.g. `https://sweep.example.kz`, with any path/query/hash stripped) under «Адрес сервера синхронизации:» so it can be copied straight into the «Адрес сервера синхронизации» field. The `https://…/#pair=CODE` link is no longer sent; without a Mini App URL the message keeps instructions without an address. Parsing of legacy `#pair=CODE` links in `POST /api/sync/pair` and the «Код из бота» field remains for compatibility.
- **UI and docs:** `TelegramConnect.tsx` hints, `ManualView.tsx`, `README.md`, `README.ru.md` and comments in `shared/devices.ts` / `server/services/syncClient.ts` now describe the address and code as separate fields instead of pasting a link.

### Changed

- **Tests and version:** `server/services/telegramBot.test.ts` (23 tests) checks the bare origin, origin-only trimming of `miniAppUrl` and the no-Mini-App fallback; the suite is now **574 tests in 44 files**. Version bumped to 0.9.3 in `package.json`, `desktop/package.json`, `package-lock.json` and `src/lib/build.ts`; release archive name updated to `SWEEP-24-0.9.3-win32-x64.zip`.

## [0.9.2] — 2026-12-25

### Added

- **PC linking by a one-time bot code:** «Настройки» → «Telegram и очередь» now shows a locally generated QR code (`qrcode-generator`, SVG path in `src/lib/qr.ts`) and an «Открыть бота в Telegram» button for the shared @sweep24_kz_bot instead of the personal-bot token wizard. The bot's main menu gained the «💻 Подключенные устройства» section (`devices`) with an «➕ Подключить устройство» button (`pair_new`) that issues a one-time 8-character `XXXX-XXXX` code (10-minute TTL, `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`, SHA-256-only storage, a new code replaces and burns the previous one, a successful exchange burns all user codes) and, when a Mini App URL is configured, a `https://…/#pair=CODE` link. The «Подключение этого ПК» block accepts the sync-server address, the code (or the whole `#pair=CODE` link, taking the address from it) and the device name, exchanges the code through local `POST /api/sync/pair` → server `POST /api/device-pair` for a one-time device token, and then auto-syncs every 30 seconds with manual «Синхронизировать» / «Отвязать» buttons.
- **Pair routes and storage:** public `POST /api/device-pair` (added to `PUBLIC_DEVICE_LINK_PATHS`) and local-only `POST /api/sync/pair` (remote requests get `403`; an already linked console gets `409`). The `device_pair_codes` table stores only SHA-256 hashes of codes with TTL and Telegram owner. Code input is case-insensitive and tolerates hyphens/spaces; errors are `400` (invalid code/name/address), `404` (unknown or repeated code), `410` (expired), `409` (already linked) and `502` (server/network failure).
- **Brute-force protection:** `POST /api/device-pair` is limited to 30 attempts per client and 300 total per 10 minutes (client key = last `X-Forwarded-For` hop or socket address; direct local requests do not count). Exceeding the limit returns `429` with `Retry-After`; the window resets after 10 minutes.
- **Tests:** `server/services/deviceAuth.test.ts` (19), `server/services/syncClient.test.ts` (25), `server/app.sync.test.ts` (17), `src/components/SyncConnect.test.ts` (19), `src/components/TelegramConnect.test.ts` (10), `server/services/telegramBot.test.ts` (22) and `src/pages/console/SettingsView.test.ts` (7) cover bot codes and pairing, device-token exchange, `#pair=CODE` links, validation and error mapping, the rate limit, the rewritten Settings panel and the restored «Проверить связь» channel test button. The suite is now **573 tests in 44 files**.

### Changed

- **Settings Telegram panel:** `TelegramConnect.tsx` was rewritten — QR code, steps to get a code in the bot, and the «Подключение этого ПК» block (address, code, device name, «Подключить», status, «Синхронизировать» / «Отвязать», auto-sync every 30 s). A saved personal bot (`provider: personal`) is shown with its channel state/error and an «Удалить бота с этого ПК» action with confirmation; a working linked personal channel keeps the «Проверить связь» test button (`POST /api/notifications/test`, at most once per 30 s). The token-entry wizard and the «Mini App на телефоне» block are gone. `SyncConnect` and `createSyncConnectController` gained `pair` support.
- **Bot:** the main menu has exactly four buttons (`searches`, `alerts`, `settings`, `devices`), `/settings` and `/devices` show the «💻 Подключенные устройства» section with `pair_new` and device revocation; the `/app` help now asks for the public HTTPS address of the sync server. The legacy `/start dl_` approval flow and device-link routes remain for compatibility.
- **Two-way sync:** reuses the 0.9.1 LWW snapshot engine for saved searches (with tombstones), notification settings and listing marks (favorites and CRM statuses); the listings catalogue, price history and notification queue stay local. The Mini App and @sweep24_kz_bot are served by the sync server at its public HTTPS address, so after linking the phone and PC see the same user data.
- **Documentation and version:** `README.md`, `README.ru.md`, `src/pages/console/ManualView.tsx` and the `LandingPage.tsx` FAQ now describe bot code linking, two-way sync, rate limits and the sync-server Mini App instead of @BotFather setup and the console's own public HTTPS Mini App. Version bumped to 0.9.2 in `package.json`, `desktop/package.json`, `package-lock.json` and `src/lib/build.ts`; release archive name updated to `SWEEP-24-0.9.2-win32-x64.zip`; AGENTS/CONTRIBUTING test totals corrected to 573 tests in 44 files.

## [0.9.1] — 2026-12-25

### Fixed

- **Personal bot connection restored:** Settings once again connects a personal Telegram bot created in @BotFather (`/newbot`) through the token wizard, one-time sign-in link, waiting/expiry states and «Проверить связь». The autonomous @sweep24_kz_bot is no longer advertised as a working bot without a server and token. A rejected token (`401`) or an undecryptable stored token now shows a clear alert with «Заменить токен» and «Удалить бота с этого ПК»; the bottom action is also renamed to «Удалить бота с этого ПК».
- **Manual sync server removed from Settings:** «Настройки» no longer renders `SyncConnect` (sync-server address and device-name fields are gone); the legacy device-sync backend and routes remain for devices linked in 0.9.0. The Telegram panel stays visible while notification settings load or fail and when the Telegram status is missing, showing a neutral channel label instead of hiding the panel.
- **Mini App on the console's public HTTPS address:** a connected personal bot shows a «Mini App на телефоне» block with a public HTTPS address field, saved/cleared through `/api/telegram/mini-app`. When the console itself is opened over public HTTPS, `window.location.origin` is filled automatically; localhost, loopback, `.local`, `0.0.0.0` and private networks (`10.*`, `127.*`, `192.168.*`, `169.254.*`, `172.16–31.*`) are rejected, and a saved address takes priority. The bot shows the shared «App» menu button and `/app`, opens the console inside Telegram, and the Mini App reads/writes the same SQLite database as the PC console — searches, favorites, statuses, price history and notification rules match without a separate sync server. Bot administration is hidden inside the Mini App.

### Changed

- **Settings layout and wording:** panels stack in the order Telegram → «Когда и как присылать» → Fast mode → «Перенос данных» (and keep that order on narrow screens); Telegram no longer waits for notification data to render. «Перенос данных» now explains that the local PC database and Mini App are shared while the JSON file is for backup or moving to another console.
- **Bot and documentation:** bot `/app` and `/devices` help texts no longer point to a manual server address; READMEs, console manual, landing FAQ, comparison docs, contributor/agent notes and CHANGELOG describe the personal bot, public-HTTPS Mini App and shared database model.
- Version bumped to 0.9.1 in `package.json`, `desktop/package.json`, `package-lock.json` and the frontend fallback; Windows release archives are named `SWEEP-24-0.9.1-win32-x64.zip`.

### Tests

- Added `src/pages/console/SettingsView.test.ts` (10) for panel resilience/order, absent sync-server fields and Mini App hiding; rewrote `src/components/TelegramConnect.test.ts` (17) and extended `src/components/DataTransfer.test.ts` (16) and `src/lib/telegramFeedback.test.ts` (15) for the personal-bot wizard, 401/decrypt actions, public-HTTPS origin handling, Mini App block and shared-database wording. The suite is now **575 tests in 44 files**.

## [0.9.0] — 2026-12-25

### Added

- **Device linking and Telegram account sync:** the local console gained a «Синхронизация с Telegram» panel (`SyncConnect`) that links this PC to the user's Telegram account through @sweep24_kz_bot: enter the sync-server origin and device name, press «Привязать устройство», confirm the one-time deep link `https://t.me/sweep24_kz_bot?start=dl_<code>` with explicit «✅ Подтвердить» / «❌ Отклонить» buttons in the bot (10-minute TTL), and the PC receives a device token and starts syncing. The bot gained the `/devices` command, the «💻 Устройства» section in `/settings` and per-device revoke buttons; `/start dl_...` shows the device name and platform before confirmation and explains expired, processed or invalid links. Only searches (query, name, active, notify, minDiscountPct, deletions as tombstones), notification settings and listing marks (favorites/statuses) are synchronized; the shared listings catalogue, price history and notification queue stay local. Merges are deterministic full-snapshot LWW by key with a canonical-JSON tie-break and apply identically on server and client; limits are 2 MiB, 200 searches including up to 100 tombstones and 20,000 listing states.
- **Sync API and storage:** public `POST /api/device-links` (requires a configured personal bot; returns `{ requestId, pollToken, url, expiresAt }`; only SHA-256 hashes are stored) and `POST /api/device-links/poll` (`pending`/`linked`/`denied`/`expired`, one-time result); device-token routes (`X-Sweep-Device`) `GET/POST /api/sync`, `GET /api/devices` and `DELETE /api/devices/:id` scoped to the device owner; local-only `GET /api/sync/status`, `POST /api/sync/server`, `POST /api/sync/link/start`, `POST /api/sync/link/poll`, `DELETE /api/sync/link` and `POST /api/sync/run` (remote requests get `403`, invalid device tokens `401`, device tokens on foreign routes `403`, oversized `/api/sync` bodies `413`). Poll secrets and device tokens are encrypted locally with `SecretCipher`; new tables `devices`, `device_link_requests` and `watchlist_tombstones`, columns `watchlists.updated_at` and `listings.state_updated_at`, and notification-settings update timestamps in `meta` with automatic migrations and backfill.
- **Automatic sync:** the runtime scheduler runs linked-device sync every 30 s without overlapping runs and drains on `close()`; concurrent `runSyncNow` calls for one database are deduplicated, and a `401` revocation clears the local link while preserving the server URL.
- **Bot callback fix:** `dl_no:<requestId>` callbacks now parse the request id after the colon instead of slicing by `"dl_yes:".length`, which dropped the first character.

### Tests

- Added `shared/sync.test.ts` (13), `server/services/deviceAuth.test.ts` (12), `server/services/sync.test.ts` (14), `server/services/syncClient.test.ts` (19), `server/app.sync.test.ts` (12) and `src/components/SyncConnect.test.ts` (16), and extended `server/services/telegramBot.test.ts` to 20 tests (device list, `/start dl_` confirmation, deny, expiry/invalid links, revoke). The suite is now **537 tests in 43 files**.

### Changed

- Version bumped to 0.9.0 in `package.json`, `desktop/package.json`, `package-lock.json` and the frontend fallback; Windows release archives are named `SWEEP-24-0.9.0-win32-x64.zip`. READMEs, the console manual, comparison docs and contributor/agent notes were updated for device linking, sync, storage and API changes.

## [0.8.8] — 2026-12-24

### Added

- **Fast mode:** a global speed toggle stored in the `fast_mode` meta key (`"1"` / `"0"`). While the key is absent, `OLX_FAST_MODE=1` (also `true` / `yes` / `on`) enables it by default; an explicit choice from the console or API takes precedence. Settings gained the «Fast-режим» panel with a «БЫСТРО» / «ОБЫЧНО» switch in both loaded and loading states.
- **Fast mode API and bot control:** `GET /api/fast-mode` returns `{ enabled }`; `PATCH /api/fast-mode` accepts only `{ enabled: boolean }` (other keys or non-boolean values return `400`), persists the setting and wakes the runtime without restarting the core. In Telegram/Mini App mode the endpoint requires a valid `initData` or session like other `/api/*` routes and rejects anonymous requests with `401`. The bot shows the shared state in `/status` and `/settings`, toggles it with the `fast_mode` settings button or `/fast` (explicit `/fast вкл`/`/fast выкл`, also `on`/`off`/`1`/`0`) and calls the same wake hook as the API.
- **Price history and price-drop alerts:** a `listing_price_history` table (`initial`, `drop`, `rise` observations with index and delete trigger) records the initial price on `insertListing` and every price change of an existing OLX lot in the phone feed and query checks; `applyListingPrice` recalculates the valuation and updates the listing in place, and legacy databases are backfilled idempotently with an `initial` row. A price drop can be queued as a `price_drop` Telegram notification (dedupe key includes listing, observation time and both prices; per-user prefix in personal mode) for users with an active alert on that listing who pass channel, filter, price range and discount-threshold rules; rises are recorded without notifications. The inspector shows the price history, the feed shows the crossed-out old price, a `−X.X%` badge and the change time, the Mini App match log (`AlertRow`) shows the old price and drop percentage, and the bot's `/alerts` and `/favorites` replies include the crossed-out old price and percentage for dropped lots.
- **Query frontier backfill for cached search results:** light query passes in fast mode remember a per-search read frontier based on `last_refresh_time` in the `query_watch_frontiers` meta key, restore it after a restart and save it after every pass (including light ones), dropping entries for inactive searches. When the whole first page is newer than the frontier (more than a page arrived between 15-second passes or OLX returned an accumulated search-cache batch), the pass reads up to 3 extra pages (250 ms apart) until the frontier is reached and puts genuinely new lots from them into the Telegram queue without moving deep-scan cursors. A failed backfill page leaves the frontier unchanged so the next light pass retries the same gap (403/429 still reports `blocked` with `Retry-After`; aborts stop the check); after 3 pages without reaching the frontier it advances to the newest read timestamp with a note while the deep scan catches the tail. Deep passes keep `overflowPages=0` and do not advance the frontier when the first page overflowed; normal mode and the API for deep cursors are unchanged.

### Fixed

- **Price-drop notifications respect the pass boundary (QA-1):** when an existing query lot drops in price, only lots from the first page or the fast-mode frontier backfill pages enqueue a `price_drop` Telegram notification; deep-scan pages still update the price history and valuation but never send notifications.
- **Paused searches are fully hidden (QA-4):** a paused search no longer exposes its lots as "matched my searches" (`GET /api/listings?alerted=true`), `watchlistId` filters, listing detail `matchedWatchlists`, the alert log (`GET /api/alerts`) or the 24-hour alert counter in stats; `currentMatches` reports `0` while paused (`matchesTotal` is preserved) and the feed, alert log and search list refresh right after toggling, so resuming shows the lots again.
- **Feed filters show honest states (QA-5, UX-1):** an inverted price range (`min > max`) shows an explicit validation banner and empty-state reason with `aria-invalid`/`aria-describedby` on the price fields and a reset button instead of "no matches"; the "matched my searches" filter shows how many lots are hidden by it (via a separate query without `alerted`) with a "Show all" action, including in the empty state.
- **Search threshold and bulk pause UX (QA-7, UX-2):** the per-search discount threshold accepts only numbers from −100 to 100 (shared `NOTIFICATION_LIMITS`), validates inline (`aria-invalid` + error text), blocks submitting the new-search form with an explanation, and explains that a negative threshold such as −10% also lets through lots up to 10% above market. The "My searches" header gained bulk "Pause all" / "Resume all" actions with busy state, a result notice and list refresh.
- **Wording and hints (QA-3, QA-6):** the coverage page pluralizes blocked-sweep counters ("1 блокировка", "2 блокировки", "5 блокировок"); fast-mode hints in Settings and Coverage now state that the notification queue is checked every 2 s in any mode including demo, while the phone-feed and text-search intervals change only in live OLX.kz mode.
- **Telegram bot latency and Mini App loading:** the bot switched from rapid short polling (`timeout: 0` every ~0.5 s with a 4 s client timeout, which caused constant `TimeoutError` / `ECONNABORTED` on mobile networks) back to long polling (`timeout: 25`, 35 s client timeout, 250 ms pause only for an instant empty response). Built static assets are precompressed to `.br`/`.gz` by Vite and served by `@fastify/static` with `preCompressed: true`, `Vary: Accept-Encoding`, long-lived immutable caching for `/assets/*` (`public, max-age=31536000, immutable`) and `no-cache` for HTML/SPA fallback, cutting the main JS bundle from ~497 KB to ~120 KB over the tunnel and avoiding stale `index.html`.

### Changed

- **Faster live sweep and delivery:** in fast mode successful phone-feed passes run every 12 s instead of 25 s; query searches run a full startup backfill, then light first-page passes every 15 s with frontier backfill on first-page overflow without moving deep-scan cursors and a full deep scan every 10 min (normally every 5 min); the Telegram dispatcher ticks every 2 s instead of 30 s in any mode, including demo, while the feed and query intervals change only in live OLX.kz mode. The two-page startup backfill, `Retry-After` and 403/429 backoff, the 3-message per-tick limit, dedupe, retries, quiet hours and digests are unchanged.
- **Instant wake:** toggling fast mode resets loop timers and immediately wakes the OLX loop, query loop and notification dispatcher (or runs right after the current pass), recalculating intervals on the fly.
- Added a normal-vs-fast mode comparison table to `README.md`, `README.ru.md` and the manual page.
- Added a competitor comparison document: `COMPARISON.ru.md` and `COMPARISON.md` covering Telegram bots, cloud services, open-source monitors and Apify actors (markets, polling frequency, analytics, channels, pricing and limitations, plus where SWEEP is stronger and what can be adopted); the documents also analyze competitors' low-latency mechanisms and «before moderation» claims, and note that 24/7 cloud monitoring via a Telegram bot is the target design while `cloud.monitoring` and `bot.official` remain planned. Both READMEs link to it.
- Version bumped to 0.8.8 in `package.json`, `desktop/package.json`, `package-lock.json` and the frontend fallback; Windows release archives are named `SWEEP-24-0.8.8-win32-x64.zip`.
- **Price history in API and UI:** listing DTOs gained `previousPrice` and `priceChangedAt` in the feed and alerts, and `priceHistory` (latest 100 entries, newest first) in the listing detail. Telegram gained the «▼ ЦЕНА СНИЖЕНА» message and compact digest line with safe links and DEMO handling. `listing_price_history` is documented in the READMEs, manual and comparison; repost tracking remains in the roadmap.

### Tests

- Added `server/services/fastMode.test.ts` (2), `server/app.fastMode.test.ts` (5, including Telegram `initData` auth, `401` for anonymous access and two-user shared state), `server/services/priceHistory.test.ts` (4), `src/lib/discount.test.ts` (2) and `src/pages/console/WatchlistsView.test.ts` (2); extended query-watch (33: deep-page price drops update history without notifications, overflow-page price drops do enqueue them, persisted frontiers survive a restart and are pruned for inactive searches, plus 4 frontier backfill cases and fast-loop integration), queries (22: paused searches are hidden from feed/alert log/detail/stats while `matchesTotal` is kept), API query (7: `PATCH /api/watchlists/:id` pause hidden from `/api/listings?alerted=true`, `watchlistId`, `/api/alerts` and `/api/watchlists`), priceFilter (3: `priceRangeError`), runtime (1), notifications (1 + 3 price-drop + dispatcher delivery of `price_drop` to each recipient + schema/trigger/backfill checks), Telegram bot (2: fast-mode status/switch with wake callback and shared state, old price in `/alerts`/`/favorites` with per-user isolation), Telegram formatting (3), OLX feed (1 existing-lot price change), format helpers (1) and SettingsView/DataTransfer coverage. The suite is now **446 tests in 37 files**.

## [0.8.7] — 2026-12-23

### Fixed

- **Settings layout:** the «Перенос данных» panel now sits in the left column under «Состояние канала» inside the settings grid, so it fills the space left empty by the shorter column instead of appearing as a separate full-width section at the bottom; when settings are not loaded yet, the transfer panel is still shown standalone.

### Changed

- Version bumped to 0.8.7 in `package.json`, `desktop/package.json`, `package-lock.json` and the frontend fallback; Windows release archives are named `SWEEP-24-0.8.7-win32-x64.zip`.

## [0.8.6] — 2026-12-23

### Fixed

- **Complete paging in text-query searches:** each query check now reads multiple OLX result pages (planned pass — the first page plus up to 4 extra pages with 250 ms pauses; immediate check on search creation — up to 20 extra pages within the 8 s budget), deduplicates lots across all pages, treats a full page without `links.next` as more results, persists the deep-scan cursor in SQLite (`query_watch_deep_offsets`) so restarts and the background loop continue from the saved offset, and keeps partial pages when a later page fails or the deadline expires.

### Tests

- Added coverage for multi-page scanning, deadlines, full pages without `links.next`, cursor persistence across loop restarts and the multi-page create-search check. The suite is now **403 tests in 32 files**.

### Changed

- Version bumped to 0.8.6 in `package.json`, `desktop/package.json`, `package-lock.json` and the frontend fallback; Windows release archives are named `SWEEP-24-0.8.6-win32-x64.zip`.

## [0.8.5] — 2026-12-23

### Added

- **Profile transfer UI:** the local PC console always offers export/import of `sweep-transfer-v1.json`, the Mini App imports into the current Telegram profile, and remote web consoles show an explanation instead of buttons. Imports validate size/JSON, preview changes and refresh the console data afterwards.
- **Multi-user Telegram profiles and generic-model valuation:** searches, notifications, favorites, listing states and bot dialogs are scoped per Telegram user while sharing the common listings database; model-less searches are valued as «Без оценки».
- **Topbar update badge:** a red «новое обновление» label slides out from the «СТАТУС РАБОТЫ» button whenever the updater reports an available update.

### Fixed

- **Inspector follows the viewport:** the desktop side panel is now sticky and independently scrollable, so it stays visible next to the feed while the list is scrolled instead of leaving an empty right column.

### Changed

- Version bumped to 0.8.5 in `package.json`, `desktop/package.json`, `package-lock.json` and the frontend fallback; Windows release archives are named `SWEEP-24-0.8.5-win32-x64.zip`.
- Test suite: **396 tests in 32 files**.

## [0.8.3] — 2026-12-23

### Added

- **Autonomous SWEEP bot link:** `@sweep24_kz_bot` (`https://t.me/sweep24_kz_bot`) is linked from Telegram connection settings, the landing FAQ and both READMEs. It opens by link without a token or @BotFather; local notification delivery from the console still uses the personal bot flow.
- **Updated market valuation:** with at least one valid OLX comparable the market is the average of normalized comparable prices adjusted for the lot's battery and bundle (`market = 0.8 × OLX average`), the range is 60–100% of that average, and the prior is used only when no valid comparables exist. Inspector, manual and landing copy explain the new formula.
- **Notification filters:** global settings gained `filter` (`all` | `deals`), `minPrice` and `maxPrice` (inclusive, `null` = no bound) with validation, SQLite persistence, Settings controls and bot keyboards. The deals-only filter keeps `deal` and `suspicious` verdicts; suspicious lots still bypass discount thresholds.
- **Inline Telegram bot UX:** `/start` opens a main menu with three buttons; callbacks answer immediately, section navigation covers status, searches, alerts, favorites, settings, pause/resume, export and import, the notification filter and price from/to input (supports «к» suffix, validation and reset).
- **Sliding Mini App session:** after verifying Telegram `initData`, the server issues a signed `X-Sweep-Session` that is renewed on every request (12-hour idle TTL), so the console keeps working after the 5-minute `initData` window.
- **Feed preferences:** the feed remembers city, sort order and «По моим поискам» (on by default) in `localStorage`.
- **Standalone server token storage:** `server/index.ts` installs an AES-256-GCM file cipher for the personal bot token using `SWEEP_SECRET_KEY` or a generated `data/.secret.key` (override path with `SWEEP_SECRET_KEY_FILE`).

### Changed

- Notification transfer validation accepts older `sweep-transfer` exports without the new filter and price fields and fills them with defaults via `mergeNotificationSettings`.
- Normalization and text matching use bounded caches, compiled synonym groups, token profiles and flat-row Damerau–Levenshtein storage to cut allocations on hot paths.
- Version bumped to 0.8.3 in `package.json`, `desktop/package.json`, `package-lock.json` and the frontend fallback; Windows release archives are named `SWEEP-24-0.8.3-win32-x64.zip`.

### Tests

- Added `server/domain/telegramAuth.test.ts` (3), `server/services/telegramBot.test.ts` (10) and `src/lib/feedPreferences.test.ts` (3); expanded valuation, notifications, Telegram API and Telegram settings tests. The suite is now **365 tests in 30 files**.

## [0.8.2] — 2026-12-22

### Added

- Personal Telegram bot setup in desktop Settings with a one-time BotFather token entry, encrypted storage, expiring chat pairing, delivery check and disconnect controls.
- Step-by-step onboarding inside the «Зайти» wizard: create a bot in @BotFather, paste the token once, confirm sign-in in Telegram. The flow explains the 10-minute single-use link, shows an explicit expired-link state with a new-link button, and adds a reminder on getting notifications on the phone (notification permissions, external delivery toggle, instant vs digest, tray vs powered-off PC).
- Human-readable error messages for saving a token, creating a link, decryption failures, polling 401/409/429 and network errors, cooldown between test messages, and an expired Mini App session. Polling errors are shown separately from transient action notes.
- Optional Mini App setup explanation: the bot and notifications work without it; a public HTTPS address is required to open the console inside Telegram, and `/app` opens it later.
- Bot commands for searches, alerts, favorites and notification controls. JSON transfer with preview and explicit confirmation (1 MiB limit).
- Telegram Mini App with mobile navigation and owner verification over public HTTPS. Telegram administration stays local. The hosted official bot is still planned.
- Tests for the new Telegram integration: `src/lib/telegramFeedback.test.ts` (15), `src/components/TelegramConnect.test.ts` (6) and `server/app.telegram.test.ts` (17). The suite is now **343 tests in 27 files**.

### Changed

- The existing environment-based notification channel remains available for compatibility. Desktop monitoring continues in the tray and stops when the host is off.
- Version bumped to 0.8.2 in `package.json`, `desktop/package.json`, `package-lock.json` and the frontend fallback; Windows release archives are named `SWEEP-24-0.8.2-win32-x64.zip`.

## [0.7.4] — 2026-12-19

### Fixed

- **Discovery-latency statistics only count ordinary category polls:** `/api/stats` and `/api/coverage` now require `discovery_kind === "category"` before accepting a `discovery_latency_ms` sample, so `query`, `backfill`, legacy or unknown rows cannot leak into `avgLatencySec`/`p95LatencySec`/`latencySampleCount` even if they carry a non-null measurement.
- **Search-name validation:** the 80-character limit is checked after whitespace collapsing and trimming, so a valid name padded with spaces is accepted; `updateWatchlist` reuses the shared `normalizeWatchlistName` helper.
- **Consistent per-page detection time:** for second and later feed pages, `phone_processed_at`, alert timestamps (`alerts.created_at`) and comparable selection use that page's response time (`detectedAt`) instead of the sweep start; generic-lot enrichment by the phone feed also stamps processing and alerts with the phone page's response time while keeping the first `caught_at`, latency and diagnostics intact.
- **Frontend helpers:** `priceParam` ignores whitespace-only, negative and non-digit strings instead of coercing whitespace to `0`, and `formatDurationMs` rounds to tenths before choosing the unit, so `59 950 ms` is shown as «1 мин 0 с» rather than «60.0 с».
- **Docs corrections for 0.7.3:** the release notes now state that renaming is available through `PATCH /api/watchlists/:id`, that keywords are shown on search cards and as an inspector tooltip when they differ from the name, and that price filters participate in reset and the «СБРОС» button visibility (not a numeric counter).
- **Tests:** extended existing regressions for category-only latency samples (a `query` row with a numeric measurement is excluded), padded valid names, second-page `phone_processed_at`, whitespace-only `priceParam` input and 59.95-second rounding. The suite remains **305 tests in 24 files**.

### Changed

- Version bumped to 0.7.4 in `package.json`, `desktop/package.json`, `package-lock.json` and the frontend fallback; Windows release archives are named `SWEEP-24-0.7.4-win32-x64.zip`.

## [0.7.3] — 2026-12-19

### Added

- **Search names (watchlists):** the «Мои поиски» create form now has an optional «НАЗВАНИЕ ПОИСКА» field above the «КЛЮЧЕВЫЕ СЛОВА» field. `watchlists.name` is a nullable, auto-migrated column; `POST /api/watchlists` and `PATCH /api/watchlists/:id` accept `name` (trimmed and whitespace-collapsed, up to 80 characters; blank/`null` resets to the keywords), and `WatchlistDTO.name`, `ListingDetailDTO.matchedWatchlists[].name` and `AlertDTO.watchlistName` expose the display name with a fallback to `query`. Search cards, alerts, inspector match chips and the feed search label show the name; search cards also list the keywords when they differ from the name, and inspector chips show them as a tooltip.
- **Minimum price filter in the feed:** `GET /api/listings` accepts `minPrice` (0…1e15, combinable with `maxPrice`; invalid, duplicate or negative values return `400`), and the feed toolbar has «ЦЕНА ОТ» / «ДО» numeric inputs (digits only, up to 15 digits) that take part in reset and make the «СБРОС» button appear when filters are active.
- **Discovery latency diagnostics:** nullable `listings.refreshed_at`, `discovery_latency_ms` and `discovery_kind` (`category` | `query` | `backfill`) columns (auto-migrated for existing databases) and matching `refreshedAt`, `discoveryLatencyMs`, `discoveryKind` fields in listing DTOs, plus `StatsDTO.latencySampleCount`. Ordinary category polls store OLX `last_refresh_time` and measure the delay from the listing refresh on OLX to detection (`caught_at − refreshedAt`); future, zero or invalid refresh times give `null` instead of a false measurement. The startup two-page sweep is tagged `backfill`, and generic lots from arbitrary text queries are tagged `query` with no discovery measurement.

### Changed

- **Honest interception metric instead of the misleading «перехват 801.2 с»:** `latencyMs` stays the listing age at detection (`created_time` → `caught_at`) and is still used for the score freshness factor, but the feed and inspector now label it «возраст» / «Возраст на момент обнаружения» and show the measured discovery delay separately as «после обновления OLX». `/api/stats` and `/api/coverage` compute `avgLatencySec`/`p95LatencySec` only from usable ordinary-poll measurements (excluding `backfill`, `query` lots, legacy rows and negative/non-finite values) and return `null` (shown as `—`) when there are no samples; the landing, coverage table and onboarding copy now say «от обновления OLX до обнаружения». The ~800 s value on the reported lot was its age from publication, not poll delay; the 25-second poll interval, single-page steady-state sweep, 5-minute query watch and `Retry-After` handling are unchanged.
- Each feed page now stamps its offers with its own response time (used for `caught_at` and latency) instead of the sweep start; an explicit `now` option stays deterministic for tests.
- Generic lots enriched later by the phone feed keep their first `caught_at`, `latency_ms`, refresh diagnostics and existing alerts; valuation age is calculated against `caught_at` rather than enrichment time.

### Fixed

- **Tests:** added regressions for watchlist names (validation, create/rename/reset, DTOs, alerts, inspector matches), `minPrice` filtering and API validation, discovery latency calculation and eligibility (category vs query vs backfill vs legacy, invalid/future refresh times, nullable averages), per-page response timestamps, enrichment preserving first-detection diagnostics, schema migration of the new columns, plus new frontend tests for `formatDurationMs` and the price input helpers. The suite is now **305 tests in 24 files**.
- Version bumped to 0.7.3 in `package.json`, `desktop/package.json`, `package-lock.json` and the frontend fallback; Windows release archives are named `SWEEP-24-0.7.3-win32-x64.zip`.

## [0.7.2] — 2026-12-19

### Fixed

- **Portable auto-update switch when the app is launched from its install folder (desktop):** the PowerShell helpers inherited the application's Win32 working directory, which for portable builds launched from Explorer is the install folder itself. Windows refuses to rename a folder that is any process's current directory, so `Move-DirectoryWithRetry` retried for 25 seconds and rolled back with «The process cannot access the file because it is being used by another process.» `desktop/updater.cjs` now spawns both helpers (`Prepare` and `Switch`) with `cwd` set to `%APPDATA%\SWEEP 24\updates` and passes `-WorkingDirectory` to the independent switch helper; `desktop/apply-update.ps1` additionally calls `[System.IO.Directory]::SetCurrentDirectory()` to move its Win32 current directory to the manifest/updates folder (with the temp folder as fallback) before switching (PowerShell `Set-Location` alone does not release the folder lock).
- Existing 0.7.0/0.7.1 installs still execute the updater bundled with them once, so if the in-app update from those versions fails, either unpack the 0.7.2 ZIP manually one time (user data in `%APPDATA%\SWEEP 24` is preserved) or fully close the old app and restart it from a working directory outside the install folder (for example `Start-Process -FilePath '<path>\SWEEP-24.exe' -WorkingDirectory $env:TEMP`) before retrying the in-app update. Updates from 0.7.2 onward use the fixed working directory.
- **Tests:** added regressions for switching when the helper starts with its working directory inside the install folder, and for the helper/launcher working directory in both spawns. The suite is now **287 tests in 22 files**.

### Changed

- Version bumped to 0.7.2 in `package.json`, `desktop/package.json`, `package-lock.json` and the frontend fallback; Windows release archives are named `SWEEP-24-0.7.2-win32-x64.zip`.

## [0.7.1] — 2026-12-19

### Added

- **Arbitrary OLX searches beyond phones** (`server/ingest/olx.ts`, `server/services/queryWatch.ts`, `server/domain/normalize.ts`, `server/domain/matcher.ts`):
  - Saved searches without a recognized phone model (`parsed.models.length === 0`, e.g. «ноутбук», «playstation 5», «ноутбук ASUS Vivobook 16 до 250к») now run as OLX text queries: `https://www.olx.kz/api/v1/offers/?offset=0&limit=50&query=...` without `category_id`. Phone searches with models keep using the category feed.
  - Query mode allows older offers (no 24-hour freshness filter), still rejects inactive, unpriced and non-KZT offers, parses a condition hint and stores the listing category reported by OLX (`type`, sanitized to a short slug, `other` fallback).
  - Generic non-phone offers bypass phone attribute/model extraction: `model_key`, `model_name`, `brand`, `storage_gb` and `ram_gb` stay `null`, no comparables are used and valuation is `unknown` (`method: "none"`, «Без оценки») with null market estimate, range and discount.
  - Local matcher checks price, city, condition, keywords (including meaningful numeric tokens such as «playstation 5» or «Vivobook 16» and attached capacity units like `16GB`/`16ГБ`/`1 ТБ`) before storing; only relevant offers are inserted. Query mode requires an explicit `active` status and explicit `KZT` currency, and strips `category_id` even when it is present in a configured `OLX_API_URL`. Dedupe is `(source='olx', external_id)`; an existing OLX lot that newly matches a created search still receives an in-app alert (`queue: false`). A lightweight `olx_seen_offers` history survives 14-day listing retention, so a deleted offer returned by a query or phone sweep is neither reinserted nor re-notified.
  - `createQueryWatchLoop()` checks active model-less searches sequentially every `OLX_QUERY_MS` (default 300,000 ms / 5 min) with clean abort/settle. The startup pass is a per-watchlist silent backfill (`queue: false`); a successful search finishes its own backfill even when another search fails, already-backfilled and newly created searches use `queue: true`, and one failing search never starves the rest. Ordinary errors and blocking back off locally exponentially (up to 15 minutes), while a server `Retry-After` from OLX is respected as a minimum pause and may be longer.
  - When the phone category feed later encounters a generic lot first stored by an arbitrary query, it enriches that lot transactionally: phone attributes, valuation and comparables are filled in while its id, favorite flag, status, `caught_at` and existing alerts are preserved; newly matching phone searches receive alerts, pending Telegram notifications merge their `watchlist_ids`, and already sent notifications are never duplicated.
  - `POST /api/watchlists` immediately checks a newly created query search through the runtime hook (`queue: false`, bounded to 8 s; errors/timeouts return `matched: 0` without failing creation) and returns `matched` in `CreateWatchlistResponse`; the returned watchlist is refreshed so `currentMatches` reflects both the retro-check and the immediate check. Phone searches with a model skip the hook and return `matched: 0`. Creation checks, startup backfill and existing-lot alerts never enqueue Telegram.
  - Non-phone context in queries (laptop/console/TV/audio terms and PC brands) prevents bare numbers such as «16» in «ноутбук ASUS Vivobook 16» or Apple MacBook/iPad/Watch/AirPods phrases from being parsed as iPhone models, while explicit iPhone identifiers and bare iPhone numbers still work.
- **Listing category, per-search feed filter and OLX opening**:
  - The existing `listings.category` column (default `phones`) is now populated from OLX query offers and exposed as `category` in `ListingDTO` and the inspector; the feed shows a category chip for non-phone lots, adds the «Без оценки» verdict tab and renders missing market estimates as «без оценки».
  - `GET /api/listings?watchlistId=<id>` filters listings to alerts of that search (`EXISTS` on `alerts`), with non-empty positive-integer validation (`400` on invalid values, including an explicit empty `watchlistId=`). `WatchlistDTO.currentMatches` counts retained alerts for the search while `matchesTotal` remains the lifetime counter; the on-card «Сейчас найдено» and feed banner use the current count. The feed shows a filter banner «Совпадения поиска … · сейчас найдено N» with a «Вся лента» reset, and keeps the search filter when polling.
  - OLX opening actions: visible «Открыть на OLX» button in the inspector for `source === "olx"` lots, double-click on a feed row and `Ctrl+Enter` on the selected lot open the listing via `window.open(..., "_blank", "noopener,noreferrer")`; Electron intercepts new windows and opens only allowlisted `https://olx.kz` / `*.olx.kz` URLs in the system browser. Favorite button clicks/double-clicks stop propagation so they do not open OLX.
  - «Мои поиски» page redesign: header and three-step memo, «Что ищете?» form with laptop/console/phone examples, live «Понял так:» preview, «Создать поиск» with disabled reason, collapsed notification/discount rules using current `/api/notifications` state (Telegram-not-configured warning linking to Settings), inline «Поиск создан · найдено N» confirmation with «Показать совпадения», highlighted new card, «Сейчас найдено: N» link, simplified cards with «Следит / Пауза» switch, collapsed rules and «Последние совпадения» journal. Sidebar, page title and mobile navigation now say «Мои поиски».
- **One-time background hint and persisted flag:** the desktop app shows a single tray hint on the first hide (close, minimize or hidden `--autostart` start), with `tray.displayBalloon` on Windows and a silent `Notification` fallback; clicking the balloon restores the window. The shown flag is persisted as `hintShown` in `desktop-settings.json` before display.
- **Tests:** new `server/app.query.test.ts` (6) and `server/services/queryWatch.test.ts` (13), extended `server/ingest/olx.test.ts` (38), `server/domain/normalize.test.ts` (20) and `server/domain/matcher.test.ts` (10) covering arbitrary queries, strict query validation, generic enrichment and notification merge, seen-history retention, partial startup failures per watchlist, long `Retry-After`, current/cumulative counts and input validation. The suite is now **285 tests in 22 files**.

### Changed

- **Background mode is on by default (desktop):** `DEFAULT_DESKTOP_SETTINGS` is `{ background: true, autostart: false }`; a missing, empty or invalid `desktop-settings.json` falls back to background enabled, while an explicitly saved `background: false` stays off and is respected. Settings UI now describes default-on behavior, «×»/«—» hide-to-tray, the one-time hint and explicit exit, and shows an update note in older desktop builds (<0.7.1).
- **Minimize (`—`) also hides to tray (desktop):** with background enabled and a tray icon available, both close (`×`) and minimize (`—`) hide the window (`preventDefault()`, `setSkipTaskbar(true)`, `hide()`) while the core, ingest, searches, query watch and notifications keep running. The tray menu has «Открыть пульт» and «Выход»; explicit exit, updater quit and `before-quit` bypass hiding via `forceExit`/`quitting` and stop the core before quitting. Turning background off restores a hidden window and removes the tray icon.
- **Preferences IPC unchanged in scope:** `window.sweepDesktop.preferences` still exposes only boolean `background` and `autostart` updates from the trusted main window; `hintShown` is internal state and cannot be set through IPC.
- Navigation/sidebar, onboarding, landing page, manual, README (English and Russian), CONTRIBUTING, SECURITY and `.env.example` updated for arbitrary searches, category/watchlistId/OLX-open behavior, default-on background/tray semantics, `hintShown`, `OLX_QUERY_MS` and the 285-test / 22-file suite.
- Version bumped to 0.7.1 in `package.json`, `desktop/package.json`, `package-lock.json` and the frontend fallback; Windows release archives are named `SWEEP-24-0.7.1-win32-x64.zip`.

### Fixed

- Desktop background/tray hiding: close and minimize no longer leave a hidden window stuck on the taskbar or quit when background is enabled; hiding works without losing the core, and disabling background restores a hidden window on screen.
- Query parsing no longer misclassifies a laptop-model number (e.g. «ноутбук ASUS Vivobook 16») as an iPhone model; model-less storage filters still match numbers in generic listing text.
- Arbitrary non-phone searches no longer fail for lacking a phone model, storage or keywords: relevant offers are matched locally and stored as generic category-tagged lots with an honest «Без оценки» verdict.
- Query-search preview and creation no longer show a parse-error hint while `parseError` is set; the disabled-submit reason explains that parsing failed. Creating a search shows the refreshed current match count rather than under-reporting `matched: 0` after retro alerts.

## [0.7.0] — 2026-12-19

### Added

- **Notification queue and delivery settings** (`shared/notifications.ts`, `server/services/notifications.ts`, `server/db.ts`):
  - New `notifications` table (`dedupe_key` unique, `listing_id`, `kind`, `priority`, `status`, `attempts`, `next_attempt_at`, `created_at`, `sent_at`, `text`, `digest_line`, `error`, `watchlist_ids`, `discount_pct`, `source`) with due/created indexes. One row per lot (`dedupe_key = listing.id`); a repeated match of a pending row merges `watchlist_ids` and raises the priority (never lowers it).
  - Shared contracts, defaults, limits and validation: `enabled` (default `true`), `mode` `instant | digest` (default `instant`), `digestMinutes` 15–1440 (default 60), `quietHours` disabled by default with `23:00–08:00` preset, `minDiscountPct` `null` or −100…100. Quiet hours support crossing midnight (`end < start`) and reject equal start/end. Settings are stored in the `meta` table and survive demo snapshot resets.
  - Priorities 1–3: `suspicious`, discount ≥ 20% or score ≥ 80 → 1; discount ≥ 10% → 2; otherwise 3. The global discount threshold is checked first; `watchlists.min_discount_pct` is an additional per-search threshold; `suspicious` lots bypass both thresholds.
  - `enqueueListingNotification()` only runs when external notifications are enabled and Telegram is configured for the current mode (demo requires `TELEGRAM_ALLOW_DEMO=1`); in-app `alerts` are always created. Pending rows older than 24 hours become `skipped`; retention is 14 days for `sent`, 30 days for `failed` and 7 days for `skipped`.
  - Dispatcher (`createNotificationDispatcher`, 30 s tick) starts after `app.listen` and stops before the database closes. Instant mode sends one message per signal, up to 3 per tick, highest priority first; digest mode sends one message per interval with up to 10 compact lines and reports how many signals remain. Retries: up to 5 attempts with pauses of 1, 5, 15 and 60 minutes, `max(baseDelay, Retry-After)` capped at 15 minutes; HTTP 429, 5xx, network errors and the 8 s timeout are retryable, other 4xx are permanent; a retryable error in instant mode stops the current tick. Quiet hours hold the queue and drain it automatically afterwards.
  - `GET /api/notifications`, `PATCH /api/notifications/settings` (partial patch, `400` on validation errors) and `POST /api/notifications/test` (empty body/`{}`; `409` without Telegram, `429` on a repeat within 30 s, `502` on a Telegram failure). Test messages contain no listing data or secrets.
- **Per-search notification rules:** `watchlists` gains `notify` (default 1) and `min_discount_pct` (nullable) via an idempotent `migrateSchema()` for existing databases. `WatchlistDTO` exposes `notify` and `minDiscountPct`; `POST /api/watchlists` accepts `{ query, notify?, minDiscountPct? }`; `PATCH /api/watchlists/:id` is now a partial update of `active`, `notify` and `minDiscountPct` (an empty patch returns `400`). `notify=false` suppresses only external delivery; retro-matching, the demo snapshot and `silent` sweeps never enqueue notifications.
- **Unified notification channel status:** `getNotificationStatus()` feeds `StatsDTO` and `CoverageDTO` (`telegram` — channel active, `telegramConfigured` — bot configured, `notificationsPending` — queued rows) and the Telegram check in `getDiagnostics()` (not configured / configured but disabled / connected, with mode, quiet hours and queue counters). The sidebar system plate shows the channel state and queue size, and Coverage shows the queue with a link to Settings.
- **Telegram delivery improvements** (`server/domain/telegram.ts`): `sendTelegramMessage()` returns a classified result (ok/retryable/status/error/`retryAfterMs`), supports an abort signal and keeps the legacy 3-attempt `notifyTelegram()` wrapper; new `formatDigestLine()` and `formatTestMessage()`. Tokens stay redacted in error messages.
- **Settings page** (`/console/settings`, section 04 «Настройки» in the sidebar): channel and queue status (channel label, last error, pending/sent24h/failed24h, last sent, next attempt), «Отправить тест», delivery mode switch, digest interval, global discount threshold, quiet hours (local time, midnight hint), unsaved-changes indicator, reset, validation errors and a polling refresh banner. A desktop section shows two toggles — «Оставаться в трее после закрытия окна» and «Запускать при входе в систему» — with autostart availability and tray-availability warnings; the web version and older desktop builds show explanatory notes.
- **Search cards** (`/console/watchlists`): a new-search form accepts `notify` and a local discount threshold; each existing search gets a «Уведомлять» toggle and an inline threshold field committed on Enter/blur (empty resets to `null`), with optimistic updates and rollback on API errors.
- **Desktop background mode, tray and autostart** (`desktop/main.cjs`, `desktop/preload.cjs`, `src/lib/desktop.ts`):
  - Settings live in `%APPDATA%\SWEEP 24\desktop-settings.json` (`background: false` by default, `autostart`); exposed to the console through `window.sweepDesktop.preferences.get()` / `.update(patch)` with sender validation (main window, top frame, origin, `/console` path) and two boolean fields only.
  - With background mode on, closing the window hides the app into the system tray while the core, ingest and notification dispatcher keep running. The tray menu has «Открыть пульт» and «Выход»; clicking/double-clicking the icon restores the window. «Выход», updater quit and `before-quit` call `requestAppQuit()`, which stops the core (`stopCore()`) before exit. If the tray cannot be created, closing the window still quits the app and `preferencesState().trayAvailable` reports `false`. Turning background mode off restores a hidden window and destroys the tray; the tray is also destroyed on `will-quit`.
  - «Запускать при входе в систему» registers `app.setLoginItemSettings` only in packaged builds (Windows with `args: ["--autostart"]`, macOS without). With background mode on, an `--autostart` launch starts hidden in the tray (first window only, `windowCreatedOnce`); background mode without autostart keeps the normal window.
- **Capability model update:** `desktop.background` moved from `planned` to `implemented` (now 12 implemented + 4 planned capabilities: cloud monitoring, sync, official bot, Mini App); `core.telegram` description now mentions the queue, quiet hours, digests and retries. All implemented capabilities remain enabled in every level; no gating or payment was added.
- **Manual:** new section «07 / УВЕДОМЛЕНИЯ И ФОН» (queue, priorities, per-search rules, quiet hours, digest, retries, retention, test delivery, tray/background/autostart), «Доступ и сборка» renamed to «08 / ДОСТУП И СБОРКА», updated TOC (8 items), hero facts, pipeline step 07 and limitations.
- **Tests:** new `shared/notifications.test.ts` (7), `server/services/notifications.test.ts` (17), `server/app.notifications.test.ts` (5) and `server/runtime.notifications.test.ts` (1); `vitest.config.ts` now includes `shared/**/*.test.ts`. Extended seed, runtime, capabilities, diagnostics and status API tests. The suite is now **252 tests in 20 files**.

### Changed

- Version bumped to 0.7.0 in `package.json`, `desktop/package.json`, `package-lock.json` and the frontend fallback; Windows release archives are named `SWEEP-24-0.7.0-win32-x64.zip`.
- Console navigation renumbered: 01 Сигнал, 02 Поиски, 03 Покрытие, 04 Настройки, 05 Паспорт; the sidebar shows the pending notification count next to «Настройки».
- Onboarding first step now mentions Settings (background mode and autostart) instead of «closing the window exits the app»; the landing page feature list mentions background mode, tray, autostart and the notification queue.
- README (English and Russian), CONTRIBUTING (test map, desktop smoke-test note, 252 tests in 20 files) and SECURITY (supported versions 0.7.x, preferences IPC and Telegram queue notes) updated.
- Ingest passes `{ queue: !opts.silent }` (`simulator`, `olx`), so retro checks, demo seeding and silent sweeps never fill the external queue.
- `inspectDatabase` ignores `notifications%` meta keys; `initializeOlxDatabase` and `pruneListings` clean orphaned or demo/stale pending queue rows.
- `SettingsView` strips Electron's «Error invoking remote method …» wrapper from IPC errors, so preference errors are shown in plain language.
- Partial updates of notification settings and search rules change only the submitted fields; Telegram errors stored by the queue are redacted, and `Retry-After` is honored up to 15 minutes. Turning background mode off while the window is hidden shows the window again instead of leaving it unreachable.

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
