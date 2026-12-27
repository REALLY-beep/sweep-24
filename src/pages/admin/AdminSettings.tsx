import { useEffect, useRef, useState, type FormEvent } from "react";
import { RefreshCw, RotateCcw, Save } from "lucide-react";
import {
  SUBSCRIPTION_LIMITS,
  formatUsdtAmount,
  type AdminSettingsDTO,
  type TariffSettings
} from "../../../shared/subscription";
import { api } from "../../lib/api";
import { buildTariffPatch, toTariffForm, type TariffFormState } from "../../lib/adminForm";
import { cx, formatDateTime, formatNumber } from "../../lib/format";
import { usePolling } from "../../lib/usePolling";
import { AdminError, AdminLoading, NoticeBanner, type ActionNotice } from "./shared";

/** Настройки тарифа: цены Stars/Kaspi/USDT, срок, напоминание и реквизиты получателя. */
export function AdminSettings() {
  const settings = usePolling(api.adminSettings, 20000, []);
  const data = settings.data;

  const [form, setForm] = useState<TariffFormState | null>(() => (data ? toTariffForm(data.tariff) : null));
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState<ActionNotice | null>(null);
  const lastSyncedRef = useRef<string | null>(data ? JSON.stringify(data.tariff) : null);

  // Подтягиваем тариф с сервера, пока администратор не начал править форму.
  useEffect(() => {
    if (!data) return;
    const json = JSON.stringify(data.tariff);
    if (!dirty && lastSyncedRef.current !== json) {
      lastSyncedRef.current = json;
      setForm(toTariffForm(data.tariff));
    }
  }, [data, dirty]);

  const activeForm = form ?? (data ? toTariffForm(data.tariff) : null);
  const preview = data && activeForm ? buildTariffPatch(data.tariff, activeForm) : null;

  const update = (field: keyof TariffFormState, value: string) => {
    if (!activeForm) return;
    setForm({ ...activeForm, [field]: value });
    setDirty(true);
    if (note) setNote(null);
  };

  const resetForm = () => {
    if (!data) return;
    lastSyncedRef.current = JSON.stringify(data.tariff);
    setForm(toTariffForm(data.tariff));
    setDirty(false);
    setNote(null);
  };

  const save = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!data || !activeForm || saving) return;
    const built = buildTariffPatch(data.tariff, activeForm);
    if (!built.ok) {
      setNote({ type: "err", text: built.error });
      return;
    }
    if (built.changed.length === 0) {
      setNote({ type: "ok", text: "Изменений нет." });
      setDirty(false);
      return;
    }
    setSaving(true);
    setNote(null);
    try {
      const saved: AdminSettingsDTO & { changed: (keyof TariffSettings)[] } = await api.updateAdminSettings(
        built.patch
      );
      const next: AdminSettingsDTO = { tariff: saved.tariff, updatedAt: saved.updatedAt };
      settings.setData(next);
      lastSyncedRef.current = JSON.stringify(saved.tariff);
      setForm(toTariffForm(saved.tariff));
      setDirty(false);
      setNote({
        type: "ok",
        text: `Тариф сохранён. Изменено полей: ${saved.changed.length}. Новые значения применяются к новым счетам и платежам; уже выданные подписки не пересчитываются.`
      });
    } catch (err) {
      setNote({ type: "err", text: err instanceof Error ? err.message : "Не удалось сохранить тариф" });
    } finally {
      setSaving(false);
    }
  };

  const tariff = data?.tariff;
  const changedCount = preview?.ok ? preview.changed.length : 0;
  const previewError = preview && !preview.ok ? preview.error : null;

  return (
    <section className="admin-panel" aria-labelledby="admin-settings-title">
      <header className="admin-panel__head">
        <div>
          <span className="mono-label">ЦЕНЫ · СРОК · РЕКВИЗИТЫ</span>
          <h2 id="admin-settings-title">Настройки тарифа</h2>
        </div>
        <button type="button" className="btn btn--outline btn--sm" onClick={settings.refresh}>
          <RefreshCw size={13} aria-hidden="true" /> ОБНОВИТЬ
        </button>
      </header>

      {!data && settings.loading && <AdminLoading>ЗАГРУЗКА ТАРИФА…</AdminLoading>}
      {!data && settings.error && (
        <AdminError title="НАСТРОЙКИ ТАРИФА НЕДОСТУПНЫ" message={settings.error} onRetry={settings.refresh} />
      )}

      {data && tariff && activeForm && (
        <>
          {settings.error && (
            <div className="notice notice--err" role="status">
              <span>Не удалось обновить настройки: {settings.error}</span>
            </div>
          )}
          <p className="admin-panel__meta">
            {data.updatedAt
              ? `ПОСЛЕДНЕЕ ИЗМЕНЕНИЕ: ${formatDateTime(data.updatedAt)}`
              : "ЗНАЧЕНИЯ ПО УМОЛЧАНИЮ · ЕЩЁ НЕ МЕНЯЛИСЬ"}
          </p>

          <div className="admin-settings-preview">
            <span>
              Сейчас действует: <b>{formatNumber(tariff.starsAmount)} ⭐</b>,{" "}
              <b>{formatNumber(tariff.kaspiAmountKzt)} ₸</b> или{" "}
              <b>{formatUsdtAmount(tariff.usdtAmount)}</b> за <b>{tariff.durationDays} дн.</b>
            </span>
            <span>
              Напоминание:{" "}
              <b>
                {tariff.reminderDaysBefore > 0 ? `за ${tariff.reminderDaysBefore} дн.` : "не отправляется"}
              </b>
            </span>
          </div>

          <form className="admin-settings-form" onSubmit={(e) => void save(e)}>
            <div className="admin-settings-grid">
              <label className="setfield" htmlFor="admin-stars-amount">
                <span className="mono-label">ЦЕНА В TELEGRAM STARS</span>
                <input
                  id="admin-stars-amount"
                  className="input"
                  type="text"
                  inputMode="numeric"
                  autoComplete="off"
                  value={activeForm.starsAmount}
                  disabled={saving}
                  onChange={(e) => update("starsAmount", e.target.value)}
                />
                <span className="setfield__hint">
                  Целое число от {SUBSCRIPTION_LIMITS.starsAmountMin} до{" "}
                  {formatNumber(SUBSCRIPTION_LIMITS.starsAmountMax)} ⭐. Сейчас: {formatNumber(tariff.starsAmount)} ⭐.
                </span>
              </label>

              <label className="setfield" htmlFor="admin-kaspi-amount">
                <span className="mono-label">ЦЕНА В ТЕНГЕ (KASPI)</span>
                <input
                  id="admin-kaspi-amount"
                  className="input"
                  type="text"
                  inputMode="numeric"
                  autoComplete="off"
                  value={activeForm.kaspiAmountKzt}
                  disabled={saving}
                  onChange={(e) => update("kaspiAmountKzt", e.target.value)}
                />
                <span className="setfield__hint">
                  Целое число от {SUBSCRIPTION_LIMITS.kaspiAmountMin} до{" "}
                  {formatNumber(SUBSCRIPTION_LIMITS.kaspiAmountMax)} ₸. Сейчас:{" "}
                  {formatNumber(tariff.kaspiAmountKzt)} ₸.
                </span>
              </label>

              <label className="setfield" htmlFor="admin-duration-days">
                <span className="mono-label">ДЛИТЕЛЬНОСТЬ ПОДПИСКИ, ДН.</span>
                <input
                  id="admin-duration-days"
                  className="input"
                  type="text"
                  inputMode="numeric"
                  autoComplete="off"
                  value={activeForm.durationDays}
                  disabled={saving}
                  onChange={(e) => update("durationDays", e.target.value)}
                />
                <span className="setfield__hint">
                  От {SUBSCRIPTION_LIMITS.durationDaysMin} до {SUBSCRIPTION_LIMITS.durationDaysMax} дней. Применяется к
                  новым платежам и ручным продлениям по умолчанию.
                </span>
              </label>

              <label className="setfield" htmlFor="admin-reminder-days">
                <span className="mono-label">НАПОМИНАНИЕ ЗА, ДН. ДО ОКОНЧАНИЯ</span>
                <input
                  id="admin-reminder-days"
                  className="input"
                  type="text"
                  inputMode="numeric"
                  autoComplete="off"
                  value={activeForm.reminderDaysBefore}
                  disabled={saving}
                  onChange={(e) => update("reminderDaysBefore", e.target.value)}
                />
                <span className="setfield__hint">
                  0 — не напоминать; максимум {SUBSCRIPTION_LIMITS.reminderDaysBeforeMax} дн. Напоминание уходит один раз.
                </span>
              </label>

              <label className="setfield" htmlFor="admin-kaspi-recipient">
                <span className="mono-label">ПОЛУЧАТЕЛЬ KASPI</span>
                <input
                  id="admin-kaspi-recipient"
                  className="input"
                  type="text"
                  autoComplete="off"
                  maxLength={SUBSCRIPTION_LIMITS.kaspiRecipientMax}
                  value={activeForm.kaspiRecipient}
                  disabled={saving}
                  onChange={(e) => update("kaspiRecipient", e.target.value)}
                />
                <span className="setfield__hint">Имя или подпись получателя перевода — до {SUBSCRIPTION_LIMITS.kaspiRecipientMax} символов.</span>
              </label>

              <label className="setfield" htmlFor="admin-kaspi-phone">
                <span className="mono-label">ТЕЛЕФОН KASPI</span>
                <input
                  id="admin-kaspi-phone"
                  className="input"
                  type="text"
                  inputMode="tel"
                  autoComplete="off"
                  maxLength={SUBSCRIPTION_LIMITS.kaspiPhoneMax}
                  placeholder="+7 700 000 00 00"
                  value={activeForm.kaspiPhone}
                  disabled={saving}
                  onChange={(e) => update("kaspiPhone", e.target.value)}
                />
                <span className="setfield__hint">
                  Можно оставить пустым. Допустимы цифры, пробелы, +, скобки и дефис — до{" "}
                  {SUBSCRIPTION_LIMITS.kaspiPhoneMax} символов.
                </span>
              </label>

              <label className="setfield setfield--full" htmlFor="admin-kaspi-details">
                <span className="mono-label">РЕКВИЗИТЫ И ИНСТРУКЦИЯ KASPI</span>
                <textarea
                  id="admin-kaspi-details"
                  className="input input--area"
                  rows={4}
                  maxLength={SUBSCRIPTION_LIMITS.kaspiDetailsMax}
                  value={activeForm.kaspiDetails}
                  disabled={saving}
                  onChange={(e) => update("kaspiDetails", e.target.value)}
                />
                <span className="setfield__hint">
                  Показывается пользователю в панели подписки. До {SUBSCRIPTION_LIMITS.kaspiDetailsMax} символов;
                  переносы строк сохраняются.
                </span>
              </label>

              <label className="setfield" htmlFor="admin-usdt-amount">
                <span className="mono-label">ЦЕНА В USDT (СЕТЬ TON)</span>
                <input
                  id="admin-usdt-amount"
                  className="input"
                  type="text"
                  inputMode="decimal"
                  autoComplete="off"
                  value={activeForm.usdtAmount}
                  disabled={saving}
                  onChange={(e) => update("usdtAmount", e.target.value)}
                />
                <span className="setfield__hint">
                  От {SUBSCRIPTION_LIMITS.usdtAmountMin} до {formatNumber(SUBSCRIPTION_LIMITS.usdtAmountMax)} USDT, не
                  более {SUBSCRIPTION_LIMITS.usdtAmountDecimals} знаков после запятой. Сейчас:{" "}
                  {formatUsdtAmount(tariff.usdtAmount)}.
                </span>
              </label>

              <label className="setfield setfield--full" htmlFor="admin-usdt-address">
                <span className="mono-label">TON-АДРЕС ПОЛУЧАТЕЛЯ USDT</span>
                <input
                  id="admin-usdt-address"
                  className="input mono"
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="UQ..."
                  value={activeForm.usdtAddress}
                  disabled={saving}
                  onChange={(e) => update("usdtAddress", e.target.value)}
                />
                <span className="setfield__hint">
                  Основная сеть TON (workchain 0): адрес UQ…/EQ… или raw 0:… приводится к UQ…. При смене адреса,
                  цены или срока подписки ожидающие счета USDT отменяются — пользователям нужно создать новый счёт.
                </span>
              </label>
            </div>

            {previewError && dirty && (
              <div className="notice notice--err" role="status">
                <span>{previewError}</span>
              </div>
            )}
            <NoticeBanner notice={note} />

            <div className="setactions">
              <button type="submit" className="btn btn--primary btn--sm" disabled={saving}>
                {saving ? (
                  <span className="spinner spinner--sm" aria-hidden="true" />
                ) : (
                  <Save size={13} aria-hidden="true" />
                )}{" "}
                {saving ? "СОХРАНЯЕМ…" : "СОХРАНИТЬ ТАРИФ"}
              </button>
              <button
                type="button"
                className="btn btn--outline btn--sm"
                disabled={saving || !dirty}
                onClick={resetForm}
              >
                <RotateCcw size={13} aria-hidden="true" /> СБРОСИТЬ ИЗМЕНЕНИЯ
              </button>
              {dirty && (
                <span className={cx("admin-settings-dirty", changedCount === 0 && "is-neutral")}>
                  {changedCount > 0 ? `ИЗМЕНЕНО ПОЛЕЙ: ${changedCount}` : "ЕСТЬ НЕСОХРАНЁННЫЕ ПРАВКИ"}
                </span>
              )}
            </div>
          </form>

          <p className="admin-box__hint">
            Тариф применяется к новым счетам Stars, новым Kaspi-чекам, счетам USDT и продлению по умолчанию в разделе
            «Пользователи». Уже оплаченные и выданные подписки не пересчитываются; автопродление и триал не
            предусмотрены.
          </p>
        </>
      )}
    </section>
  );
}
