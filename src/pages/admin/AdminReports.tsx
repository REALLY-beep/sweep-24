import { useState, type FormEvent } from "react";
import { Check, ExternalLink, Flag, RefreshCw, Search, X } from "lucide-react";
import {
  LISTING_REPORT_LIMITS,
  LISTING_REPORT_REASON_LABELS,
  LISTING_REPORT_STATUS_LABELS,
  LISTING_REPORT_STATUSES,
  type ListingReportDTO
} from "../../../shared/reports";
import { api } from "../../lib/api";
import { cx, formatDateTime, formatTenge } from "../../lib/format";
import { isOlxListingUrl } from "../../lib/olx";
import { usePolling } from "../../lib/usePolling";
import { AdminError, AdminLoading, AdminPager, NoticeBanner, type ActionNotice } from "./shared";

const PAGE_SIZE = 25;

const STATUS_OPTIONS = [
  { value: "open", label: "Открытые" },
  { value: "all", label: "Все статусы" },
  ...LISTING_REPORT_STATUSES.filter((status) => status !== "open").map((status) => ({
    value: status,
    label: LISTING_REPORT_STATUS_LABELS[status]
  }))
];

const PILL_CLASS: Record<string, string> = {
  open: "pill--open",
  resolved: "pill--resolved",
  dismissed: "pill--dismissed"
};

function authorLine(report: ListingReportDTO): string {
  const identity =
    report.userId === "default"
      ? `default (владелец/ПК)${report.telegramUserId ? ` · TG ${report.telegramUserId}` : ""}`
      : report.userId;
  const parts = [identity];
  if (report.firstName) parts.push(report.firstName);
  if (report.username) parts.push(`@${report.username}`);
  return parts.join(" · ");
}

/** Жалобы пользователей: список с фильтром статуса, поиском и решением владельца. */
export function AdminReports() {
  const [statusFilter, setStatusFilter] = useState("open");
  const [queryInput, setQueryInput] = useState("");
  const [query, setQuery] = useState("");
  const [offset, setOffset] = useState(0);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [notice, setNotice] = useState<ActionNotice | null>(null);

  const reports = usePolling(
    (signal) => api.adminReports({ status: statusFilter, query, limit: PAGE_SIZE, offset }, signal),
    15000,
    [statusFilter, query, offset]
  );

  const data = reports.data;
  const busyAny = busyId !== null;

  const applySearch = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setQuery(queryInput.trim());
    setOffset(0);
    setNotice(null);
  };

  const resetFilters = () => {
    setStatusFilter("open");
    setQueryInput("");
    setQuery("");
    setOffset(0);
    setNotice(null);
  };

  const review = async (report: ListingReportDTO, decision: "resolve" | "dismiss") => {
    if (busyAny) return;
    setBusyId(report.id);
    setNotice(null);
    try {
      if (decision === "resolve") await api.adminResolveReport(report.id);
      else await api.adminDismissReport(report.id);
      setNotice({
        type: "ok",
        text:
          decision === "resolve"
            ? `Жалоба №${report.id} отмечена решённой.`
            : `Жалоба №${report.id} отклонена.`
      });
      reports.refresh();
    } catch (err) {
      setNotice({
        type: "err",
        text: err instanceof Error ? err.message : "Не удалось обработать жалобу"
      });
      reports.refresh();
    } finally {
      setBusyId(null);
    }
  };

  const filtersActive = statusFilter !== "open" || query !== "" || queryInput !== "";

  return (
    <section className="admin-panel" aria-labelledby="admin-reports-title">
      <header className="admin-panel__head">
        <div>
          <span className="mono-label">СИГНАЛЫ ОТ ПОЛЬЗОВАТЕЛЕЙ · MINI APP И БОТ</span>
          <h2 id="admin-reports-title">Жалобы на объявления</h2>
        </div>
        <button type="button" className="btn btn--outline btn--sm" onClick={reports.refresh}>
          <RefreshCw size={13} aria-hidden="true" /> ОБНОВИТЬ
        </button>
      </header>

      <form className="admin-toolbar" onSubmit={applySearch} role="search">
        <label className="setfield setfield--narrow">
          <span className="mono-label">СТАТУС</span>
          <select
            className="input input--sm"
            value={statusFilter}
            onChange={(event) => {
              setStatusFilter(event.target.value);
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
        <label className="setfield" htmlFor="admin-reports-search">
          <span className="mono-label">ПОИСК ПО ЛОТУ, ПРИЧИНЕ, АВТОРУ, КОММЕНТАРИЮ</span>
          <input
            id="admin-reports-search"
            className="input input--sm"
            type="search"
            value={queryInput}
            autoComplete="off"
            maxLength={LISTING_REPORT_LIMITS.adminQueryMax}
            placeholder="ID жалобы или лота, название, @username, текст"
            onChange={(event) => setQueryInput(event.target.value)}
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
          Сюда попадают жалобы из кнопки «Пожаловаться» в ленте и Telegram-боте. Открытые жалобы проверяйте вручную:
          отметьте решённой, если объявление заблокировано или исправлено, либо отклоните, если нарушения нет.
        </p>
      </form>

      <NoticeBanner notice={notice} floating onDismiss={() => setNotice(null)} />

      {!data && reports.loading && <AdminLoading>ЗАГРУЗКА ЖАЛОБ…</AdminLoading>}
      {!data && reports.error && (
        <AdminError title="ЖАЛОБЫ НЕДОСТУПНЫ" message={reports.error} onRetry={reports.refresh} />
      )}

      {data && (
        <>
          {reports.error && (
            <div className="notice notice--err" role="status">
              <span>Не удалось обновить жалобы: {reports.error}</span>
            </div>
          )}
          <p className="admin-panel__meta">
            НАЙДЕНО ЖАЛОБ: {data.total} · ОТКРЫТЫХ ВСЕГО: {data.openCount}
            {query ? ` · ПОИСК «${query}»` : ""} · СТАТУС:{" "}
            {STATUS_OPTIONS.find((option) => option.value === statusFilter)?.label ?? statusFilter}
          </p>

          {data.items.length === 0 ? (
            <p className="admin-empty">
              {statusFilter === "open"
                ? "Открытых жалоб нет. Когда пользователь нажмёт «Пожаловаться» на объявление, жалоба появится здесь."
                : "Жалоб с такими фильтрами нет. Смените статус или сбросьте поиск."}
            </p>
          ) : (
            <div className="admin-list">
              {data.items.map((report) => {
                const listing = report.listing;
                const listingUrl = listing && isOlxListingUrl(listing.url) ? listing.url : null;
                const busy = busyId === report.id;
                const statusLabel = LISTING_REPORT_STATUS_LABELS[report.status] ?? report.status;
                const reasonLabel = LISTING_REPORT_REASON_LABELS[report.reason] ?? report.reason;
                return (
                  <article key={report.id} className="admin-item">
                    <header className="admin-item__head">
                      <div>
                        <span className="mono-label">
                          ЖАЛОБА №{report.id} · {formatDateTime(report.createdAt)}
                        </span>
                        <h3 className="admin-item__title">
                          {listing ? listing.title : `Объявление ${report.listingId} удалено из базы`}
                        </h3>
                        {listing && (
                          <p className="admin-item__sub">
                            {formatTenge(listing.price)} · {listing.city} · продавец {listing.sellerName}
                            {listing.source === "olx" ? " · OLX" : listing.source ? ` · ${listing.source}` : ""}
                          </p>
                        )}
                      </div>
                      <div className="admin-pills">
                        <span className={cx("pill", PILL_CLASS[report.status])}>{statusLabel}</span>
                      </div>
                    </header>

                    <dl className="admin-facts">
                      <div>
                        <dt>Причина</dt>
                        <dd>{reasonLabel}</dd>
                      </div>
                      <div>
                        <dt>Автор жалобы</dt>
                        <dd>{authorLine(report)}</dd>
                      </div>
                      <div>
                        <dt>ID объявления</dt>
                        <dd className="mono">{report.listingId}</dd>
                      </div>
                      <div>
                        <dt>Создана</dt>
                        <dd>{formatDateTime(report.createdAt)}</dd>
                      </div>
                      {report.updatedAt !== report.createdAt && (
                        <div>
                          <dt>Обновлена</dt>
                          <dd>{formatDateTime(report.updatedAt)}</dd>
                        </div>
                      )}
                      {report.reviewedAt != null && (
                        <div>
                          <dt>Обработана</dt>
                          <dd>
                            {formatDateTime(report.reviewedAt)}
                            {report.reviewedBy ? ` · ${report.reviewedBy}` : ""}
                          </dd>
                        </div>
                      )}
                    </dl>

                    {report.comment && <p className="admin-note">Комментарий: {report.comment}</p>}

                    {listing && (
                      <p className="admin-receipt-link">
                        <span className="mono-label">ССЫЛКА НА ОБЪЯВЛЕНИЕ:</span>{" "}
                        {listingUrl ? (
                          <a
                            className="admin-link"
                            href={listingUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            {listingUrl} <ExternalLink size={11} aria-hidden="true" />
                          </a>
                        ) : (
                          <span className="mono">{listing.url || "—"}</span>
                        )}
                      </p>
                    )}

                    {report.status === "open" ? (
                      <div className="admin-review">
                        <div className="admin-review__actions">
                          <button
                            type="button"
                            className="btn btn--primary btn--sm"
                            disabled={busyAny}
                            onClick={() => void review(report, "resolve")}
                          >
                            <Check size={13} aria-hidden="true" />{" "}
                            {busy ? "ОБРАБАТЫВАЕМ…" : "ОТМЕТИТЬ РЕШЁННОЙ"}
                          </button>
                          <button
                            type="button"
                            className="btn btn--outline btn--sm admin-btn--danger"
                            disabled={busyAny}
                            onClick={() => void review(report, "dismiss")}
                          >
                            <X size={13} aria-hidden="true" /> ОТКЛОНИТЬ
                          </button>
                        </div>
                      </div>
                    ) : (
                      <p className="admin-panel__meta">
                        <Flag size={12} aria-hidden="true" /> Жалоба уже обработана: {statusLabel.toLowerCase()}.
                      </p>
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
