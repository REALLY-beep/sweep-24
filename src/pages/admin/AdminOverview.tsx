import { RefreshCw } from "lucide-react";
import { formatUsdtAmount } from "../../../shared/subscription";
import { api } from "../../lib/api";
import { cx, formatDateTime, formatNumber } from "../../lib/format";
import { usePolling } from "../../lib/usePolling";
import { AdminError, AdminLoading } from "./shared";

function pct(value: number): string {
  return `${Number.isInteger(value) ? value : value.toFixed(1)}%`;
}

function Stat({
  label,
  value,
  note,
  accent = false
}: {
  label: string;
  value: string;
  note?: string;
  accent?: boolean;
}) {
  return (
    <div className={cx("admin-stat", accent && "admin-stat--accent")}>
      <span className="admin-stat__label">{label}</span>
      <strong className="admin-stat__value">{value}</strong>
      {note && <span className="admin-stat__note">{note}</span>}
    </div>
  );
}

/** Обзор админки: регистрации, подписки, продления, выручка и состояние пульта. */
export function AdminOverview() {
  const stats = usePolling(api.adminStats, 10000, []);
  const s = stats.data;

  return (
    <section className="admin-panel" aria-labelledby="admin-overview-title">
      <header className="admin-panel__head">
        <div>
          <span className="mono-label">СВОДКА ПУЛЬТА</span>
          <h2 id="admin-overview-title">Статистика</h2>
        </div>
        <button type="button" className="btn btn--outline btn--sm" onClick={stats.refresh}>
          <RefreshCw size={13} aria-hidden="true" /> ОБНОВИТЬ
        </button>
      </header>

      {!s && stats.loading && <AdminLoading>ЗАГРУЗКА СТАТИСТИКИ…</AdminLoading>}
      {!s && stats.error && (
        <AdminError title="СТАТИСТИКА НЕДОСТУПНА" message={stats.error} onRetry={stats.refresh} />
      )}

      {s && (
        <>
          {stats.error && (
            <div className="notice notice--err" role="status">
              <span>Не удалось обновить статистику: {stats.error}</span>
            </div>
          )}
          <p className="admin-panel__meta">
            ДАННЫЕ НА {formatDateTime(s.now)} · АВТООБНОВЛЕНИЕ КАЖДЫЕ 10 С
          </p>

          <div className="admin-stats" aria-label="Ключевые показатели">
            <Stat label="Регистрации" value={formatNumber(s.registrations)} note="Telegram-профили, начавшие работу" />
            <Stat
              label="Активные подписки"
              value={formatNumber(s.activeSubscriptions)}
              note={`истекло: ${formatNumber(s.expiredSubscriptions)}`}
              accent
            />
            <Stat label="Продления" value={formatNumber(s.renewals)} note="повторные одобренные платежи" />
            <Stat
              label="Конверсия"
              value={pct(s.conversionPct)}
              note={`платная конверсия: ${pct(s.paidConversionPct)}`}
            />
          </div>

          <div className="admin-grid">
            <section className="admin-box" aria-labelledby="admin-overview-money">
              <h3 id="admin-overview-money" className="admin-box__title">
                Выручка и платежи
              </h3>
              <div className="admin-stats admin-stats--compact">
                <Stat
                  label="Telegram Stars"
                  value={`${formatNumber(s.revenueStars)} ⭐`}
                  note={`одобрено платежей: ${formatNumber(s.starsPayments)}`}
                />
                <Stat
                  label="Kaspi"
                  value={`${formatNumber(s.revenueKzt)} ₸`}
                  note={`одобрено платежей: ${formatNumber(s.kaspiPayments)}`}
                />
                <Stat
                  label="USDT (TON)"
                  value={formatUsdtAmount(s.revenueUsdt)}
                  note={`одобрено платежей: ${formatNumber(s.usdtPayments)}`}
                />
                <Stat
                  label="Ручные выдачи"
                  value={formatNumber(s.adminPayments)}
                  note="без оплаты, provider=admin"
                />
              </div>
              <dl className="admin-facts">
                <div>
                  <dt>На проверке</dt>
                  <dd>{formatNumber(s.pendingPayments)}</dd>
                </div>
                <div>
                  <dt>Одобрено всего</dt>
                  <dd>{formatNumber(s.approvedPayments)}</dd>
                </div>
                <div>
                  <dt>Отклонено</dt>
                  <dd>{formatNumber(s.rejectedPayments)}</dd>
                </div>
              </dl>
            </section>

            <section className="admin-box" aria-labelledby="admin-overview-pulse">
              <h3 id="admin-overview-pulse" className="admin-box__title">
                Пользователи и пульт
              </h3>
              <div className="admin-stats admin-stats--compact">
                <Stat label="Баны" value={formatNumber(s.bannedUsers)} note="активные блокировки" />
                <Stat
                  label="Активные поиски"
                  value={formatNumber(s.watchlistsActive)}
                  note={`всего поисков: ${formatNumber(s.watchlistsTotal)}`}
                />
                <Stat
                  label="Напоминания"
                  value={formatNumber(s.remindersSent)}
                  note="отправлено об окончании подписки"
                />
              </div>
              <p className="admin-box__hint">
                Напоминания уходят автоматически за выбранное число дней до окончания подписки и только один раз.
                Продление подписки — всегда вручную: автопродления и триала нет.
              </p>
            </section>
          </div>
        </>
      )}
    </section>
  );
}
