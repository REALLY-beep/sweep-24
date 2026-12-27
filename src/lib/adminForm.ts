import {
  TARIFF_FIELDS,
  mergeTariffSettings,
  type TariffSettings
} from "../../shared/subscription";

/** Поля формы тарифа в `/admin`: числа хранятся строками, чтобы показывать ошибки ввода. */
export interface TariffFormState {
  starsAmount: string;
  kaspiAmountKzt: string;
  durationDays: string;
  reminderDaysBefore: string;
  kaspiRecipient: string;
  kaspiPhone: string;
  kaspiDetails: string;
  usdtAmount: string;
  usdtAddress: string;
}

export function toTariffForm(tariff: TariffSettings): TariffFormState {
  return {
    starsAmount: String(tariff.starsAmount),
    kaspiAmountKzt: String(tariff.kaspiAmountKzt),
    durationDays: String(tariff.durationDays),
    reminderDaysBefore: String(tariff.reminderDaysBefore),
    kaspiRecipient: tariff.kaspiRecipient,
    kaspiPhone: tariff.kaspiPhone,
    kaspiDetails: tariff.kaspiDetails,
    usdtAmount: String(tariff.usdtAmount),
    usdtAddress: tariff.usdtAddress
  };
}

/** Число из текстового поля: пробелы игнорируются, запятая понимается как точка; пустое — NaN. */
export function parseTariffNumber(raw: string): number {
  const cleaned = raw.trim().replace(/\s+/g, "").replace(",", ".");
  if (cleaned === "") return Number.NaN;
  return Number(cleaned);
}

export type TariffPatchBuild =
  | { ok: true; patch: Partial<TariffSettings>; changed: (keyof TariffSettings)[]; next: TariffSettings }
  | { ok: false; error: string };

/**
 * Собирает патч только из изменённых полей и валидирует его тем же
 * `mergeTariffSettings`, что и сервер. Пустые числа становятся NaN и отклоняются.
 */
export function buildTariffPatch(current: TariffSettings, form: TariffFormState): TariffPatchBuild {
  const candidate: TariffSettings = {
    starsAmount: parseTariffNumber(form.starsAmount),
    kaspiAmountKzt: parseTariffNumber(form.kaspiAmountKzt),
    durationDays: parseTariffNumber(form.durationDays),
    reminderDaysBefore: parseTariffNumber(form.reminderDaysBefore),
    kaspiRecipient: form.kaspiRecipient.trim(),
    kaspiPhone: form.kaspiPhone.trim(),
    kaspiDetails: form.kaspiDetails.trim(),
    usdtAmount: parseTariffNumber(form.usdtAmount),
    usdtAddress: form.usdtAddress.trim()
  };
  const checked = mergeTariffSettings(current, candidate);
  if (!checked.ok) return checked;
  const changed = TARIFF_FIELDS.filter((field) => checked.settings[field] !== current[field]);
  const patch: Partial<TariffSettings> = {};
  for (const field of changed) {
    (patch as Record<string, string | number>)[field] = checked.settings[field];
  }
  return { ok: true, patch, changed, next: checked.settings };
}
