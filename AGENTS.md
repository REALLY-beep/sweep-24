# AGENTS.md — SWEEP (24)

Короткая карта проекта для AI-агентов. Прочитай до изменений. Пользовательские детали — в `README.ru.md` / `README.md`, правила вклада — в `CONTRIBUTING.md`.

## Что это

- **SWEEP (24) 0.8.6** — монитор объявлений OLX.kz: веб-пульт (Fastify + SQLite) и Windows-приложение (Electron). Оба используют общее ядро `startRadar()` из `server/runtime.ts`.
- Стек: Node.js **24+** (встроенный `node:sqlite`, без ORM), TypeScript strict, Fastify 5, React 19 + Vite 8, Electron 45, Vitest 4, Zod.
- UI, пользовательские тексты и большинство комментариев — на русском; идентификаторы — латиницей. Следуй стилю редактируемого файла.
- `server/`, `shared/`, `src/` — основной код; `desktop/*.cjs` — Electron; `dist/`, `desktop/build/`, `desktop/dist/`, `build/`, `release/` — генерируемые (git-ignored).

## Команды

```bash
npm ci
npm run typecheck     # tsc --noEmit, strict + noUnused*
npm test              # Vitest, офлайн; сейчас ориентир 32 файла / 403 теста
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
| `server/app.ts` | Fastify-маршруты `/api/*`, валидация запросов, DTO, security-заголовки/CSP, Telegram-роуты. |
| `server/apiAuth.ts` | Доступ к `/api`: прямой локальный запрос vs Telegram initData / `X-Sweep-Session`; продление сессии. |
| `server/db.ts` | SQLite-схема, идемпотентные миграции (`migrateSchema`), `openDb`, `withTransaction` (вложенные SAVEPOINT), низкоуровневые запросы, `ru_lower`. |
| `server/domain/` | Логика без HTTP: `normalize.ts` (разбор фраз), `matcher.ts`, `valuation.ts`, `alerts.ts`, `genericModel.ts` (модели вне каталога `g:*`), `telegram.ts` (формат/отправка, `resolveTelegramTarget`, `safeTelegramUrl`), `telegramAuth.ts`, `ontology.ts`, `text.ts`, `seed.ts`, `demo.ts`. |
| `server/ingest/olx.ts` | `OlxKzAdapter`, `parseOlxApiBatch`, `pollOlxOnce`, обогащение generic-лотов телефонной лентой, `sort_by`, пагинация, `seen_offers`. |
| `server/ingest/simulator.ts` | Демо-поток, синтетические лоты, запись `crawl_runs`. |
| `server/services/queries.ts` | Чтение/запись ленты, поисков, алертов, статистики и покрытия с учётом пользователя. |
| `server/services/profiles.ts` | Профили Telegram, `resolveUserId`, `DEFAULT_PROFILE_ID = "default"`, перенос данных в владельца. |
| `server/services/queryWatch.ts` | Текстовые и одномодельные целевые поиски OLX: матчинг, дедупликация, тихий добор, глубокие страницы, цикл. |
| `server/services/notifications.ts` | Настройки/очередь/диспетчер Telegram на пользователя: приоритеты, тихие часы, дайджест, повторы. |
| `server/services/telegramBot.ts` | Long-polling бота, команды/кнопки, состояния ввода, импорт/экспорт, общая кнопка `App`. |
| `server/services/telegramConnection.ts` | Токен бота (шифрование), привязка владельца, отвязка, Mini App URL, статус подключения. |
| `server/services/telegramTransfer.ts` | Валидация и импорт/экспорт `sweep-transfer-v1.json` по профилю. |
| `server/services/capabilities.ts`, `diagnostics.ts`, `updates.ts`, `secretCipher.ts` | Нейтральный access-контракт, самодиагностика, проверка релизов GitHub, AES-256-GCM ключ сервера. |
| `shared/` | Контракты/DTO и чистая логика для сервера и UI: `types.ts`, `notifications.ts`, `telegram.ts`, `capabilities.ts`. **Без Node-only импортов.** |
| `src/` | React-пульт: `pages/console/*`, компоненты, `lib/api.ts` (все запросы), `lib/telegram.ts` (initData/сессия), стили. |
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
  - 403/429 (`OlxBlockedError`) останавливает весь batch и учитывает `Retry-After`; ошибка одного поиска не блокирует остальные.
- Дедупликация и алерты: существующему лоту новый поиск даёт только in-app `alert` (Telegram не ставится); телефонная лента может обогатить уже сохранённый generic-лот, сохраняя `id`, избранное/статус и алерты.
- Generic-модели вне каталога (`detectGenericModel`, ключи `g:*`) оцениваются только по OLX-компарам без приора: рынок = 80% средней OLX, диапазон 60–100%, сам лот исключается. Без компараров — `unknown`/«БЕЗ ОЦЕНКИ» и флаг `no_comps`, без выдуманной цены.
- Матчер: для PS распознаются `PS5`, `PS 5`, `пс 5`, `playstation 5`, `плейстешен 5`; проверяй поколение, чтобы PS4/игры/аксессуары не совпадали с PS5. Аналогично glued-токены (`playstation5`, `vivobook16`) не должны матчиться по общему префиксу.
- Оценка телефонов: компары нормализуются к «хорошее состояние, Алматы» и целевой памяти; выбросы вне 0,55–1,5 приора отбрасываются; при ≥3 точных по памяти используются только они; рынок = 0.8 × средняя OLX, диапазон 0.6–1.0. Вердикты: `deal` ≥ +14%, `fair` −8…+14%, `overpriced` < −8%, `suspicious` при высоком риске/среднем `too_cheap`/предоплате, `unknown` без оценки. Пороги и формулы — в `valuation.ts`/`ontology.ts`, не дублируй их в UI.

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

- `shared/notifications.ts` — единственный источник валидации/правил: фильтр `all`/`deals` (`deals` пропускает `deal` и `suspicious`), включительный диапазон цены, порог скидки (`suspicious` обходит порог, `null`-скидка при пороге не проходит), тихие часы с переходом через полночь, приоритеты 1–3.
- Очередь: дедуп по `dedupe_key` (pending-уведомление объединяет `watchlist_ids` и повышает приоритет), до 5 попыток с паузами 1/5/15/60/180 мин и `Retry-After`, TTL для статусов, дайджест до 10 сигналов, мгновенный режим до 3 сообщений за тик. Демо-отправка выключена, пока явно не задан `TELEGRAM_ALLOW_DEMO=1`.
- `matchAndAlert(..., { queue: true })` ставит в очередь только после in-app алертов; ретро-проверка, добор и создание поиска идут с `queue: false`.

### API, UI и desktop

- Все ошибки API — `{ error: string }`; входные параметры валидируются до запросов к БД. DTO и контракты держи в `shared/types.ts` / `shared/*`, не дублируй в UI.
- `src/lib/api.ts` — единственная точка fetch; таймаут 12 с, заголовки Telegram/сессии и обновление сессии из `X-Sweep-Session` уже встроены. Новые методы добавляй туда, а не используй `fetch` в компонентах.
- UI должен работать в Mini App и на ширине ~390 px, в светлой и тёмной темах; иконки-кнопки — с `aria-label`; пользовательские строки экранируй (Telegram HTML — `esc`/`safeTelegramUrl`, только https и `olx.kz`).
- Desktop: `startRadar()` возвращает `startIngest/stopIngest/close`; закрытие окна в фоне прячет в трей, а не глушит ingest. `desktop/main.cjs` и `preload.cjs` не покрыты автотестами — изменения проверяй smoke-тестом упакованного приложения (трей, фон, автозапуск, явный выход, обновление). Desktop использует `electron net.fetch` для OLX и GitHub.
- Обновление desktop — только portable ZIP с проверкой SHA-256 и откатом; веб-версия ничего не скачивает/не устанавливает и не имеет install-роутов.
- Access-состояние нейтральное (`shared/capabilities.ts`): бета, все реализованные возможности открыты, без аккаунтов/платежей/гейтинга. Не ломай этот контракт.

## Тесты и правки

- Тесты лежат рядом с кодом: `server/domain/*.test.ts`, `server/ingest/olx.test.ts`, `server/services/*.test.ts`, `server/app*.test.ts`, `server/runtime*.test.ts`, `shared/*.test.ts`, `src/**/*.test.ts`, `desktop/*.test.ts` (Windows-only PowerShell-тесты помечены/пропускаются на других ОС).
- HTTP-тесты — через `buildApp(...).inject(...)` и `openDb(":memory:")`; для OLX/Telegram подменяй `fetchImpl`, `now`, `SecretCipher`. Проверяй миграции старых БД и изоляцию пользователей при изменении схемы/запросов.
- При изменении схемы: добавляй колонку/таблицу в `SCHEMA` **и** идемпотентно в `migrateSchema` (старые БД должны открываться без потери данных). Транзакции — только через `withTransaction` (вложенность на SAVEPOINT).
- После правок запусти `npm run typecheck`, `npm test`, `npm run build`; для desktop-кода также `npm run desktop:build` и smoke-проверку. В отчёте указывай фактические числа тестов: жёстко зашитые счётчики в README/CONTRIBUTING могут отставать.
- Если меняешь поведение, версию, счётчики тестов или пользовательские возможности — обнови `README.md`, `README.ru.md`, `src/pages/console/ManualView.tsx`, `CHANGELOG.md` по правилам `CONTRIBUTING.md`.
- В рабочей копии могут быть чужие незакоммиченные изменения (в том числе `TelegramConnect*`, `valuation`, `genericModel`, мультиюзер): проверяй `git status`/`git diff`, не откатывай и не переформатируй несвязанные файлы. Не коммить без явной просьбы.
- Никогда не добавляй в репозиторий `data/`, `*.db`, `.env`, логи, реальные объявления/личные данные, токены и абсолютные локальные пути. Не обходи CAPTCHA/защиту OLX и не добавляй автоматические сообщения продавцам.
