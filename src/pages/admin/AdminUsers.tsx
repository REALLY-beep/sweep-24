import { useState, type FormEvent } from "react";
import { RefreshCw, Search, UserCheck, X } from "lucide-react";
import { DEFAULT_TARIFF_SETTINGS, SUBSCRIPTION_LIMITS, type AdminUserDTO } from "../../../shared/subscription";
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
const MAX_DAYS = 3650;

interface UserDraft {
  days: string;
  note: string;
  banReason: string;
}

function userTitle(user: AdminUserDTO): string {
  const name = user.firstName?.trim();
  const username = user.username?.trim();
  if (name && username) return `${name} · @${username}`;
  if (name) return name;
  if (username) return `@${username}`;
  return user.userId === "default" ? "Владелец / локальный ПК" : `Пользователь ${user.userId}`;
}

function parseDays(raw: string): number | null {
  const text = raw.trim().replace(",", ".");
  if (!/^\d+$/.test(text)) return null;
  const days = Number(text);
  if (!Number.isSafeInteger(days) || days < SUBSCRIPTION_LIMITS.durationDaysMin || days > MAX_DAYS) return null;
  return days;
}

/** Пользователи и подписки: ручное продление/отзыв, бан и разбан, поиск и пагинация. */
export function AdminUsers() {
  const settings = usePolling(api.adminSettings, 30000, []);
  const [searchInput, setSearchInput] = useState("");
  const [query, setQuery] = useState("");
  const [offset, setOffset] = useState(0);
  const [drafts, setDrafts] = useState<Record<string, UserDraft>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmRevoke, setConfirmRevoke] = useState<string | null>(null);
  const [notice, setNotice] = useState<ActionNotice | null>(null);
  const users = usePolling(
    (signal) => api.adminUsers({ query, limit: PAGE_SIZE, offset }, signal),
    15000,
    [query, offset]
  );

  const data = users.data;
  const defaultDays = settings.data?.tariff.durationDays ?? DEFAULT_TARIFF_SETTINGS.durationDays;
  const busyAny = busy !== null;

  const draftFor = (userId: string): UserDraft =>
    drafts[userId] ?? { days: String(defaultDays), note: "", banReason: "" };

  const patchDraft = (userId: string, patch: Partial<UserDraft>) => {
    setDrafts((prev) => ({
      ...prev,
      [userId]: { ...(prev[userId] ?? { days: String(defaultDays), note: "", banReason: "" }), ...patch }
    }));
    if (notice) setNotice(null);
  };

  const applySearch = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setQuery(searchInput.trim());
    setOffset(0);
    setConfirmRevoke(null);
    setNotice(null);
  };

  const resetSearch = () => {
    setSearchInput("");
    setQuery("");
    setOffset(0);
    setConfirmRevoke(null);
    setNotice(null);
  };

  const runAction = async (key: string, action: () => Promise<string>) => {
    if (busy) return;
    setBusy(key);
    setNotice(null);
    setConfirmRevoke(null);
    try {
      const text = await action();
      setNotice({ type: "ok", text });
      users.refresh();
      settings.refresh();
    } catch (err) {
      setNotice({ type: "err", text: err instanceof Error ? err.message : "Не удалось выполнить действие" });
      users.refresh();
    } finally {
      setBusy(null);
    }
  };

  const grant = (user: AdminUserDTO) => {
    const draft = draftFor(user.userId);
    const days = parseDays(draft.days);
    if (days === null) {
      setNotice({ type: "err", text: "Количество дней должно быть целым числом от 1 до 3650." });
      return;
    }
    const note = draft.note.trim();
    void runAction(`grant:${user.userId}`, async () => {
      const res = await api.adminGrantSubscription(user.userId, days, note || undefined);
      return `Подписка «${userTitle(user)}» продлена на ${days} дн. Создан платёж №${res.payment.id} (${formatPaymentAmount(res.payment.amount, res.payment.currency)}).`;
    });
  };

  const revoke = (user: AdminUserDTO) => {
    void runAction(`revoke:${user.userId}`, async () => {
      await api.adminRevokeSubscription(user.userId);
      return `Подписка «${userTitle(user)}» отозвана: платные функции отключены, активным остался один поиск.`;
    });
  };

  const ban = (user: AdminUserDTO) => {
    const reason = draftFor(user.userId).banReason.trim();
    if (!reason) {
      setNotice({ type: "err", text: "Укажите причину бана." });
      return;
    }
    void runAction(`ban:${user.userId}`, async () => {
      await api.adminBanUser(user.userId, reason);
      setDrafts((prev) => {
        const current = prev[user.userId];
        if (!current) return prev;
        return { ...prev, [user.userId]: { ...current, banReason: "" } };
      });
      return `Пользователь «${userTitle(user)}» забанен: платные функции отключены, ожидающие платежи отменены.`;
    });
  };

  const unban = (user: AdminUserDTO) => {
    void runAction(`unban:${user.userId}`, async () => {
      await api.adminUnbanUser(user.userId);
      return `Бан с пользователя «${userTitle(user)}» снят.`;
    });
  };

  return (
    <section className="admin-panel" aria-labelledby="admin-users-title">
      <header className="admin-panel__head">
        <div>
          <span className="mono-label">ПРОФИЛИ И ДОСТУП</span>
          <h2 id="admin-users-title">Пользователи и подписки</h2>
        </div>
        <button type="button" className="btn btn--outline btn--sm" onClick={users.refresh}>
          <RefreshCw size={13} aria-hidden="true" /> ОБНОВИТЬ
        </button>
      </header>

      <form className="admin-toolbar" onSubmit={applySearch} role="search">
        <label className="setfield" htmlFor="admin-users-search">
          <span className="mono-label">ПОИСК ПО ID, @USERNAME ИЛИ ИМЕНИ</span>
          <input
            id="admin-users-search"
            className="input input--sm"
            type="search"
            value={searchInput}
            autoComplete="off"
            placeholder="например, 123456789 или @username"
            onChange={(e) => setSearchInput(e.target.value)}
          />
        </label>
        <div className="admin-toolbar__actions">
          <button type="submit" className="btn btn--ink btn--sm">
            <Search size={13} aria-hidden="true" /> НАЙТИ
          </button>
          {(query || searchInput) && (
            <button type="button" className="btn btn--outline btn--sm" onClick={resetSearch}>
              <X size={13} aria-hidden="true" /> СБРОСИТЬ
            </button>
          )}
        </div>
        <p className="setfield__hint admin-toolbar__hint">
          Ручное продление создаёт одобренный платёж `admin` и добавляет дни к текущему сроку (или от текущего момента).
          Отзыв идемпотентен; бан сразу отключает платные функции и отменяет ожидающие платежи.
        </p>
      </form>

      <NoticeBanner notice={notice} floating onDismiss={() => setNotice(null)} />

      {!data && users.loading && <AdminLoading>ЗАГРУЗКА ПОЛЬЗОВАТЕЛЕЙ…</AdminLoading>}
      {!data && users.error && (
        <AdminError title="СПИСОК ПОЛЬЗОВАТЕЛЕЙ НЕДОСТУПЕН" message={users.error} onRetry={users.refresh} />
      )}

      {data && (
        <>
          {users.error && (
            <div className="notice notice--err" role="status">
              <span>Не удалось обновить список: {users.error}</span>
            </div>
          )}
          <p className="admin-panel__meta">
            НАЙДЕНО ПРОФИЛЕЙ: {data.total}
            {query ? ` · ФИЛЬТР «${query}»` : ""} · ЛИМИТ {data.limit} НА СТРАНИЦУ
          </p>

          {data.items.length === 0 ? (
            <p className="admin-empty">Пользователи не найдены. Измените поисковый запрос или сбросьте фильтр.</p>
          ) : (
            <div className="admin-list">
              {data.items.map((user) => {
                const sub = user.subscription;
                const draft = draftFor(user.userId);
                return (
                  <article key={user.userId} className={cx("admin-item", sub.banned && "is-banned")}>
                    <header className="admin-item__head">
                      <div>
                        <h3 className="admin-item__title">{userTitle(user)}</h3>
                        <p className="admin-item__sub">
                          ID: {user.userId}
                          {user.telegramUserId ? ` · TELEGRAM: ${user.telegramUserId}` : ""}
                        </p>
                      </div>
                      <div className="admin-pills">
                        <span className={cx("pill", sub.active ? "pill--approved" : "pill--cancelled")}>
                          {sub.active ? "ПЛАТНЫЙ АКТИВЕН" : sub.plan === "paid" ? "СРОК ИСТЁК" : "БЕСПЛАТНЫЙ"}
                        </span>
                        {sub.banned && <span className="pill pill--rejected">ЗАБАНЕН</span>}
                        {user.pendingPaymentsCount > 0 && (
                          <span className="pill pill--pending">ЖДЁТ ПЛАТЕЖЕЙ: {user.pendingPaymentsCount}</span>
                        )}
                      </div>
                    </header>

                    <dl className="admin-facts">
                      <div>
                        <dt>Срок подписки</dt>
                        <dd>
                          {sub.active && sub.expiresAt != null
                            ? `до ${formatDateTime(sub.expiresAt)}`
                            : sub.expiresAt != null
                              ? `истёк ${formatDateTime(sub.expiresAt)}`
                              : "не оформлялась"}
                        </dd>
                      </div>
                      <div>
                        <dt>Поиски</dt>
                        <dd>
                          активных {sub.activeWatchlists} · всего {sub.totalWatchlists}
                        </dd>
                      </div>
                      <div>
                        <dt>Платежи</dt>
                        <dd>
                          всего {user.paymentsCount} · ждут {user.pendingPaymentsCount} · одобрено{" "}
                          {user.approvedPaymentsCount}
                        </dd>
                      </div>
                      <div>
                        <dt>Последний платёж</dt>
                        <dd>{user.lastPaymentAt ? formatDateTime(user.lastPaymentAt) : "—"}</dd>
                      </div>
                      <div>
                        <dt>Регистрация</dt>
                        <dd>{user.createdAt ? formatDateTime(user.createdAt) : "—"}</dd>
                      </div>
                      <div>
                        <dt>Последняя активность</dt>
                        <dd>{user.lastSeenAt ? formatDateTime(user.lastSeenAt) : "—"}</dd>
                      </div>
                    </dl>

                    {sub.banned && (
                      <p className="admin-warn">
                        Бан: {sub.banReason ?? "причина не указана"}
                        {sub.bannedAt ? ` · с ${formatDateTime(sub.bannedAt)}` : ""}
                      </p>
                    )}

                    <div className="admin-actions">
                      <div className="admin-actiongrid">
                        <label className="setfield">
                          <span className="mono-label">ПРОДЛИТЬ НА, ДН.</span>
                          <input
                            className="input input--sm"
                            type="text"
                            inputMode="numeric"
                            value={draft.days}
                            disabled={busyAny}
                            onChange={(e) => patchDraft(user.userId, { days: e.target.value })}
                          />
                        </label>
                        <label className="setfield">
                          <span className="mono-label">ЗАМЕТКА К ПЛАТЕЖУ</span>
                          <input
                            className="input input--sm"
                            type="text"
                            value={draft.note}
                            disabled={busyAny}
                            placeholder="Необязательно"
                            onChange={(e) => patchDraft(user.userId, { note: e.target.value })}
                          />
                        </label>
                        <button
                          type="button"
                          className="btn btn--primary btn--sm"
                          disabled={busyAny}
                          onClick={() => grant(user)}
                        >
                          <UserCheck size={13} aria-hidden="true" />{" "}
                          {busy === `grant:${user.userId}` ? "ПРОДЛЕВАЕМ…" : "ПРОДЛИТЬ"}
                        </button>
                      </div>

                      {!sub.banned ? (
                        <div className="admin-actiongrid">
                          <label className="setfield admin-field--wide">
                            <span className="mono-label">ПРИЧИНА БАНА</span>
                            <input
                              className="input input--sm"
                              type="text"
                              value={draft.banReason}
                              disabled={busyAny}
                              placeholder="Обязательно — видна пользователю в панели подписки"
                              onChange={(e) => patchDraft(user.userId, { banReason: e.target.value })}
                            />
                          </label>
                          <button
                            type="button"
                            className="btn btn--outline btn--sm admin-btn--danger"
                            disabled={busyAny}
                            onClick={() => ban(user)}
                          >
                            {busy === `ban:${user.userId}` ? "БАНИМ…" : "ЗАБАНИТЬ"}
                          </button>
                          {(sub.active || sub.expiresAt != null) && (
                            <button
                              type="button"
                              className="btn btn--outline btn--sm"
                              disabled={busyAny}
                              onClick={() => {
                                setNotice(null);
                                setConfirmRevoke(user.userId);
                              }}
                            >
                              {busy === `revoke:${user.userId}` ? "ОТЗЫВАЕМ…" : "ОТОЗВАТЬ"}
                            </button>
                          )}
                        </div>
                      ) : (
                        <div className="admin-actiongrid admin-actiongrid--single">
                          <button
                            type="button"
                            className="btn btn--ink btn--sm"
                            disabled={busyAny}
                            onClick={() => unban(user)}
                          >
                            {busy === `unban:${user.userId}` ? "РАЗБАНИВАЕМ…" : "РАЗБАНИТЬ"}
                          </button>
                        </div>
                      )}

                      {confirmRevoke === user.userId && (
                        <div className="admin-confirm" role="alert">
                          <span className="admin-confirm__text">
                            Отозвать подписку и отключить платные функции? Данные и поиски сохранятся.
                          </span>
                          <button
                            type="button"
                            className="btn btn--primary btn--sm"
                            disabled={busyAny}
                            onClick={() => revoke(user)}
                          >
                            ДА, ОТОЗВАТЬ
                          </button>
                          <button
                            type="button"
                            className="btn btn--outline btn--sm"
                            disabled={busyAny}
                            onClick={() => setConfirmRevoke(null)}
                          >
                            ОТМЕНА
                          </button>
                        </div>
                      )}
                    </div>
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
              setConfirmRevoke(null);
              setNotice(null);
            }}
          />
        </>
      )}
    </section>
  );
}
