import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { Check, RefreshCw, ShieldCheck, Star, TriangleAlert, X } from "lucide-react";
import {
  PAYMENT_PROVIDER_LABELS,
  RISK_FLAG_LABELS,
  SUBSCRIPTION_STATUS_LABELS,
  formatUsdtAmount,
  type KaspiReceiptInput,
  type PaymentDTO,
  type UsdtInvoiceDTO
} from "../../shared/subscription";
import { TELEGRAM_OFFICIAL_BOT_URL, TELEGRAM_OFFICIAL_BOT_USERNAME } from "../../shared/telegram";
import { api, ApiError } from "../lib/api";
import { cx, formatDateTime, formatNumber } from "../lib/format";
import { openExternalUrl } from "../lib/telegram";
import { usePolling } from "../lib/usePolling";
import { Screw } from "./ui";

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
  if (payments.length === 0) return <p className="setfield__hint">Платежей пока нет.</p>;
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

/** Панель подписки SWEEP (24): тариф, срок, оплата Stars через бота и Kaspi-чек. */
export function SubscriptionPanel() {
  const subscription = usePolling(api.subscription, 8000, []);
  const payments = usePolling(api.subscriptionPayments, 15000, []);
  const info = subscription.data;

  const [kaspiText, setKaspiText] = useState("");
  const [kaspiUrl, setKaspiUrl] = useState("");
  const [kaspiFile, setKaspiFile] = useState<PickedReceiptFile | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [kaspiBusy, setKaspiBusy] = useState(false);
  const [kaspiNote, setKaspiNote] = useState<{ type: "ok" | "err"; text: string } | null>(null);
  const [usdtInvoice, setUsdtInvoice] = useState<UsdtInvoiceDTO | null>(info?.usdtInvoice ?? null);
  const [usdtBusy, setUsdtBusy] = useState<"create" | "rotate" | "check" | null>(null);
  const [usdtNote, setUsdtNote] = useState<{ type: "ok" | "err" | "info"; text: string } | null>(null);

  useEffect(() => {
    setUsdtInvoice(info?.usdtInvoice ?? null);
  }, [info?.usdtInvoice?.paymentId, info?.usdtInvoice?.memo, info?.plan]);

  const createUsdt = async (rotate: boolean) => {
    if (usdtBusy) return;
    setUsdtBusy(rotate ? "rotate" : "create");
    setUsdtNote(null);
    try {
      const res = await api.createUsdtInvoice(rotate);
      setUsdtInvoice(res.invoice);
      setUsdtNote({
        type: "ok",
        text: res.reused
          ? "Используется активный счёт USDT."
          : "Счёт USDT создан. Отправьте точную сумму с комментарием."
      });
      subscription.refresh();
    } catch (err) {
      setUsdtNote({
        type: "err",
        text: err instanceof Error ? err.message : "Не удалось создать счёт USDT"
      });
      subscription.refresh();
    } finally {
      setUsdtBusy(null);
    }
  };

  const checkUsdt = async () => {
    if (usdtBusy || !usdtInvoice) return;
    setUsdtBusy("check");
    setUsdtNote(null);
    try {
      const res = await api.checkUsdtPayment(usdtInvoice.paymentId);
      setUsdtInvoice(res.invoice);
      if (res.status === "paid") {
        setUsdtNote({ type: "ok", text: res.message });
        payments.refresh();
      } else {
        setUsdtNote({ type: res.status === "pending" ? "info" : "err", text: res.message });
      }
      subscription.refresh();
    } catch (err) {
      setUsdtNote({
        type: "err",
        text: err instanceof Error ? err.message : "Не удалось проверить оплату USDT"
      });
    } finally {
      setUsdtBusy(null);
    }
  };

  const submitKaspi = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (kaspiBusy) return;
    const built = await buildKaspiReceiptInput({ text: kaspiText, url: kaspiUrl, file: kaspiFile });
    if (!built.ok) {
      setKaspiNote({ type: "err", text: built.error });
      return;
    }
    setKaspiBusy(true);
    setKaspiNote(null);
    try {
      const res = await api.submitKaspiReceipt(built.input);
      setKaspiNote({
        type: "ok",
        text: `${res.message} Платёж №${res.payment.id}${res.duplicate ? " (повторная отправка)" : ""}.`
      });
      setKaspiText("");
      setKaspiUrl("");
      setKaspiFile(null);
      if (fileInputRef.current) fileInputRef.current.value = "";
      payments.refresh();
      subscription.refresh();
    } catch (err) {
      setKaspiNote({
        type: "err",
        text: err instanceof Error ? err.message : "Не удалось отправить чек Kaspi"
      });
      if (err instanceof ApiError) {
        subscription.refresh();
        payments.refresh();
      }
    } finally {
      setKaspiBusy(false);
    }
  };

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
        <span className={cx("subchip", info?.plan === "paid" && "subchip--paid")}>
          {info ? (info.plan === "paid" ? "ПЛАТНЫЙ ТАРИФ" : "БЕСПЛАТНЫЙ ТАРИФ") : "ЗАГРУЗКА…"}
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

          <dl className="sourcelist setlist">
            <div>
              <dt>Тариф</dt>
              <dd>
                {info.plan === "paid"
                  ? "Платный · безлимит поисков и все функции"
                  : "Бесплатный · активен только 1 поиск"}
              </dd>
            </div>
            <div>
              <dt>Срок</dt>
              <dd>
                {info.active && info.expiresAt != null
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
              <dt>Цена</dt>
              <dd>
                {formatNumber(info.price.stars)} ⭐ или {formatNumber(info.price.kzt)} ₸ за{" "}
                {info.price.durationDays} дн.
              </dd>
            </div>
            <div>
              <dt>Продление</dt>
              <dd>только вручную · автопродления нет</dd>
            </div>
          </dl>

          <p className="setfield__hint subpanel__hint">
            {info.plan === "paid"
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

          <div className="subpay">
            <div className="subcard">
              <h3 className="subcard__title">Telegram Stars</h3>
              <p className="subcard__price">
                {formatNumber(info.price.stars)} ⭐ <span>за {info.price.durationDays} дн.</span>
              </p>
              <p className="setfield__hint">
                Разовый счёт в боте @{TELEGRAM_OFFICIAL_BOT_USERNAME}: откройте бота, нажмите «💳 Подписка» →
                «⭐ Telegram Stars» и оплатите счёт. Подписка активируется сразу после оплаты, автопродления нет.
              </p>
              <button
                type="button"
                className="btn btn--primary btn--sm"
                onClick={() => openExternalUrl(TELEGRAM_OFFICIAL_BOT_URL)}
              >
                <Star size={13} aria-hidden="true" /> ОТКРЫТЬ БОТА И ОПЛАТИТЬ STARS
              </button>
            </div>

            <form className="subcard subkaspi" onSubmit={(e) => void submitKaspi(e)} aria-labelledby="sub-kaspi-title">
              <h3 id="sub-kaspi-title" className="subcard__title">
                Перевод Kaspi
              </h3>
              <p className="subcard__price">
                {formatNumber(info.price.kzt)} ₸ <span>за {info.price.durationDays} дн.</span>
              </p>
              <dl className="subkaspi__requisites">
                <div>
                  <dt>Получатель</dt>
                  <dd>{tariff.kaspiRecipient || "не указан"}</dd>
                </div>
                <div>
                  <dt>Телефон</dt>
                  <dd>{tariff.kaspiPhone || "не указан"}</dd>
                </div>
              </dl>
              {tariff.kaspiDetails && <p className="setfield__hint">{tariff.kaspiDetails}</p>}

              <label className="setfield" htmlFor="sub-kaspi-text">
                <span className="mono-label">ТЕКСТ ЧЕКА KASPI</span>
                <textarea
                  id="sub-kaspi-text"
                  className="input input--sm input--area mono"
                  rows={3}
                  value={kaspiText}
                  placeholder="Номер операции, сумма и дата из чека Kaspi"
                  onChange={(e) => {
                    setKaspiText(e.target.value);
                    if (kaspiNote) setKaspiNote(null);
                  }}
                />
              </label>
              <label className="setfield" htmlFor="sub-kaspi-url">
                <span className="mono-label">ССЫЛКА НА ЧЕК ИЛИ QR</span>
                <input
                  id="sub-kaspi-url"
                  className="input input--sm mono"
                  type="text"
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  value={kaspiUrl}
                  placeholder="https://kaspi.kz/..."
                  onChange={(e) => {
                    setKaspiUrl(e.target.value);
                    if (kaspiNote) setKaspiNote(null);
                  }}
                />
              </label>
              <label className="setfield" htmlFor="sub-kaspi-file">
                <span className="mono-label">ФОТО ИЛИ PDF ЧЕКА</span>
                <input
                  id="sub-kaspi-file"
                  ref={fileInputRef}
                  className="input input--sm subkaspi__file"
                  type="file"
                  accept="image/*,.pdf,application/pdf"
                  onChange={(e) => {
                    setKaspiFile(e.target.files?.[0] ?? null);
                    if (kaspiNote) setKaspiNote(null);
                  }}
                />
                {kaspiFile && (
                  <span className="setfield__hint">
                    Выбран файл: {kaspiFile.name} ({(kaspiFile.size / 1024).toFixed(0)} КБ)
                  </span>
                )}
              </label>
              <p className="setfield__hint">
                Пришлите текст чека, ссылку/QR-ссылку или фото/PDF. Ссылки принимаются только на официальный
                https://kaspi.kz; поддельные чеки блокируются. Платёж проверяет администратор.
              </p>
              {kaspiNote && (
                <div className={cx("notice", kaspiNote.type === "ok" ? "notice--ok" : "notice--err")} role="status">
                  {kaspiNote.type === "ok" ? (
                    <Check size={15} aria-hidden="true" />
                  ) : (
                    <TriangleAlert size={15} aria-hidden="true" />
                  )}
                  <span>{kaspiNote.text}</span>
                </div>
              )}
              <div className="setactions">
                <button
                  type="submit"
                  className="btn btn--primary btn--sm"
                  disabled={kaspiBusy || (!kaspiText.trim() && !kaspiUrl.trim() && !kaspiFile)}
                >
                  {kaspiBusy ? "ОТПРАВЛЯЕМ…" : "ОТПРАВИТЬ ЧЕК KASPI"}
                </button>
              </div>
            </form>

            <div className="subcard subcard--usdt">
              <h3 className="subcard__title">USDT · сеть TON</h3>
              <p className="subcard__price">
                {formatUsdtAmount(usdtInvoice?.amount ?? info.price.usdt)}{" "}
                <span>за {usdtInvoice?.days ?? info.price.durationDays} дн.</span>
              </p>
              {usdtInvoice ? (
                <>
                  <dl className="subkaspi__requisites">
                    <div>
                      <dt>Сеть и токен</dt>
                      <dd>TON · USDT (jetton)</dd>
                    </div>
                    <div>
                      <dt>Точная сумма</dt>
                      <dd className="mono">{formatUsdtAmount(usdtInvoice.amount)}</dd>
                    </div>
                    <div>
                      <dt>Адрес получателя (TON)</dt>
                      <dd className="mono">{usdtInvoice.address}</dd>
                    </div>
                    <div>
                      <dt>Комментарий (обязательно)</dt>
                      <dd className="mono">{usdtInvoice.memo}</dd>
                    </div>
                  </dl>
                  <p className="setfield__hint">
                    Отправьте ровно {formatUsdtAmount(usdtInvoice.amount)} USDT в сети TON на указанный адрес и укажите
                    комментарий <span className="mono">{usdtInvoice.memo}</span>. Копеечная добавка к сумме уникальна
                    для вашего счёта; подписка активируется автоматически после перевода. Можно нажать «Проверить
                    оплату» вручную.
                  </p>
                </>
              ) : (
                <p className="setfield__hint">
                  Оплата USDT (TON) без ручной проверки: создайте счёт, переведите точную сумму с комментарием —
                  подписка продлится автоматически.
                </p>
              )}
              {usdtNote && (
                <div
                  className={cx(
                    "notice",
                    usdtNote.type === "ok" ? "notice--ok" : usdtNote.type === "err" ? "notice--err" : undefined
                  )}
                  role="status"
                >
                  {usdtNote.type === "ok" ? (
                    <Check size={15} aria-hidden="true" />
                  ) : usdtNote.type === "err" ? (
                    <TriangleAlert size={15} aria-hidden="true" />
                  ) : (
                    <RefreshCw size={15} aria-hidden="true" />
                  )}
                  <span>{usdtNote.text}</span>
                </div>
              )}
              <div className="setactions">
                {usdtInvoice ? (
                  <>
                    <button
                      type="button"
                      className="btn btn--primary btn--sm"
                      disabled={usdtBusy !== null}
                      onClick={() => void checkUsdt()}
                    >
                      <RefreshCw size={13} aria-hidden="true" />{" "}
                      {usdtBusy === "check" ? "ПРОВЕРЯЕМ…" : "ПРОВЕРИТЬ ОПЛАТУ"}
                    </button>
                    <button
                      type="button"
                      className="btn btn--outline btn--sm"
                      disabled={usdtBusy !== null}
                      onClick={() => void createUsdt(true)}
                    >
                      {usdtBusy === "rotate" ? "СОЗДАЁМ…" : "НОВЫЙ СЧЁТ"}
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="btn btn--primary btn--sm"
                    disabled={usdtBusy !== null}
                    onClick={() => void createUsdt(false)}
                  >
                    {usdtBusy === "create" ? "СОЗДАЁМ…" : "СОЗДАТЬ СЧЁТ USDT"}
                  </button>
                )}
              </div>
            </div>
          </div>

          <section className="subhistory" aria-labelledby="sub-history-title">
            <h3 id="sub-history-title" className="subhistory__title">
              История платежей
            </h3>
            {payments.data ? (
              <PaymentHistory payments={payments.data.items} />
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
