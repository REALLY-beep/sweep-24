import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowUpRight, Check, RefreshCw, ShieldCheck, Sparkles, Star, TriangleAlert, X } from "lucide-react";
import {
  DAY_MS,
  PAYMENT_PROVIDER_LABELS,
  RISK_FLAG_LABELS,
  SUBSCRIPTION_STATUS_LABELS,
  formatUsdtAmount,
  type KaspiReceiptInput,
  type PaymentDTO
} from "../../shared/subscription";
import {
  TELEGRAM_OFFICIAL_BOT_STARS_URL,
  TELEGRAM_OFFICIAL_BOT_USERNAME
} from "../../shared/telegram";
import { api } from "../lib/api";
import { cx, formatDateTime, formatNumber } from "../lib/format";
import { openExternalUrl } from "../lib/telegram";
import { usePolling } from "../lib/usePolling";
import { Led, Screw } from "./ui";

export interface PickedReceiptFile {
  name: string;
  type: string;
  size: number;
  lastModified?: number;
  arrayBuffer: () => Promise<ArrayBuffer>;
}

export type KaspiInputResult =
  | { ok: true; input: KaspiReceiptInput }
  | { ok: false; error: string };

/** Вид чека по типу файла: изображение — фото, всё остальное (PDF) — документ. */
export function receiptKindForFile(file: { name: string; type: string }): "photo" | "document" {
  if (file.type.toLowerCase().startsWith("image/")) return "photo";
  return "document";
}

async function fingerprintFile(file: PickedReceiptFile): Promise<string> {
  try {
    if (typeof crypto !== "undefined" && crypto.subtle) {
      const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
      return Array.from(new Uint8Array(digest))
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("");
    }
  } catch {
    // Ниже — резервный отпечаток по метаданным файла.
  }
  return `local:${file.name}:${file.size}:${file.lastModified ?? 0}`;
}

/**
 * Собирает тело запроса Kaspi-чека из полей формы. Файл не загружается на сервер:
 * передаются имя, тип, вид и SHA-256 отпечаток — как у фото/PDF, присланных боту.
 * Форма Kaspi временно скрыта из интерфейса (оставлена для будущего включения).
 */
export async function buildKaspiReceiptInput(args: {
  text: string;
  url: string;
  file: PickedReceiptFile | null;
}): Promise<KaspiInputResult> {
  const text = args.text.trim();
  const url = args.url.trim();
  if (!text && !url && !args.file) {
    return { ok: false, error: "Пришлите текст, ссылку или файл чека Kaspi." };
  }
  if (args.file) {
    const kind = receiptKindForFile(args.file);
    const input: KaspiReceiptInput = {
      kind,
      fileName: args.file.name,
      mimeType: args.file.type || (kind === "document" ? "application/pdf" : "application/octet-stream"),
      fingerprint: await fingerprintFile(args.file),
      manual: true
    };
    if (text) input.text = text;
    if (url) input.url = url;
    return { ok: true, input };
  }
  const input: KaspiReceiptInput = {};
  if (text) input.text = text;
  if (url) input.url = url;
  if (url && !text) input.kind = "url";
  else if (text && !url && /^https?:\/\/\S+$/i.test(text)) input.kind = "url";
  else input.kind = "text";
  return { ok: true, input };
}

function paymentAmount(payment: PaymentDTO): string {
  if (payment.currency === "XTR") return `${formatNumber(payment.amount)} ⭐`;
  if (payment.currency === "USDT") return formatUsdtAmount(payment.amount);
  return `${formatNumber(payment.amount)} ₸`;
}

function PaymentHistory({ payments }: { payments: PaymentDTO[] }) {
  if (payments.length === 0) return <p className="setfield__hint">Платежей Stars пока нет.</p>;
  return (
    <ul className="sublist">
      {payments.map((payment) => (
        <li key={payment.id} className="sublist__row">
          <div className="sublist__head">
            <span className="sublist__title">
              {PAYMENT_PROVIDER_LABELS[payment.provider] ?? payment.provider} · {paymentAmount(payment)} ·{" "}
              {payment.days} дн.
            </span>
            <span className={cx("pill", `pill--${payment.status}`)}>
              {SUBSCRIPTION_STATUS_LABELS[payment.status] ?? payment.status}
            </span>
          </div>
          <div className="sublist__meta">
            <span>№{payment.id}</span>
            <span>{formatDateTime(payment.createdAt)}</span>
            {payment.operationId && <span className="mono">операция {payment.operationId}</span>}
          </div>
          {payment.note && <p className="sublist__note">{payment.note}</p>}
          {payment.riskFlags.length > 0 && (
            <p className="sublist__flags">
              {payment.riskFlags.map((flag) => RISK_FLAG_LABELS[flag] ?? flag).join(" · ")}
            </p>
          )}
        </li>
      ))}
    </ul>
  );
}

/**
 * Декоративная орбитальная сцена Stars: приборная шкала, две встречные орбиты
 * и пульсирующее ядро. Вся анимация — на CSS, без JS-таймеров и растровых ассетов.
 */
function StarsOrbit() {
  return (
    <svg className="suborbit" viewBox="0 0 240 240" aria-hidden="true" focusable="false">
      <circle cx="120" cy="120" r="112" className="suborbit__ticks" />
      <circle cx="120" cy="120" r="100" className="suborbit__ring" />
      <circle cx="120" cy="120" r="87" className="suborbit__sweep" />
      <circle cx="120" cy="120" r="74" className="suborbit__ring suborbit__ring--dashed" />
      <circle cx="120" cy="120" r="46" className="suborbit__ring suborbit__ring--inner" />
      <circle cx="120" cy="120" r="100" className="suborbit__orbit suborbit__orbit--a" />
      <circle cx="120" cy="120" r="74" className="suborbit__orbit suborbit__orbit--b" />
      <g transform="translate(120 120)">
        <circle cx="0" cy="0" r="30" className="suborbit__aura" />
        <path
          className="suborbit__core"
          d="M0 -17 C2.2 -6 6 -2.2 17 0 C6 2.2 2.2 6 0 17 C-2.2 6 -6 2.2 -17 0 C-6 -2.2 -2.2 -6 0 -17 Z"
        />
      </g>
    </svg>
  );
}

/** Панель подписки SWEEP (24): тариф, срок и оплата Telegram Stars через бота. */
export function SubscriptionPanel() {
  const subscription = usePolling(api.subscription, 8000, []);
  const payments = usePolling(api.subscriptionPayments, 15000, []);
  const info = subscription.data;
  const paid = info?.plan === "paid";
  const hasInfo = info != null;
  const wasPaidRef = useRef<boolean | null>(null);
  const [celebrate, setCelebrate] = useState(false);

  // Одноразовый праздничный импульс, когда подписка впервые становится активной
  // (например, после оплаты Stars в Telegram и очередного опроса).
  useEffect(() => {
    if (!hasInfo) return;
    const previous = wasPaidRef.current;
    wasPaidRef.current = paid;
    if (previous !== false || !paid) return;
    setCelebrate(true);
    const timer = window.setTimeout(() => setCelebrate(false), 2600);
    return () => window.clearTimeout(timer);
  }, [hasInfo, paid]);

  const features: { label: string; on: boolean }[] = info
    ? [
        { label: "Безлимит активных поисков", on: info.features.unlimitedWatchlists },
        { label: "Синхронизация ПК ↔ сервер", on: info.features.sync },
        { label: "Telegram-уведомления", on: info.features.telegramNotifications },
        { label: "Дайджест", on: info.features.digest },
        { label: "Fast-режим", on: info.features.fastMode }
      ]
    : [];

  const tariff = info?.tariff;
  const maxActive = info?.limits.maxActiveWatchlists;
  const periodMs =
    subscriptionPeriodMs(info?.startedAt ?? null, info?.expiresAt ?? null) ||
    (tariff ? tariff.durationDays * DAY_MS : DAY_MS);
  const leftPct =
    paid && info && periodMs > 0
      ? Math.max(0, Math.min(100, Math.round((info.remainingMs / periodMs) * 100)))
      : 0;
  const starsPayments = payments.data?.items.filter((payment) => payment.provider === "stars") ?? [];

  return (
    <section className="panel setpanel subpanel" aria-labelledby="set-subscription-title">
      <Screw className="panel__screw panel__screw--tl" />
      <Screw className="panel__screw panel__screw--tr" />
      <Screw className="panel__screw panel__screw--bl" />
      <Screw className="panel__screw panel__screw--br" />
      <div className="panel__head">
        <div>
          <span className="mono-label">СЕКЦИЯ 04.0 / ПОДПИСКА</span>
          <h2 id="set-subscription-title" className="panel__title">
            Подписка SWEEP (24)
          </h2>
        </div>
        <span className={cx("subchip", paid && "subchip--paid")}>
          <span className="subchip__dot" aria-hidden="true" />
          {info ? (paid ? "ПЛАТНЫЙ ТАРИФ" : "БЕСПЛАТНЫЙ ТАРИФ") : "ЗАГРУЗКА…"}
        </span>
      </div>

      {!info && subscription.loading && (
        <div className="statebox statebox--inline" role="status">
          <span className="spinner" aria-hidden="true" />
          <p className="mono-label">ЗАГРУЗКА ПОДПИСКИ…</p>
        </div>
      )}
      {!info && subscription.error && (
        <div className="statebox statebox--inline">
          <h3>ПОДПИСКА НЕДОСТУПНА</h3>
          <p>{subscription.error}</p>
          <button type="button" className="btn btn--sm btn--ink" onClick={subscription.refresh}>
            <RefreshCw size={13} aria-hidden="true" /> ПОВТОРИТЬ
          </button>
        </div>
      )}

      {info && tariff && (
        <>
          {info.banned && (
            <div className="notice notice--err" role="alert">
              <TriangleAlert size={15} aria-hidden="true" />
              <span>
                Доступ к платным функциям ограничен: {info.banReason ?? "аккаунт заблокирован"}. Причина — в
                админ-панели или у владельца бота @{TELEGRAM_OFFICIAL_BOT_USERNAME}.
              </span>
            </div>
          )}

          <div className={cx("subhero", paid && "subhero--paid", celebrate && "subhero--celebrate")}>
            {celebrate && (
              <p className="subcelebrate" role="status">
                <Sparkles size={14} aria-hidden="true" />
                Подписка активирована — платные функции включены
              </p>
            )}
            <div className="subhero__price">
              <div className="subhero__stage" aria-hidden="true">
                <StarsOrbit />
                <span className="subhero__burst" />
                <span className="subhero__burst subhero__burst--b" />
              </div>
              <div className="subhero__copy">
                <span className="mono-label subhero__eyebrow">
                  <span className="subhero__signal" aria-hidden="true" />
                  TELEGRAM STARS · РАЗОВЫЙ ПЛАТЁЖ
                </span>
                <p
                  className="subhero__amount"
                  aria-label={`${formatNumber(info.price.stars)} звёзд за ${info.price.durationDays} дней`}
                >
                  <span>{formatNumber(info.price.stars)}</span>
                  <Star className="subhero__star" size={40} fill="currentColor" strokeWidth={1.5} aria-hidden="true" />
                </p>
                <p className="subhero__term">
                  за {info.price.durationDays} дн. <span>·</span> {paid ? "продление вручную" : "без автопродления"}
                </p>
              </div>
            </div>

            <div className="subhero__status">
              <span className="mono-label subhero__statuslabel">
                <Led tone={paid ? "red" : "dim"} pulse={paid} />
                {paid ? "ТЕКУЩИЙ ПЕРИОД" : "ЧТО СЕЙЧАС"}
              </span>
              {paid && info.expiresAt != null ? (
                <>
                  <div className="substatus">
                    <strong className="substatus__days">
                      {info.daysLeft} <span>дн.</span>
                    </strong>
                    <span className="substatus__until">до {formatDateTime(info.expiresAt)}</span>
                  </div>
                  <div
                    className="subprogress"
                    role="progressbar"
                    aria-label="Остаток подписки"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={leftPct}
                  >
                    <span className="subprogress__fill" style={{ width: `${leftPct}%` }} />
                  </div>
                  <p className="subhero__note">
                    Подписка активна · осталось {leftPct}% периода. После окончания данные сохранятся, платные
                    функции отключатся, а активным останется один поиск.
                  </p>
                </>
              ) : (
                <>
                  <strong className="substatus__free">
                    {info.expiresAt != null ? "Подписка истекла" : "Подписка не активна"}
                  </strong>
                  <div className="subprogress subprogress--idle" aria-hidden="true" />
                  <p className="subhero__note">
                    {info.expiresAt != null
                      ? `Срок истёк ${formatDateTime(info.expiresAt)} — поиски и настройки сохранены. `
                      : "Бесплатно доступны лента, оценка лотов, риск-флаги и один активный поиск. "}
                    Платные функции включаются сразу после оплаты Stars.
                  </p>
                </>
              )}
            </div>
          </div>

          <div className="subcta">
            <button
              type="button"
              className="btn btn--primary btn--lg subcta__btn"
              onClick={() => openExternalUrl(TELEGRAM_OFFICIAL_BOT_STARS_URL)}
            >
              <Star className="subcta__star" size={16} fill="currentColor" aria-hidden="true" />
              <span className="subcta__label">
                {paid
                  ? `ПРОДЛИТЬ НА ${info.price.durationDays} ДН. · ${formatNumber(info.price.stars)} ⭐`
                  : `ОПЛАТИТЬ ${formatNumber(info.price.stars)} ⭐ В TELEGRAM`}
              </span>
              <ArrowUpRight className="subcta__arrow" size={17} aria-hidden="true" />
            </button>
            <p className="subcta__hint">
              Откроется бот @{TELEGRAM_OFFICIAL_BOT_USERNAME} и сразу пришлёт счёт на{" "}
              {formatNumber(info.price.stars)} ⭐. Подтвердите оплату в Telegram — подписка активируется сразу.
              Автопродления нет.
            </p>
          </div>

          <ol className="substeps" aria-label="Как оплатить Telegram Stars">
            <li>
              <span className="substeps__num">01</span>
              <span>Нажмите кнопку — бот пришлёт счёт</span>
            </li>
            <li>
              <span className="substeps__num">02</span>
              <span>Подтвердите {formatNumber(info.price.stars)} ⭐ в окне Telegram</span>
            </li>
            <li>
              <span className="substeps__num">03</span>
              <span>Подписка активна сразу, продление ручное</span>
            </li>
          </ol>

          <p className="setfield__hint subpanel__hint">
            Нужно пополнить Stars? Откройте в Telegram «Настройки → Telegram Stars» или официальный @PremiumBot.
          </p>

          <dl className="sourcelist setlist subfacts">
            <div>
              <dt>Тариф</dt>
              <dd>
                {paid
                  ? "Платный · безлимит поисков и все функции"
                  : "Бесплатный · активен только 1 поиск"}
              </dd>
            </div>
            <div>
              <dt>Срок</dt>
              <dd>
                {paid && info.expiresAt != null
                  ? `действует до ${formatDateTime(info.expiresAt)} · осталось ${info.daysLeft} дн.`
                  : info.expiresAt != null
                    ? `истёк ${formatDateTime(info.expiresAt)}`
                    : "подписка не активна"}
              </dd>
            </div>
            <div>
              <dt>Активные поиски</dt>
              <dd>
                {info.limits.activeWatchlists} из {maxActive == null ? "∞" : maxActive} · всего{" "}
                {info.limits.totalWatchlists}
              </dd>
            </div>
            <div>
              <dt>Продление</dt>
              <dd>только вручную · автопродления нет</dd>
            </div>
          </dl>

          <p className="setfield__hint subpanel__hint">
            {paid
              ? "Платный тариф активен: безлимит активных поисков, синхронизация ПК↔сервер, Telegram-уведомления, дайджест и fast-режим."
              : "На бесплатном тарифе работает локальный пульт и лента, а активным может быть только один поиск — новые создаются на паузе. После окончания подписки данные сохраняются, платные функции отключаются, активным остаётся один поиск."}
          </p>

          <ul className="subfeatures" aria-label="Функции тарифа">
            {features.map((feature) => (
              <li key={feature.label} className={cx("subfeatures__item", feature.on && "is-on")}>
                {feature.on ? (
                  <Check size={13} aria-hidden="true" />
                ) : (
                  <X size={13} aria-hidden="true" />
                )}
                <span>{feature.label}</span>
                <span className="subfeatures__state">{feature.on ? "вкл" : "выкл"}</span>
              </li>
            ))}
          </ul>

          <section className="subhistory" aria-labelledby="sub-history-title">
            <h3 id="sub-history-title" className="subhistory__title">
              История платежей
            </h3>
            {payments.data ? (
              <PaymentHistory payments={starsPayments} />
            ) : payments.loading ? (
              <p className="setfield__hint">Загружаем историю платежей…</p>
            ) : (
              <p className="setfield__hint">{payments.error ?? "История платежей недоступна."}</p>
            )}
          </section>

          {info.isAdmin && (
            <div className="subadmin">
              <Link to="/admin" className="btn btn--outline btn--sm">
                <ShieldCheck size={13} aria-hidden="true" /> ОТКРЫТЬ АДМИН-ПАНЕЛЬ
              </Link>
            </div>
          )}
        </>
      )}
    </section>
  );
}

function subscriptionPeriodMs(startedAt: number | null, expiresAt: number | null): number {
  if (startedAt == null || expiresAt == null) return 0;
  return expiresAt > startedAt ? expiresAt - startedAt : 0;
}
