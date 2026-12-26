# AGENTS.md — SWEEP (24)

Короткая карта проекта для AI-агентов. Прочитай до изменений. Пользовательские детали — в `README.ru.md` / `README.md`, правила вклада — в `CONTRIBUTING.md`.

## Что это

- **SWEEP (24) 1.0.0** — монитор объявлений OLX.kz: веб-пульт (Fastify + SQLite) и Windows-приложение (Electron). Оба используют общее ядро `startRadar()` из `server/runtime.ts`. Релиз 1.0 работает на тарифах: бесплатный (лента, оценка, риск-флаги, поиски с одним активным, сигналы в пульте) и платная подписка SWEEP (24) (по умолчанию 600 Telegram Stars или 4 500 ₸ / 30 дней; безлимит активных поисков, синхронизация ПК ↔ сервер, Telegram-уведомления, дайджест, fast-режим), продление только ручное, админка `/admin` — только владельцу `@sweep24_kz_bot`.
- Стек: Node.js **24+** (встроенный `node:sqlite`, без ORM), TypeScript strict, Fastify 5, React 19 + Vite 8, Electron 45, Vitest 4, Zod.
- UI, пользовательские тексты и большинство комментариев — на русском; идентификаторы — латиницей. Следуй стилю редактируемого файла.
- `server/`, `shared/`, `src/` — основной код; `desktop/*.cjs` — Electron; `dist/`, `desktop/build/`, `desktop/dist/`, `build/`, `release/` — генерируемые (git-ignored).

## Команды

```bash
npm ci
npm run typecheck     # tsc --noEmit, strict + noUnused*
npm test              # Vitest, офлайн; сейчас ориентир 59 файлов / 785 тестов
npm run build         # typecheck + Vite → dist/
npm run desktop:start # build + desktop:build + Electron
npm run desktop:build # dist/ + esbuild server → desktop/build/server.cjs + desktop/dist/
npm run dev           # API/симулятор :8790 + Vite :5173
npm run start         # production-сервер (демо по умолчанию, INGEST_MODE=olx для боевого)
npm run seed / inspect
```

- CI (`.github/workflows/ci.yml`): `typecheck` → `test` → `build` на Ubuntu и Windows, Node 24. `.github/workflows/release.yml` дополнительно сверяет версии `package.json`, `desktop/package.json`, `package-lock.json`, тег `v<version>` и состав ZIP.
- Тесты **никогда не ходят в сеть**: mock `fetch`, временные/`in-memory` БД, очистка env (`SWEEP_DB`, `SWEEP_DEMO_DB`, `TELEGRAM_*` и т. п.). Не используй живые OLX/Telegram и реальные токены.
- В репозитории нет `build-server.mjs`; серверный бандл для desktop собирает `scripts/build-desktop.mjs`. Не смешивай временные локальные скрипты с проектными.

## Карта кода

| Путь | Ответственность |
|---|---|
| `server/index.ts` | CLI-обёртка: `.env` из корня и `startRadar()`. |
| `server/runtime.ts` | Ядро: выбор режима/БД, `startRadar()`, циклы OLX (`createOlxLoop`, `createQueryWatchLoop`), диспетчер уведомлений, раздельный lifecycle `startIngest` / `stopIngest` / `close`. |
| `server/app.ts` | Fastify-маршруты `/api/*`, валидация запросов, DTO, security-заголовки/CSP, Telegram-роуты, гейты подписки (`402` sync/notifications/fast-mode, `409` `watchlist_limit`), подключение `subscriptionRoutes` и `adminRoutes`. |
| `server/routes/subscriptionRoutes.ts` | `GET /api/subscription`, `GET /api/subscription/payments`, `POST /api/subscription/kaspi` (строгая валидация тела, `403` забаненному, ошибки `{ error, banned?, payment? }`). |
| `server/routes/adminRoutes.ts` | 13 маршрутов `/api/admin/*` (me, stats, settings GET/PATCH, users, subscription POST/DELETE, ban, unban, payments, approve/reject): только владельцу по `req.telegramUserId`, иначе `401`/`403`; после grant/revoke/ban/unban/approve — `onSubscriptionChanged`. |
| `server/apiAuth.ts` | Доступ к `/api`: валидные `x-telegram-init-data` / `X-Sweep-Session` ставят `req.telegramUserId` (в том числе локально), локально невалидные заголовки не блокируют (`default`); удалённо при Mini App/личном боте без авторизации → `401` «Откройте пульт заново через Telegram»; продление сессии из `X-Sweep-Session`. Админка требует Telegram-личность даже локально. |
| `server/db.ts` | SQLite-схема, идемпотентные миграции (`migrateSchema`), `openDb`, `withTransaction` (вложенные SAVEPOINT), низкоуровневые запросы, `ru_lower`. |
| `server/domain/` | Логика без HTTP: `normalize.ts` (разбор фраз), `matcher.ts`, `valuation.ts`, `alerts.ts`, `genericModel.ts` (модели вне каталога `g:*`), `telegram.ts` (формат/отправка, `resolveTelegramTarget`, `safeTelegramUrl`), `telegramAuth.ts`, `ontology.ts`, `text.ts`, `seed.ts`, `demo.ts`. |
| `server/ingest/olx.ts` | `OlxKzAdapter`, `parseOlxApiBatch`, `pollOlxOnce`, обогащение generic-лотов телефонной лентой, `sort_by`, пагинация, `seen_offers`. |
| `server/ingest/simulator.ts` | Демо-поток, синтетические лоты, запись `crawl_runs`. |
| `server/services/queries.ts` | Чтение/запись ленты, поисков, алертов, статистики и покрытия с учётом пользователя. |
| `server/services/profiles.ts` | Профили Telegram, `resolveUserId`, `DEFAULT_PROFILE_ID = "default"`, перенос данных в владельца. |
| `server/services/queryWatch.ts` | Текстовые и одномодельные целевые поиски OLX: матчинг, дедупликация, тихий добор, глубокие страницы, frontier-добор при переполнении первой страницы, цикл. |
| `server/services/notifications.ts` | Настройки/очередь/диспетчер Telegram на пользователя: приоритеты, тихие часы, дайджест, повторы; интервал тика зависит от fast-режима; уведомления и тестовая отправка только на платном тарифе (free/expired не пополняет очередь, pending → `skipped`, `POST /api/notifications/test` → `402`). |
| `server/services/priceHistory.ts` | `applyListingPrice`: новая цена существующего лота — пересчёт оценки, запись истории и постановка `price_drop` (только paid). |
| `server/services/fastMode.ts` | Глобальный fast-режим: meta `fast_mode` (важнее env), `OLX_FAST_MODE` и константы интервалов (12 с лента, 15 с лёгкий query-проход, 10 мин полный обход, 2 с очередь); эффективный режим только при активной платной подписке профиля. |
| `server/services/subscriptions.ts` | Тариф (`meta['subscription.tariff']`), `getSubscriptionState`/`isPaidActive`, активация от `max(now, expires_at)`, `expireSubscriptionNow`, free-лимит активных поисков (`reconcileWatchlistLimit` — самый новый активный по `created_at DESC, id DESC`), `runSubscriptionMaintenance`/`enforceSubscriptionLimits`, напоминания (`reminderDaysBefore`), баны (`user_bans`), владелец из `meta['telegram.owner_user_id']`. |
| `server/services/payments.ts` | Telegram Stars (`createStarsInvoice` XTR + отмена прежних pending, `verifyStarsPreCheckout`, `completeStarsPayment` идемпотентно по `telegram_payment_charge_id`, `stars_mismatch`), Kaspi-платежи (разбор, дубли/баны, публичная страница, ручные чеки → `pending` + `manual_review`), `listUserPayments`, `PaymentDTO`. |
| `server/services/kaspiReceipt.ts` | Разбор Kaspi-чека (номер операции только с подписью, сумма, дата, ссылки), официальные хосты только `kaspi.kz`/`*.kaspi.kz`, `computeReceiptFingerprint`, `analyzeKaspiPublicPage`/`checkKaspiPublicPage` (redirect только на официальный домен, ошибки/сеть → `unverified`), `KASPI_RECEIPT_MAX_AGE_DAYS=30`. |
| `server/services/admin.ts` | `listAdminUsers`, `listAdminPayments`, `AdminStatsDTO`, `adminGrantSubscription`/`adminRevokeSubscription`, `banUser`/`unbanUser`, `adminReviewPayment` (approve/reject), `adminUpdateSettings`, `admin_audit`, подписи статусов/провайдеров. |
| `server/services/syncRevision.ts` | Монотонная ревизия синхронизации профиля (`meta.sync_server_revision`). |
| `server/services/telegramBot.ts` | Long-polling бота, команды/кнопки, состояния ввода, импорт/экспорт, общая кнопка `App`, экран «💳 Подписка» (`/subscription`, `sub:stars` → `sendInvoice`, `pre_checkout_query`, `successful_payment`, `sub:kaspi` → приём текста/ссылки/фото/PDF), кнопка «🛠 Админка» только владельцу, free-ответы по fast-режиму/`/searches`. |
| `server/services/telegramConnection.ts` | Токен бота (шифрование), привязка владельца, отвязка, Mini App URL, статус подключения. |
| `server/services/telegramTransfer.ts` | Валидация и импорт/экспорт `sweep-transfer-v1.json` по профилю. |
| `server/services/capabilities.ts`, `diagnostics.ts`, `updates.ts`, `secretCipher.ts` | Нейтральный access-контракт, самодиагностика, проверка релизов GitHub, AES-256-GCM ключ сервера. |
| `shared/` | Контракты/DTO и чистая логика для сервера и UI: `types.ts`, `cities.ts` (справочник 20 городов, алиасы и `normalizeNotificationCity`), `notifications.ts`, `subscription.ts` (тариф по умолчанию 600 Stars / 4 500 ₸ / 30 дней / напоминание за 3 дня, `SUBSCRIPTION_LIMITS`, DTO подписки/платежей/админки, `normalizeTariffSettings`/`mergeTariffSettings`, подписи), `telegram.ts`, `sync.ts`, `capabilities.ts` (ключ `beta` = «РЕЛИЗ» / «Релиз 1.0»). **Без Node-only импортов.** |
| `src/` | React-пульт: `pages/console/*` (`SettingsView` первым блоком показывает `SubscriptionPanel`), `pages/AdminPage.tsx` + `pages/admin/*` (`/admin`, вкладки overview/users/payments/settings), `components/VersionBadge.tsx` (`v1.0.0`, вместо удалённого `BetaBadge`), `components/SubscriptionPanel.tsx`, `lib/api.ts` (все запросы, включая `/api/subscription*` и `/api/admin/*`), `lib/telegram.ts` (initData/сессия), `lib/adminForm.ts`, стили. |
| `desktop/` | Electron: `main.cjs` (окно, трей/фон, `net.fetch`, `safeStorage`, запуск ядра), `preload.cjs`, `updater.cjs`, `apply-update.ps1`. |
| `scripts/` | `build-desktop.mjs`, `package-desktop.mjs`, `make-icon.py`. |

## Поток данных

1. **Ingest**: `createOlxLoop` опрашивает категорийную ленту (`category_id=85`, свежесть 24 ч), `createQueryWatchLoop` — целевые поиски. Демо-режим использует отдельный `Simulator` и отдельную БД.
2. **Сохранение**: фильтр промо/свежести → дедупликация `(source, external_id)` → нормализация/оценка → `insertListing` → `matchAndAlert` (in-app `alerts`). Очередь Telegram получают только реально новые лоты плановых проходов.
3. **Уведомления**: `notifications` (per-user) → `createNotificationDispatcher` → Telegram; настройки, тихие часы, дайджест, повторы и фильтры считаются в `shared/notifications.ts` + `services/notifications.ts`.
4. **API/UI**: React вызывает только `src/lib/api.ts` (`/api/*`), опрашивает состояние через `usePolling`; в Mini App добавляет `X-Telegram-Init-Data` и `X-Sweep-Session`.

## Инварианты, которые легко сломать

### OLX ingest, матчинг и оценка

- По умолчанию в URL OLX добавляется `sort_by=created_at:desc`, если параметр ещё не задан. Лимит страницы — до 50.
- Категорийная лента: первый успешный проход после запуска читает до 2 страниц (`backfill`, замер перехвата не идёт в статистику), плановый — до 3 страниц и останавливается после страницы, где встретился уже виденный лот (`stopAtKnownOffer`). Ошибка загрузки следующей страницы сохраняет уже полученные страницы; добор повторяется, пока не станет `complete`.
- `olx_seen_offers` хранит историю external id дольше ретеншена: удалённый ретеншном старый лот не воскрешается и не шлёт уведомление повторно.
- Целевые поиски:
  - без модели — `query=...` **без** `category_id`; старые лоты допускаются; нерелевантные не сохраняются;
  - ровно одна телефонная модель — `query=<название модели>` **с** `category_id`, телефонный разбор и оценка; остальные ограничения поиска (цена/память/состояние/ключевые слова) проверяет матчер;
  - первая страница планового прохода может ставить в очередь Telegram, дополнительные (до 4 страниц за проход на поиск с паузой 250 мс) — только in-app; курсор глубокого обхода хранится в meta (`query_watch_deep_offsets`), поэтому переживает перезапуск; немедленная проверка при создании поиска читает до 20 дополнительных страниц, пока не истечёт deadline (~8 с), и сохраняет курсор для фонового цикла; заполненная страница без `links.next` считается продолжением выдачи; ошибка глубокой страницы сохраняет уже полученные страницы и повторяет её смещение в следующий раз;
  - frontier (граница прочитанного по валидному `last_refresh_time`, в памяти цикла): если самая старая запись первой страницы новее границы (первая страница переполнилась между проходами или OLX отдал накопленный батч кэша), лёгкий проход дочитывает до 3 дополнительных страниц (пауза 250 мс) до достижения границы, а новые лоты с них тоже ставятся в очередь (`queue:true`) и не сдвигают курсор глубокого обхода. Ошибка страницы добора не сдвигает frontier и оставляет статус `ok` (403/429 → `blocked` с `Retry-After`, отмена — `error`), поэтому следующий проход повторит добор; после 3 страниц без достижения границы frontier двигается на newest с пометкой в `note`. В глубоком проходе `overflowPages=0`, поэтому переполненная первая страница frontier не сдвигает;
  - 403/429 (`OlxBlockedError`) останавливает весь batch и учитывает `Retry-After`; ошибка одного поиска не блокирует остальные.
- Дедупликация и алерты: существующему лоту новый поиск даёт только in-app `alert` (Telegram не ставится); телефонная лента может обогатить уже сохранённый generic-лот, сохраняя `id`, избранное/статус и алерты.
- Generic-модели вне каталога (`detectGenericModel`, ключи `g:*`) оцениваются только по OLX-компарам без приора: рынок = 80% средней OLX, диапазон 60–100%, сам лот исключается. Без компараров — `unknown`/«БЕЗ ОЦЕНКИ» и флаг `no_comps`, без выдуманной цены.
- Матчер: для PS распознаются `PS5`, `PS 5`, `пс 5`, `playstation 5`, `плейстешен 5`; проверяй поколение, чтобы PS4/игры/аксессуары не совпадали с PS5. Аналогично glued-токены (`playstation5`, `vivobook16`) не должны матчиться по общему префиксу.
- Оценка телефонов: компары нормализуются к «хорошее состояние, Алматы» и целевой памяти; выбросы вне 0,55–1,5 приора отбрасываются; при ≥3 точных по памяти используются только они; рынок = 0.8 × средняя OLX, диапазон 0.6–1.0. Вердикты: `deal` ≥ +14%, `fair` −8…+14%, `overpriced` < −8%, `suspicious` при высоком риске/среднем `too_cheap`/предоплате, `unknown` без оценки. Пороги и формулы — в `valuation.ts`/`ontology.ts`, не дублируй их в UI.

### Fast-режим

- Настройка глобальная: `meta.fast_mode` = `"1"` / `"0"`; пока ключа нет, действует `OLX_FAST_MODE` (`1`/`true`/`yes`/`on`, без учёта регистра). Явное сохранение из UI/API важнее env. Константы — только в `server/services/fastMode.ts`.
- `GET /api/fast-mode` → `{ enabled }`; `PATCH /api/fast-mode` принимает строго `{ enabled: boolean }` (иначе `400`), сохраняет meta и через `onFastModeChanged` будит оба цикла и диспетчер (`wake()`), без перезапуска ядра. В режиме Telegram/Mini App доступ к `/api/fast-mode` требует валидный `x-telegram-init-data` или `X-Sweep-Session`, как остальные `/api/*`; без авторизации — `401`. На бесплатном/истёкшем тарифе `GET /api/fast-mode` всегда `{ enabled: false }`, а `PATCH` отвечает `402` «Fast-режим доступен на платном тарифе»; бот на free отвечает «⚡ Fast-режим доступен только на платном тарифе. Откройте раздел «Подписка», чтобы оформить подписку.».
- В fast-режиме: телефонная лента — успешные проходы каждые 12 с (стартовый двухстраничный добор, `Retry-After`/бэкофф и лимиты сохраняются); query-цикл — стартовый/плановый полный проход (`scanPages` до 4 доп. страниц) по курсорам, затем лёгкие проходы только по первой странице каждые 15 с (курсоры глубокого обхода не двигаются) с frontier-добором до 3 доп. страниц при переполнении первой страницы, полный обход раз в 10 мин; диспетчер уведомлений — тик каждые 2 с вместо 30 с, лимит 3 сообщений за тик и правила повторов/тихих часов/дайджеста без изменений.
- `wake()` у циклов сбрасывает таймер и запускает проход сразу (если цикл занят — после текущего); у диспетчера немедленно проверяет очередь и пересчитывает интервал. Обычный режим без изменений.
- Fast-режим не обходит защиту OLX и не меняет обычные интервалы при выключенном переключателе; в UI это панель «Fast-режим» в «Настройках» (запросы только через `src/lib/api.ts`). В боте статус виден в `/status` и `/settings`, кнопка `fast_mode` в `/settings` переключает режим, команда `/fast` без аргумента переключает, а `/fast вкл/on/1` и `/fast выкл/off/0` задают явно; после изменения бот вызывает `onFastModeChanged` (в `runtime.ts` его общий обработчик будит циклы и диспетчер). Режим общий для локального пульта, Mini App и бота.

### Пользователи, БД и Telegram

- `DEFAULT_PROFILE_ID = "default"` — локальный пульт **и** Telegram-владелец (его числовой id через `resolveUserId` отображается в `default`). Все остальные хранятся под своим числовым Telegram id.
- Общая база объявлений и ingest; персональны только поиски, алерты (через `watchlists.user_id`), избранное/статусы, настройки уведомлений и очередь доставки.
- Избранное/статусы: у `default` — legacy-колонки `listings.favorite/status`; у остальных — `user_listing_states(user_id, listing_id)`. Запросы ленты должны учитывать `scope` и `NO_PERSONAL_LISTING_MARKS`.
- Настройки уведомлений и `last_digest_at` владельца — старые meta-ключи; у друзей — суффикс `:${scope}`. Состояния бота (`input`/`preview`) — так же. `notifications.dedupe_key`: владелец — `listing.id`, друг — `${scope}:${listing.id}`.
- Доставка строго в личный чат: `resolveTelegramTarget(db, mode, cipher, userId)` из `server/domain/telegram.ts`. Владелец — привязанный chat/legacy env; друг — `user_profiles.chat_id` только после контакта с ботом (`chat_id` пишется в `recordContact` при сообщении/нажатии, а не при входе через Mini App). Не отправляй чужие уведомления в чат владельца.
- Назначение владельца (`consumeTelegramPairingCode`) переносит данные числового id в `default` (`mergeUserIntoDefaultProfile`). Смена бота (`configureTelegramBot` с другим `bot.id`) и `removeTelegramConfiguration` очищают `chat_id` у всех профилей и снимают pending-уведомления; `disconnectTelegram` отвязывает владельца и снимает только его pending. Сами профили при этом сохраняются.
- Токен бота хранится только зашифрованным (`SecretCipher`: файловый AES-GCM на сервере, Electron `safeStorage`). Никогда не логируй и не возвращай токен, initData, pairing-код или содержимое `.secret.key`.
- Mini App auth: подпись `initData` проверяется HMAC (`WebAppData`); подписанный `initData` принимается любого возраста (только дата из будущего >300 с отклоняется). Сервер выдаёт скользящую сессию `<userId>.<exp>.<sig>` (HMAC, привязана к owner/chat, TTL 12 ч, продление через `X-Sweep-Session`). Без валидной подписи/сессии удалённый `/api/*` → 401 после настройки Mini App/личного бота (или при `SWEEP_REQUIRE_AUTH=1`); локальные админ-роуты (`/api/telegram/*` кроме status и transfer, diagnostics/updates/demo tick) доступны только напрямую с loopback.
- Кнопка меню бота — **одна общая** `App` (web_app) для всех, без индивидуального override; legacy-override владельца сбрасывается. Импорт настроек доступен и JSON-документом в бота, и кнопкой в Mini App.
- Валидация transfer-файла строгая: `sweep-transfer-v1.json`, тот же `mode`, лимит 1 МиБ, максимум `MAX_WATCHLISTS`; импорт добавляет отсутствующие поиски, применяет отметки и заменяет настройки уведомлений **только текущего** пользователя.

### Уведомления

- `shared/notifications.ts` — единственный источник валидации/правил: фильтр `all`/`deals` (`deals` пропускает `deal` и `suspicious`), включительный диапазон цены, порог скидки (`suspicious` обходит порог, `null`-скидка при пороге не проходит), тихие часы с переходом через полночь, приоритеты 1–3. `city: string | null` (`null` — все города) валидируется справочником `shared/cities.ts` (алиасы/слаги приводятся к каноническому имени) и проверяется `passesCity` в `qualifyListingNotification` для `alert` и `price_drop`; персональная настройка хранится как остальные (`:${scope}` у друзей). В боте выбор города — кнопка `🏙 Город` и экран `city` (`city:all`, `city:<slug>`); в UI — селект `#set-city`. Старые снимки синхронизации и файлы переноса без `city` читаются как `null`, лишние поля по-прежнему отклоняются.
- Очередь: дедуп по `dedupe_key` (pending-уведомление объединяет `watchlist_ids` и повышает приоритет), до 5 попыток с паузами 1/5/15/60/180 мин и `Retry-After`, TTL для статусов, дайджест до 10 сигналов, мгновенный режим до 3 сообщений за тик. Демо-отправка выключена, пока явно не задан `TELEGRAM_ALLOW_DEMO=1`. Внешние уведомления, дайджест и тестовая отправка доступны только при активной платной подписке профиля: на free/expired `enqueueListingNotification` не ставит записи, `POST /api/notifications/test`, `GET/POST /api/sync` и локальный `POST /api/sync/run` отвечают `402`, а pending-уведомления закрываются как `skipped` в `runSubscriptionMaintenance`/`enforceSubscriptionLimits`.
- `matchAndAlert(..., { queue: true })` ставит в очередь только после in-app алертов; ретро-проверка, добор и создание поиска идут с `queue: false`.
- История цены: `listing_price_history(listing_id, price, old_price, observed_at, kind)` только с `initial`/`drop`/`rise`; `insertListing` пишет `initial`, удаление лота чистит историю триггером, старые БД добиваются идемпотентно. Изменение существующего лота идёт через `applyListingPrice` (`server/services/priceHistory.ts`): пересчёт оценки, запись истории и `price_drop` в очередь только при снижении и активном алерте на этот лот; ключ дедупа включает лот, время и обе цены (с префиксом пользователя), рост только пишется в историю. Старую цену и процент снижения показывают лента и карточка в Mini App, журнал совпадений (`AlertRow` в `WatchlistsView.tsx`, хелпер `formatPriceDropPct` в `src/lib/format.ts`) и ответы бота `/alerts` и `/favorites` (`formatListingLine` в `telegramBot.ts`).

### Подписка, платежи и админка

- Владелец/админ — только `meta['telegram.owner_user_id']` (`getOwnerUserId`, `isAdminTelegramUser`); владелец в `resolveUserId` отображается в `default`, остальные Telegram-пользователи — под своим числовым id. Бесплатный тариф привязан к локальному профилю `default` без аккаунта.
- `FREE_MAX_ACTIVE_WATCHLISTS = 1`: при `POST /api/watchlists` сверх лимита поиск создаётся `active=0` с `pausedByLimit: true` (ретро-матчинг пропускается); `PATCH` с `active: true` при другом активном → `409 { error, code: "watchlist_limit" }` с текстом «На бесплатном тарифе активен только один поиск. Поставьте другой на паузу или оформите подписку SWEEP (24).»; `reconcileWatchlistLimit` оставляет самый новый активный (`created_at DESC, id DESC`), `runSubscriptionMaintenance`/`enforceSubscriptionLimits` применяют лимит и скипают pending. На paid активных поисков безлимит (общий лимит 40 сохранённых).
- Gating: `sync`, `notifications` (включая `price_drop`), дайджест и fast-режим — только paid (`402`); `GET/POST /api/sync` free → `402` «Синхронизация доступна на платном тарифе», локальный `POST /api/sync/run` free → `402`, paid без привязки → `409`; `/api/devices` без гейта; `POST /api/notifications/test` free → `402`.
- Тариф: `meta['subscription.tariff']` (+ `subscription.tariff_updated_at`), дефолты `DEFAULT_TARIFF_SETTINGS` (600 Stars, 4 500 ₸, 30 дней, напоминание за 3 дня, `kaspiRecipient: "SWEEP (24)"`, телефон пуст, реквизиты с просьбой указать Telegram ID в комментарии). Меняется только через `PATCH /api/admin/settings` (`normalizeTariffSettings`/`mergeTariffSettings`, лимиты `SUBSCRIPTION_LIMITS`, аудит только при реальных изменениях).
- Продление только ручное, без автопродления и триала; после окончания данные сохраняются, платные функции отключаются, остаётся 1 активный поиск. `runSubscriptionMaintenance` запускается на старте и раз в 60 с (single-flight, abort в `close()`), сам шлёт напоминания (`getDueSubscriptionReminders` → `formatSubscriptionReminder` → `markSubscriptionReminderSent`: не-retryable `400` логируется и не повторяется, retryable повторяются; бот напоминания не дублирует).
- Telegram Stars: счёт создаёт бот (`sendInvoice` по callback `sub:stars`), `createStarsInvoice` отменяет прежние pending Stars-счета, payload `sw24_<36hex>`; `verifyStarsPreCheckout` и `completeStarsPayment` идемпотентны по `telegram_payment_charge_id`, при несовпадении суммы/валюты — `stars_mismatch` без активации; активация на `payment.days` от `max(now, expiresAt)` с сохранением начала и последнего платежа.
- Kaspi: только официальные `https://kaspi.kz` / `https://*.kaspi.kz`; неофициальный «kaspi»-домен → rejected + `unofficial_domain` + бан; ручные (photo/document/manual) → `pending` + `manual_review` (без OCR); авто-проверка: operationId → amount → date (не старше 30 дней, не в будущем) → публичная страница (таймаут 8 с, только официальные редиректы; ошибки/сеть/без `fetchImpl` → `unverified` + `public_page_unverified`); дубль своего чека → `{ok:true,duplicate:true}`, чужого (по уникальному активному `operation_id`/`fingerprint`) → rejected + бан; забаненному — `403`; все отказы пишутся в `payments` как `rejected`. `POST /api/subscription/kaspi` принимает только ключи `text,url,kind(text|url|qr|photo|document|manual),fileId,fileName,mimeType,fingerprint,manual`.
- Админка `/admin`: `GET /api/subscription` отдаёт `isAdmin`; все `/api/admin/*` требуют Telegram-личность владельца (без `req.telegramUserId` → `401`, не владелец → `403`) даже локально (`default` без заголовков админку не открывает). `adminReviewPayment`: `status !== "pending"` → `409` «Платёж уже обработан» раньше проверки бана, забаненный → `409` «Пользователь забанен — сначала снимите бан»; `banUser` отключает paid, отменяет pending и применяет free-лимит; после grant/revoke/ban/unban/approve вызывается `onSubscriptionChanged`, reject — без вызова. Каждое изменение пишется в `admin_audit`.

### API, UI и desktop

- Все ошибки API — `{ error: string }`; входные параметры валидируются до запросов к БД. DTO и контракты держи в `shared/types.ts` / `shared/*`, не дублируй в UI.
- `src/lib/api.ts` — единственная точка fetch; таймаут 12 с, заголовки Telegram/сессии и обновление сессии из `X-Sweep-Session` уже встроены. Новые методы добавляй туда, а не используй `fetch` в компонентах.
- UI должен работать в Mini App и на ширине ~390 px, в светлой и тёмной темах; иконки-кнопки — с `aria-label`; пользовательские строки экранируй (Telegram HTML — `esc`/`safeTelegramUrl`, только https и `olx.kz`).
- Desktop: `startRadar()` возвращает `startIngest/stopIngest/close`; закрытие окна в фоне прячет в трей, а не глушит ingest. `desktop/main.cjs` и `preload.cjs` не покрыты автотестами — изменения проверяй smoke-тестом упакованного приложения (трей, фон, автозапуск, явный выход, обновление). Desktop использует `electron net.fetch` для OLX и GitHub.
- Обновление desktop — только portable ZIP с проверкой SHA-256 и откатом; веб-версия ничего не скачивает/не устанавливает и не имеет install-роутов.
- Access-состояние нейтральное (`shared/capabilities.ts`): ключ уровня `beta` отображается как «РЕЛИЗ» / «Релиз 1.0» (`VersionBadge` в UI, `ACCESS_LEVEL_META.beta`), 17 возможностей (14 implemented + 3 planned: `cloud.monitoring`, `cloud.sync`, `bot.official` остаются `planned`); контракт включает только implemented. Фактические ограничения тарифа (free/paid, лимит поисков, sync, уведомления, дайджест, fast-режим) применяются слоем подписки (`subscriptions.ts`/`payments.ts`), а не `shared/capabilities.ts`. Не ломай этот контракт.

## Тесты и правки

- Тесты лежат рядом с кодом: `server/domain/*.test.ts`, `server/ingest/olx.test.ts`, `server/services/*.test.ts`, `server/routes/*.test.ts`, `server/app*.test.ts`, `server/runtime*.test.ts`, `shared/*.test.ts`, `src/**/*.test.ts`, `desktop/*.test.ts` (Windows-only PowerShell-тесты помечены/пропускаются на других ОС).
- HTTP-тесты — через `buildApp(...).inject(...)` и `openDb(":memory:")`; для OLX/Telegram подменяй `fetchImpl`, `now`, `SecretCipher`. Проверяй миграции старых БД и изоляцию пользователей при изменении схемы/запросов.
- При изменении схемы: добавляй колонку/таблицу в `SCHEMA` **и** идемпотентно в `migrateSchema` (старые БД должны открываться без потери данных). Транзакции — только через `withTransaction` (вложенность на SAVEPOINT).
- После правок запусти `npm run typecheck`, `npm test`, `npm run build`; для desktop-кода также `npm run desktop:build` и smoke-проверку. В отчёте указывай фактические числа тестов: жёстко зашитые счётчики в README/CONTRIBUTING могут отставать.
- Если меняешь поведение, версию, счётчики тестов или пользовательские возможности — обнови `README.md`, `README.ru.md`, `src/pages/console/ManualView.tsx`, `CHANGELOG.md` по правилам `CONTRIBUTING.md`.
- В рабочей копии могут быть чужие незакоммиченные изменения (в том числе `TelegramConnect*`, `valuation`, `genericModel`, мультиюзер): проверяй `git status`/`git diff`, не откатывай и не переформатируй несвязанные файлы. Не коммить без явной просьбы.
- Никогда не добавляй в репозиторий `data/`, `*.db`, `.env`, логи, реальные объявления/личные данные, токены и абсолютные локальные пути. Не обходи CAPTCHA/защиту OLX и не добавляй автоматические сообщения продавцам.
