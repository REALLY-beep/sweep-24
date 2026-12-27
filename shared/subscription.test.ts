import { describe, expect, it } from "vitest";
import {
  DAY_MS,
  DEFAULT_TARIFF_SETTINGS,
  FREE_MAX_ACTIVE_WATCHLISTS,
  PAYMENT_PROVIDER_LABELS,
  RISK_FLAG_LABELS,
  SUBSCRIPTION_LIMITS,
  SUBSCRIPTION_STATUS_LABELS,
  TARIFF_FIELDS,
  defaultTariffSettings,
  formatUsdtAmount,
  mergeTariffSettings,
  normalizeTariffSettings
} from "./subscription";
import { USDT_TON_MASTER_ADDRESS } from "./tonAddress";

const WALLET = "UQAWhTjb_BVHPABBRAs0m5vyDv3nZgZxvG_zsJeRP2gHqqr5";

describe("Контракт подписки: значения по умолчанию", () => {
  it("фиксирует цены 1.0.0: 600 Stars, 4 500 ₸, 30 дней, 10 USDT и напоминание за 3 дня", () => {
    expect(DEFAULT_TARIFF_SETTINGS).toMatchObject({
      starsAmount: 600,
      kaspiAmountKzt: 4500,
      durationDays: 30,
      reminderDaysBefore: 3,
      usdtAmount: 10,
      usdtAddress: WALLET
    });
    expect(FREE_MAX_ACTIVE_WATCHLISTS).toBe(1);
    expect(DAY_MS).toBe(86_400_000);
    expect(Object.isFrozen(DEFAULT_TARIFF_SETTINGS)).toBe(true);
  });

  it("defaultTariffSettings возвращает независимую копию", () => {
    const a = defaultTariffSettings();
    a.starsAmount = 1;
    const b = defaultTariffSettings();
    expect(b.starsAmount).toBe(600);
    expect(b).not.toBe(DEFAULT_TARIFF_SETTINGS);
  });

  it("все поля тарифа имеют подписи статусов и провайдеров", () => {
    expect(TARIFF_FIELDS).toEqual([
      "starsAmount",
      "kaspiAmountKzt",
      "durationDays",
      "reminderDaysBefore",
      "kaspiRecipient",
      "kaspiPhone",
      "kaspiDetails",
      "usdtAmount",
      "usdtAddress"
    ]);
    expect(SUBSCRIPTION_STATUS_LABELS).toMatchObject({
      pending: "На проверке",
      approved: "Одобрен",
      rejected: "Отклонён",
      cancelled: "Отменён"
    });
    expect(PAYMENT_PROVIDER_LABELS.stars).toBe("Telegram Stars");
    expect(PAYMENT_PROVIDER_LABELS.kaspi).toBe("Kaspi");
    expect(PAYMENT_PROVIDER_LABELS.usdt).toBe("USDT (TON)");
    expect(PAYMENT_PROVIDER_LABELS.admin).toBe("Ручная выдача");
    expect(formatUsdtAmount(10)).toBe("10 USDT");
    expect(formatUsdtAmount(10.01)).toBe("10.01 USDT");
    expect(formatUsdtAmount(10.015)).toBe("10.02 USDT");
    expect(RISK_FLAG_LABELS.manual_review).toBeTruthy();
    expect(RISK_FLAG_LABELS.unofficial_domain).toBeTruthy();
  });
});

describe("normalizeTariffSettings: мягкое чтение сохранённых настроек", () => {
  it("не-объект и пустой объект дают дефолты", () => {
    for (const raw of [null, undefined, "x", 42, [], true]) {
      expect(normalizeTariffSettings(raw)).toEqual(defaultTariffSettings());
    }
    expect(normalizeTariffSettings({})).toEqual(defaultTariffSettings());
  });

  it("сохраняет корректные поля и подставляет дефолты вместо битых", () => {
    const out = normalizeTariffSettings({
      starsAmount: 750,
      kaspiAmountKzt: "4500", // строка — битое
      durationDays: 45,
      reminderDaysBefore: 0,
      kaspiRecipient: "  Иван   Петров ",
      kaspiPhone: "+7 (777) 123-45-67",
      kaspiDetails: "Перевод на Kaspi Gold.\r\n\r\n\r\n\r\nВ комментарии ID.",
      unknownField: "ignored"
    });
    expect(out).toEqual({
      starsAmount: 750,
      kaspiAmountKzt: 4500,
      durationDays: 45,
      reminderDaysBefore: 0,
      kaspiRecipient: "Иван Петров",
      kaspiPhone: "+7 (777) 123-45-67",
      kaspiDetails: "Перевод на Kaspi Gold.\n\nВ комментарии ID.",
      usdtAmount: 10,
      usdtAddress: WALLET
    });
  });

  it("валидирует USDT: дробная сумма до 2 знаков и TON-адрес mainnet", () => {
    expect(normalizeTariffSettings({ usdtAmount: 12.5, usdtAddress: USDT_TON_MASTER_ADDRESS })).toMatchObject({
      usdtAmount: 12.5,
      usdtAddress: "UQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_p0p"
    });
    // raw-адрес нормализуется в UQ...
    expect(
      normalizeTariffSettings({
        usdtAddress: "0:168538dbfc15473c0041440b349b9bf20efde7660671bc6ff3b097913f6807aa"
      }).usdtAddress
    ).toBe(WALLET);
    // мусор/дробность/диапазон/битый адрес откатываются к дефолтам
    expect(normalizeTariffSettings({ usdtAmount: 10.123 }).usdtAmount).toBe(10);
    expect(normalizeTariffSettings({ usdtAmount: "10" }).usdtAmount).toBe(10);
    expect(normalizeTariffSettings({ usdtAmount: 0.5 }).usdtAmount).toBe(10);
    expect(normalizeTariffSettings({ usdtAmount: 100_001 }).usdtAmount).toBe(10);
    expect(normalizeTariffSettings({ usdtAddress: "not-an-address" }).usdtAddress).toBe(WALLET);
    expect(normalizeTariffSettings({ usdtAddress: 42 }).usdtAddress).toBe(WALLET);
  });

  it("отбрасывает числа вне диапазонов, дробные и нечисловые значения", () => {
    const out = normalizeTariffSettings({
      starsAmount: 0,
      kaspiAmountKzt: 4.5,
      durationDays: SUBSCRIPTION_LIMITS.durationDaysMax + 1,
      reminderDaysBefore: -1
    });
    expect(out).toEqual(defaultTariffSettings());
    // Границы диапазонов включительно.
    const edges = normalizeTariffSettings({
      starsAmount: SUBSCRIPTION_LIMITS.starsAmountMin,
      kaspiAmountKzt: SUBSCRIPTION_LIMITS.kaspiAmountMax,
      durationDays: SUBSCRIPTION_LIMITS.durationDaysMin,
      reminderDaysBefore: SUBSCRIPTION_LIMITS.reminderDaysBeforeMax
    });
    expect(edges.starsAmount).toBe(1);
    expect(edges.kaspiAmountKzt).toBe(100_000_000);
    expect(edges.durationDays).toBe(1);
    expect(edges.reminderDaysBefore).toBe(90);
  });

  it("валидирует строковые реквизиты: телефон, длина и управляющие символы", () => {
    expect(normalizeTariffSettings({ kaspiPhone: "abc" }).kaspiPhone).toBe(DEFAULT_TARIFF_SETTINGS.kaspiPhone);
    expect(normalizeTariffSettings({ kaspiPhone: "1" }).kaspiPhone).toBe(DEFAULT_TARIFF_SETTINGS.kaspiPhone);
    expect(normalizeTariffSettings({ kaspiPhone: "8 707 000 00 00" }).kaspiPhone).toBe("8 707 000 00 00");
    expect(normalizeTariffSettings({ kaspiPhone: "" }).kaspiPhone).toBe("");
    expect(normalizeTariffSettings({ kaspiPhone: 777 }).kaspiPhone).toBe(DEFAULT_TARIFF_SETTINGS.kaspiPhone);

    expect(normalizeTariffSettings({ kaspiRecipient: "x".repeat(121) }).kaspiRecipient).toBe(
      DEFAULT_TARIFF_SETTINGS.kaspiRecipient
    );
    expect(normalizeTariffSettings({ kaspiRecipient: 42 }).kaspiRecipient).toBe(DEFAULT_TARIFF_SETTINGS.kaspiRecipient);

    expect(normalizeTariffSettings({ kaspiDetails: "y".repeat(501) }).kaspiDetails).toBe(
      DEFAULT_TARIFF_SETTINGS.kaspiDetails
    );
    expect(normalizeTariffSettings({ kaspiDetails: null }).kaspiDetails).toBe(DEFAULT_TARIFF_SETTINGS.kaspiDetails);
    // Управляющие символы вычищаются, табы схлопываются в один пробел.
    expect(normalizeTariffSettings({ kaspiDetails: "a\u0007b\t\tc" }).kaspiDetails).toBe("a b c");
  });

  it("не мутирует исходный объект", () => {
    const raw = { starsAmount: 700, kaspiRecipient: "  Тест  " };
    const snapshot = JSON.stringify(raw);
    normalizeTariffSettings(raw);
    expect(JSON.stringify(raw)).toBe(snapshot);
  });
});

describe("mergeTariffSettings: строгая проверка изменений из /admin", () => {
  const current = defaultTariffSettings();

  it("отклоняет не-объект, пустой патч и неизвестные поля", () => {
    expect(mergeTariffSettings(current, null)).toEqual({
      ok: false,
      error: "Тело запроса должно быть JSON-объектом"
    });
    expect(mergeTariffSettings(current, [])).toEqual({ ok: false, error: "Тело запроса должно быть JSON-объектом" });
    expect(mergeTariffSettings(current, {})).toEqual({ ok: false, error: "Укажите хотя бы одно поле тарифа" });
    expect(mergeTariffSettings(current, { starsAmount: 900, adminPassword: "x" })).toEqual({
      ok: false,
      error: "Неподдерживаемое поле тарифа: adminPassword"
    });
  });

  it("применяет валидный частичный патч и не мутирует текущие настройки", () => {
    const res = mergeTariffSettings(current, {
      starsAmount: 900,
      kaspiRecipient: "  Денис  ",
      kaspiPhone: "+7 701 000 00 00",
      durationDays: 60
    });
    expect(res).toEqual({
      ok: true,
      settings: {
        ...current,
        starsAmount: 900,
        kaspiRecipient: "Денис",
        kaspiPhone: "+7 701 000 00 00",
        durationDays: 60
      }
    });
    expect(current.starsAmount).toBe(600);
    expect(current.kaspiRecipient).toBe(DEFAULT_TARIFF_SETTINGS.kaspiRecipient);
  });

  it("адресно сообщает об ошибочном поле", () => {
    expect(mergeTariffSettings(current, { durationDays: 0 })).toEqual({
      ok: false,
      error: "Длительность подписки должно быть в диапазоне 1..3650"
    });
    expect(mergeTariffSettings(current, { starsAmount: 1.5 })).toEqual({
      ok: false,
      error: "Цена в Stars должно быть целым числом"
    });
    expect(mergeTariffSettings(current, { kaspiAmountKzt: "4500" })).toEqual({
      ok: false,
      error: "Цена в тенге должно быть целым числом"
    });
    expect(mergeTariffSettings(current, { reminderDaysBefore: 91 })).toEqual({
      ok: false,
      error: "Напоминание до окончания должно быть в диапазоне 0..90"
    });
    expect(mergeTariffSettings(current, { kaspiPhone: "позвоните" })).toEqual({
      ok: false,
      error: "Телефон Kaspi должен содержать только цифры, пробелы, +, скобки и дефис"
    });
    expect(mergeTariffSettings(current, { kaspiRecipient: "z".repeat(121) })).toEqual({
      ok: false,
      error: "Получатель Kaspi длиннее 120 символов"
    });
    expect(mergeTariffSettings(current, { kaspiDetails: "z".repeat(501) })).toEqual({
      ok: false,
      error: "Реквизиты Kaspi длиннее 500 символов"
    });
    expect(mergeTariffSettings(current, { usdtAmount: 10.123 })).toEqual({
      ok: false,
      error: "Цена в USDT должна иметь не более 2 знаков после запятой"
    });
    expect(mergeTariffSettings(current, { usdtAmount: "10" })).toEqual({
      ok: false,
      error: "Цена в USDT должно быть числом"
    });
    expect(mergeTariffSettings(current, { usdtAmount: 0 })).toEqual({
      ok: false,
      error: "Цена в USDT должно быть в диапазоне 1..100000"
    });
    expect(mergeTariffSettings(current, { usdtAddress: "EQbad" })).toEqual({
      ok: false,
      error: "Некорректный TON-адрес получателя USDT"
    });
    expect(mergeTariffSettings(current, { usdtAddress: 123 })).toEqual({
      ok: false,
      error: "Адрес USDT должен быть строкой"
    });
  });

  it("неизвестное поле отклоняет патч даже при валидных известных полях", () => {
    const res = mergeTariffSettings(current, { durationDays: 30, extra: true });
    expect(res).toEqual({ ok: false, error: "Неподдерживаемое поле тарифа: extra" });
  });
});
