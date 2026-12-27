import { useState, type FormEvent } from "react";
import { Check, RefreshCw, Search, X } from "lucide-react";
import {
  PAYMENT_PROVIDER_LABELS,
  RISK_FLAG_LABELS,
  SUBSCRIPTION_LIMITS,
  SUBSCRIPTION_STATUS_LABELS,
  type AdminPaymentDTO
} from "../../../shared/subscription";
import { api } from "../../lib/api";
import { cx, formatDateTime } from "../../lib/format";
import { usePolling } from "../../lib/usePolling";
import {
  AdminError,
  AdminLoading,
  AdminPager,
  NoticeBanner,
  formatPaymentAmount,
  type ActionNotice
} from "./shared";

const PAGE_SIZE = 25;

const STATUS_OPTIONS = [
  { value: "pending", label: "На проверке" },
  { value: "all", label: "Все статусы" },
  { value: "approved", label: "Одобренные" },
  { value: "rejected", label: "Отклонённые" },
  { value: "cancelled", label: "Отменённые" }
];

const PROVIDER_OPTIONS = [
  { value: "all", label: "Все провайдеры" },
  { value: "stars", label: "Telegram Stars" },
  { value: "kaspi", label: "Kaspi" },
  { value: "usdt", label: "USDT (TON)" },
  { value: "admin", label: "Ручная выдача" }
];

const RECEIPT_KIND_LABELS: Record<string, string> = {
  text: "Текст чека",
  url: "Ссылка",
  qr: "QR-ссылка",
  photo: "Фото",
  document: "PDF / документ",
  manual: "Ручной ввод"
};

function safeHttpUrl(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? value : null;
  } catch {
    return null;
  }
}

function providerLabel(provider: string): string {
  return PAYMENT_PROVIDER_LABELS[provider as keyof typeof PAYMENT_PROVIDER_LABELS] ?? provider;
}

function payerLine(payment: AdminPaymentDTO): string {
  const parts = [payment.userId === "default" ? "default (владелец/ПК)" : payment.userId];
  if (payment.firstName) parts.push(payment.firstName);
  if (payment.username) parts.push(`@${payment.username}`);
  if (payment.telegramUserId && payment.telegramUserId !== payment.userId) {
    parts.push(`TG ${payment.telegramUserId}`);
  }
  return parts.join(" · ");
}

/** Платежи и чеки: фильтры, поиск, ручное одобрение/отклонение Kaspi-чеков. */
export function AdminPayments() {
  const [statusFilter, setStatusFilter] = useState("pending");
  const [providerFilter, setProviderFilter] = useState("all");
  const [queryInput, setQueryInput] = useState("");
  const [query, setQuery] = useState("");
  const [offset, setOffset] = useState(0);
  const [notes, setNotes] = useState<Record<number, string>>({});
  const [busyId, setBusyId] = useState<number | null>(null);
  const [notice, setNotice] = useState<ActionNotice | null>(null);

  const payments = usePolling(
    (signal) =>
      api.adminPayments(
        { status: statusFilter, provider: providerFilter, query, limit: PAGE_SIZE, offset },
        signal
      ),
    15000,
    [statusFilter, providerFilter, query, offset]
  );

  const data = payments.data;
  const busyAny = busyId !== null;

  const applySearch = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setQuery(queryInput.trim());
    setOffset(0);
    setNotice(null);
  };

  const resetFilters = () => {
    setStatusFilter("pending");
    setProviderFilter("all");
    setQueryInput("");
    setQuery("");
    setOffset(0);
    setNotice(null);
  };

  const review = async (payment: AdminPaymentDTO, decision: "approve" | "reject") => {
    if (busyAny) return;
    const note = (notes[payment.id] ?? "").trim();
    setBusyId(payment.id);
    setNotice(null);
    try {
      if (decision === "approve") {
        await api.adminApprovePayment(payment.id, note || undefined);
      } else {
        await api.adminRejectPayment(payment.id, note || undefined);
      }
      setNotes((prev) => {
        const next = { ...prev };
        delete next[payment.id];
        return next;
      });
      setNotice({
        type: "ok",
        text:
          decision === "approve"
            ? `Платёж №${payment.id} одобрен: подписка активирована на ${payment.days} дн.`
            : `Платёж №${payment.id} отклонён.`
      });
      payments.refresh();
    } catch (err) {
      setNotice({
        type: "err",
        text: err instanceof Error ? err.message : "Не удалось обработать платёж"
      });
      payments.refresh();
    } finally {
      setBusyId(null);
    }
  };

  const filtersActive = statusFilter !== "pending" || providerFilter !== "all" || query !== "" || queryInput !== "";

  return (
    <section className="admin-panel" aria-labelledby="admin-payments-title">
      <header className="admin-panel__head">
        <div>
          <span className="mono-label">STARS · KASPI · USDT · РУЧНЫЕ ВЫДАЧИ</span>
          <h2 id="admin-payments-title">Платежи и чеки</h2>
        </div>
        <button type="button" className="btn btn--outline btn--sm" onClick={payments.refresh}>
          <RefreshCw size={13} aria-hidden="true" /> ОБНОВИТЬ
        </button>
      </header>

      <form className="admin-toolbar" onSubmit={applySearch} role="search">
        <label className="setfield setfield--narrow">
          <span className="mono-label">СТАТУС</span>
          <select
            className="input input--sm"
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(e.target.value);
              setOffset(0);
              setNotice(null);
            }}
          >
            {STATUS_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        <label className="setfield setfield--narrow">
          <span className="mono-label">ПРОВАЙДЕР</span>
          <select
            className="input input--sm"
            value={providerFilter}
            onChange={(e) => {
              setProviderFilter(e.target.value);
              setOffset(0);
              setNotice(null);
            }}
          >
            {PROVIDER_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        <label className="setfield" htmlFor="admin-payments-search">
          <span className="mono-label">ПОИСК ПО ID, @USERNAME, ОПЕРАЦИИ, ЧЕКУ</span>
          <input
            id="admin-payments-search"
            className="input input--sm"
            type="search"
            value={queryInput}
            autoComplete="off"
            maxLength={SUBSCRIPTION_LIMITS.adminQueryMax}
            placeholder="ID, сумма, номер операции, текст чека"
            onChange={(e) => setQueryInput(e.target.value)}
          />
        </label>
        <div className="admin-toolbar__actions">
          <button type="submit" className="btn btn--ink btn--sm">
            <Search size={13} aria-hidden="true" /> НАЙТИ
          </button>
          {filtersActive && (
            <button type="button" className="btn btn--outline btn--sm" onClick={resetFilters}>
              <X size={13} aria-hidden="true" /> СБРОСИТЬ
            </button>
          )}
        </div>
        <p className="setfield__hint admin-toolbar__hint">
          По умолчанию показаны платежи на проверке. Kaspi-чеки из фото/PDF приходят с пометкой «ручная проверка»:
          сверьте сумму, дату, номер операции и публичную страницу, затем одобрите или отклоните. USDT (TON)
          подтверждается автоматически после перевода; при необходимости платёж можно одобрить вручную.
        </p>
      </form>

      <NoticeBanner notice={notice} floating onDismiss={() => setNotice(null)} />

      {!data && payments.loading && <AdminLoading>ЗАГРУЗКА ПЛАТЕЖЕЙ…</AdminLoading>}
      {!data && payments.error && (
        <AdminError title="ПЛАТЕЖИ НЕДОСТУПНЫ" message={payments.error} onRetry={payments.refresh} />
      )}

      {data && (
        <>
          {payments.error && (
            <div className="notice notice--err" role="status">
              <span>Не удалось обновить платежи: {payments.error}</span>
            </div>
          )}
          <p className="admin-panel__meta">
            НАЙДЕНО ПЛАТЕЖЕЙ: {data.total}
            {query ? ` · ПОИСК «${query}»` : ""} · СТАТУС:{" "}
            {STATUS_OPTIONS.find((option) => option.value === statusFilter)?.label ?? statusFilter}
          </p>

          {data.items.length === 0 ? (
            <p className="admin-empty">
              Платежей с такими фильтрами нет. Смените статус на «Все статусы» или сбросьте поиск.
            </p>
          ) : (
            <div className="admin-list">
              {data.items.map((payment) => {
                const statusLabel = SUBSCRIPTION_STATUS_LABELS[payment.status] ?? payment.status;
                const receiptUrl = safeHttpUrl(payment.receiptUrl);
                const flags = payment.riskFlags.map((flag) => RISK_FLAG_LABELS[flag] ?? flag);
                const busy = busyId === payment.id;
                return (
                  <article
                    key={payment.id}
                    className={cx(
                      "admin-item",
                      payment.status === "pending" && "is-pending",
                      payment.status === "approved" && "is-approved"
                    )}
                  >
                    <header className="admin-item__head">
                      <div>
                        <span className="mono-label">
                          ПЛАТЁЖ №{payment.id} · {formatDateTime(payment.createdAt)}
                        </span>
                        <h3 className="admin-item__title">
                          {providerLabel(payment.provider)} · {formatPaymentAmount(payment.amount, payment.currency)} ·{" "}
                          {payment.days} дн.
                        </h3>
                        <p className="admin-item__sub">{payerLine(payment)}</p>
                      </div>
                      <div className="admin-pills">
                        <span className={cx("pill", `pill--${payment.status}`)}>{statusLabel}</span>
                      </div>
                    </header>

                    <dl className="admin-facts">
                      <div>
                        <dt>Профиль</dt>
                        <dd className="mono">{payment.userId}</dd>
                      </div>
                      <div>
                        <dt>Сумма и срок</dt>
                        <dd>
                          {formatPaymentAmount(payment.amount, payment.currency)} · {payment.currency} · {payment.days}{" "}
                          дн.
                        </dd>
                      </div>
                      <div>
                        <dt>Создан</dt>
                        <dd>{formatDateTime(payment.createdAt)}</dd>
                      </div>
                      {payment.paidAt != null && (
                        <div>
                          <dt>Оплачен / активирован</dt>
                          <dd>{formatDateTime(payment.paidAt)}</dd>
                        </div>
                      )}
                      {payment.reviewedAt != null && (
                        <div>
                          <dt>Проверен</dt>
                          <dd>
                            {formatDateTime(payment.reviewedAt)}
                            {payment.reviewedBy ? ` · ${payment.reviewedBy}` : ""}
                          </dd>
                        </div>
                      )}
                      {payment.operationId && (
                        <div>
                          <dt>Номер операции</dt>
                          <dd className="mono">{payment.operationId}</dd>
                        </div>
                      )}
                      {payment.receiptKind && (
                        <div>
                          <dt>Тип чека</dt>
                          <dd>{RECEIPT_KIND_LABELS[payment.receiptKind] ?? payment.receiptKind}</dd>
                        </div>
                      )}
                      {payment.receiptDate != null && (
                        <div>
                          <dt>Дата на чеке</dt>
                          <dd>{formatDateTime(payment.receiptDate)}</dd>
                        </div>
                      )}
                      {payment.publicPageStatus && (
                        <div>
                          <dt>Публичная страница</dt>
                          <dd className="mono">{payment.publicPageStatus}</dd>
                        </div>
                      )}
                      {payment.telegramPaymentChargeId && (
                        <div>
                          <dt>Telegram charge ID</dt>
                          <dd className="mono">{payment.telegramPaymentChargeId}</dd>
                        </div>
                      )}
                      {payment.fileName && (
                        <div>
                          <dt>Файл</dt>
                          <dd>
                            {payment.fileName}
                            {payment.mimeType ? ` · ${payment.mimeType}` : ""}
                          </dd>
                        </div>
                      )}
                      {payment.fileId && (
                        <div>
                          <dt>Telegram file_id</dt>
                          <dd className="mono">{payment.fileId}</dd>
                        </div>
                      )}
                    </dl>

                    {payment.receiptUrl && (
                      <p className="admin-receipt-link">
                        <span className="mono-label">ССЫЛКА НА ЧЕК:</span>{" "}
                        {receiptUrl ? (
                          <a className="admin-link" href={receiptUrl} target="_blank" rel="noopener noreferrer">
                            {receiptUrl}
                          </a>
                        ) : (
                          <span className="mono">{payment.receiptUrl}</span>
                        )}
                      </p>
                    )}

                    {payment.rawText && <pre className="admin-raw">{payment.rawText}</pre>}

                    {flags.length > 0 && (
                      <ul className="admin-flags" aria-label="Риск-флаги">
                        {flags.map((flag, index) => (
                          <li key={`${payment.id}-${index}`}>{flag}</li>
                        ))}
                      </ul>
                    )}

                    {payment.note && <p className="admin-note">Комментарий: {payment.note}</p>}

                    {payment.status === "pending" && (
                      <div className="admin-review">
                        <label className="setfield">
                          <span className="mono-label">КОММЕНТАРИЙ К РЕШЕНИЮ</span>
                          <textarea
                            className="input input--sm input--area"
                            rows={2}
                            value={notes[payment.id] ?? ""}
                            disabled={busyAny}
                            placeholder="Необязательно: причина отклонения или заметка к одобрению"
                            onChange={(e) => {
                              const value = e.target.value;
                              setNotes((prev) => ({ ...prev, [payment.id]: value }));
                              if (notice) setNotice(null);
                            }}
                          />
                        </label>
                        <div className="admin-review__actions">
                          <button
                            type="button"
                            className="btn btn--primary btn--sm"
                            disabled={busyAny}
                            onClick={() => void review(payment, "approve")}
                          >
                            <Check size={13} aria-hidden="true" />{" "}
                            {busy ? "ОБРАБАТЫВАЕМ…" : "ОДОБРИТЬ И АКТИВИРОВАТЬ"}
                          </button>
                          <button
                            type="button"
                            className="btn btn--outline btn--sm admin-btn--danger"
                            disabled={busyAny}
                            onClick={() => void review(payment, "reject")}
                          >
                            <X size={13} aria-hidden="true" /> ОТКЛОНИТЬ
                          </button>
                        </div>
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}

          <AdminPager
            total={data.total}
            limit={data.limit}
            offset={data.offset}
            disabled={busyAny}
            onChange={(next) => {
              setOffset(next);
              setNotice(null);
            }}
          />
        </>
      )}
    </section>
  );
}
