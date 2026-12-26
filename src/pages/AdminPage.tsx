import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import {
  Activity,
  ArrowLeft,
  CreditCard,
  ExternalLink,
  Flag,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  Users
} from "lucide-react";
import { TELEGRAM_OFFICIAL_BOT_URL, TELEGRAM_OFFICIAL_BOT_USERNAME } from "../../shared/telegram";
import { ThemeToggle } from "../components/ThemeToggle";
import { Brand, Screw } from "../components/ui";
import { api } from "../lib/api";
import { APP_VERSION } from "../lib/build";
import { cx } from "../lib/format";
import { openExternalUrl } from "../lib/telegram";
import { usePolling } from "../lib/usePolling";
import { AdminOverview } from "./admin/AdminOverview";
import { AdminPayments } from "./admin/AdminPayments";
import { AdminReports } from "./admin/AdminReports";
import { AdminSettings } from "./admin/AdminSettings";
import { AdminUsers } from "./admin/AdminUsers";
import { AdminError, AdminLoading } from "./admin/shared";

export { buildTariffPatch, toTariffForm, parseTariffNumber } from "../lib/adminForm";
export type { TariffFormState } from "../lib/adminForm";

export type AdminTab = "overview" | "users" | "payments" | "reports" | "settings";

/** Начальная вкладка из адреса (`/admin?tab=reports`), например из кнопки уведомления в Telegram. */
export function adminTabFromQuery(raw: string | null | undefined): AdminTab {
  return raw === "users" || raw === "payments" || raw === "reports" || raw === "settings"
    ? raw
    : "overview";
}

const TABS: readonly { id: AdminTab; label: string; Icon: typeof Activity }[] = [
  { id: "overview", label: "Обзор", Icon: Activity },
  { id: "users", label: "Пользователи", Icon: Users },
  { id: "payments", label: "Платежи и чеки", Icon: CreditCard },
  { id: "reports", label: "Жалобы", Icon: Flag },
  { id: "settings", label: "Тариф", Icon: SlidersHorizontal }
];

/** Заглушка для не-владельца: объясняет вход через Telegram и даёт открыть бота. */
export function AdminGate({ onRetry }: { onRetry: () => void }) {
  return (
    <section className="panel admin-gate" aria-labelledby="admin-gate-title">
      <Screw className="panel__screw panel__screw--tl" />
      <Screw className="panel__screw panel__screw--tr" />
      <Screw className="panel__screw panel__screw--bl" />
      <Screw className="panel__screw panel__screw--br" />
      <span className="admin-gate__icon" aria-hidden="true">
        <ShieldCheck size={26} strokeWidth={1.7} />
      </span>
      <span className="mono-label">ДОСТУП ОГРАНИЧЕН</span>
      <h2 id="admin-gate-title">Требуется вход через Telegram</h2>
      <p className="admin-gate__lead">
        Доступ только для администратора — владельца бота @{TELEGRAM_OFFICIAL_BOT_USERNAME}. Откройте Mini App «App»
        в чате бота: Telegram подтвердит личность владельца, и админ-панель откроется автоматически.
      </p>
      <p className="admin-gate__hint">
        Локальный пульт без Telegram-сессии владельца админ-панель не открывает. Если вы уже вошли через Telegram,
        нажмите «Проверить доступ».
      </p>
      <div className="admin-gate__actions">
        <button
          type="button"
          className="btn btn--primary"
          onClick={() => openExternalUrl(TELEGRAM_OFFICIAL_BOT_URL)}
        >
          <ExternalLink size={15} aria-hidden="true" /> ОТКРЫТЬ @{TELEGRAM_OFFICIAL_BOT_USERNAME.toUpperCase()}
        </button>
        <button type="button" className="btn btn--outline" onClick={onRetry}>
          <RefreshCw size={14} aria-hidden="true" /> ПРОВЕРИТЬ ДОСТУП
        </button>
      </div>
    </section>
  );
}

/** Вкладки админ-панели: обзор, пользователи, платежи и настройки тарифа. */
export function AdminDashboard({ initialTab = "overview" }: { initialTab?: AdminTab }) {
  const [tab, setTab] = useState<AdminTab>(initialTab);
  return (
    <div className="admin__dash">
      <header className="admin__head">
        <div>
          <span className="mono-label">ВЛАДЕЛЕЦ · @{TELEGRAM_OFFICIAL_BOT_USERNAME}</span>
          <h1>Админ-панель</h1>
          <p>
            Пользователи и подписки, платежи и чеки, жалобы на объявления, тариф и статистика SWEEP (24). Вход подтверждён
            через Telegram владельца бота.
          </p>
        </div>
      </header>

      <div className="admin__tabs" role="tablist" aria-label="Разделы админ-панели">
        {TABS.map((item) => {
          const Icon = item.Icon;
          const active = tab === item.id;
          return (
            <button
              key={item.id}
              id={`admin-tab-${item.id}`}
              type="button"
              role="tab"
              aria-selected={active}
              aria-controls={`admin-panel-${item.id}`}
              tabIndex={active ? 0 : -1}
              className={cx("admin__tab", active && "is-active")}
              onClick={() => setTab(item.id)}
            >
              <Icon size={14} aria-hidden="true" />
              <span>{item.label}</span>
            </button>
          );
        })}
      </div>

      <div
        id={`admin-panel-${tab}`}
        className="admin__panel"
        role="tabpanel"
        aria-labelledby={`admin-tab-${tab}`}
      >
        {tab === "overview" && <AdminOverview />}
        {tab === "users" && <AdminUsers />}
        {tab === "payments" && <AdminPayments />}
        {tab === "reports" && <AdminReports />}
        {tab === "settings" && <AdminSettings />}
      </div>
    </div>
  );
}

/** Страница `/admin`: проверка Telegram-личности владельца, затем дашборд. */
export function AdminPage() {
  const [searchParams] = useSearchParams();
  const initialTab = adminTabFromQuery(searchParams.get("tab"));
  const access = usePolling(api.subscription, 15000, []);
  const info = access.data;

  return (
    <div className="admin">
      <header className="admin__top">
        <div className="admin__brand">
          <Brand to="/console" />
          <span className="admin__tag">
            <ShieldCheck size={12} aria-hidden="true" /> ADMIN
          </span>
        </div>
        <div className="admin__tools">
          <span className="admin__version mono-label">v{APP_VERSION}</span>
          <ThemeToggle className="admin__theme" />
          <Link to="/console" className="btn btn--outline btn--sm">
            <ArrowLeft size={13} aria-hidden="true" /> В ПУЛЬТ
          </Link>
        </div>
      </header>

      <main className="admin__main">
        {!info && access.loading && (
          <div className="panel admin-state">
            <AdminLoading>ПРОВЕРКА ДОСТУПА…</AdminLoading>
          </div>
        )}
        {!info && access.error && (
          <div className="panel admin-state">
            <AdminError title="АДМИН-ПАНЕЛЬ НЕДОСТУПНА" message={access.error} onRetry={access.refresh} />
          </div>
        )}
        {info && !info.isAdmin && <AdminGate onRetry={access.refresh} />}
        {info && info.isAdmin && (
          <>
            {access.error && (
              <div className="notice notice--err admin__stale" role="status">
                <span>Не удалось обновить статус доступа: {access.error}</span>
              </div>
            )}
            <AdminDashboard initialTab={initialTab} />
          </>
        )}
      </main>

      <footer className="admin__foot mono-label">
        <span>SWEEP (24) · АДМИН-ПАНЕЛЬ · v{APP_VERSION}</span>
        <span>ДОСТУП ТОЛЬКО ВЛАДЕЛЬЦУ @{TELEGRAM_OFFICIAL_BOT_USERNAME.toUpperCase()}</span>
      </footer>
    </div>
  );
}
