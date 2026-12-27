import { describe, expect, it } from "vitest";
import { DEFAULT_TARIFF_SETTINGS, type TariffSettings } from "../../shared/subscription";
import { buildTariffPatch, parseTariffNumber, toTariffForm, type TariffFormState } from "./adminForm";

function tariff(overrides: Partial<TariffSettings> = {}): TariffSettings {
  return {
    ...DEFAULT_TARIFF_SETTINGS,
    kaspiPhone: "+7 700 123 45 67",
    ...overrides
  };
}

function form(overrides: Partial<TariffFormState> = {}): TariffFormState {
  return { ...toTariffForm(tariff()), ...overrides };
}

describe("adminForm: преобразование тарифа в форму и обратно", () => {
  it("toTariffForm переводит числа в строки и сохраняет текст как есть", () => {
    expect(toTariffForm(tariff({ kaspiDetails: "Первая строка\nВторая" }))).toEqual({
      starsAmount: "600",
      kaspiAmountKzt: "4500",
      durationDays: "30",
      reminderDaysBefore: "3",
      kaspiRecipient: "SWEEP (24)",
      kaspiPhone: "+7 700 123 45 67",
      kaspiDetails: "Первая строка\nВторая",
      usdtAmount: "10",
      usdtAddress: DEFAULT_TARIFF_SETTINGS.usdtAddress
    });
  });

  it("parseTariffNumber понимает пробелы, запятую и отклоняет пустое значение", () => {
    expect(parseTariffNumber("600")).toBe(600);
    expect(parseTariffNumber(" 4 500 ")).toBe(4500);
    expect(parseTariffNumber("1,5")).toBe(1.5);
    expect(parseTariffNumber("45.0")).toBe(45);
    expect(parseTariffNumber("0")).toBe(0);
    expect(parseTariffNumber("")).toBeNaN();
    expect(parseTariffNumber("   ")).toBeNaN();
    expect(parseTariffNumber("abc")).toBeNaN();
  });
});

describe("adminForm: buildTariffPatch", () => {
  it("без изменений возвращает пустой патч и текущий тариф", () => {
    const current = tariff();
    const built = buildTariffPatch(current, toTariffForm(current));
    expect(built).toEqual({ ok: true, patch: {}, changed: [], next: current });
  });

  it("собирает патч только из изменённых полей и нормализует пробелы", () => {
    const current = tariff();
    const built = buildTariffPatch(
      current,
      form({
        starsAmount: " 750 ",
        kaspiAmountKzt: "5 000",
        durationDays: "30,0",
        kaspiRecipient: "  Иван Петров  "
      })
    );
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.patch).toEqual({ starsAmount: 750, kaspiAmountKzt: 5000, kaspiRecipient: "Иван Петров" });
    // durationDays «30,0» → 30 не меняет значение и в патч не попадает
    expect(built.changed).toEqual(["starsAmount", "kaspiAmountKzt", "kaspiRecipient"]);
    expect(built.next).toEqual({
      ...current,
      starsAmount: 750,
      kaspiAmountKzt: 5000,
      kaspiRecipient: "Иван Петров"
    });
  });

  it("обрезает реквизиты и телефон, сохраняя переносы строк в инструкции", () => {
    const current = tariff();
    const built = buildTariffPatch(
      current,
      form({
        kaspiRecipient: "  SWEEP (24)  ",
        kaspiPhone: "  +7 (700) 123-45-67  ",
        kaspiDetails: "  Перевод на Kaspi.\n\n\n\nВ комментарии ID.  "
      })
    );
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.patch).toEqual({
      kaspiPhone: "+7 (700) 123-45-67",
      kaspiDetails: "Перевод на Kaspi.\n\nВ комментарии ID."
    });
    expect(built.changed).toEqual(["kaspiPhone", "kaspiDetails"]);
    // получатель после trim не изменился
    expect(built.changed).not.toContain("kaspiRecipient");
    expect(built.patch).not.toHaveProperty("kaspiRecipient");
  });

  it("разрешает очистить телефон и инструкцию", () => {
    const current = tariff();
    const built = buildTariffPatch(current, form({ kaspiPhone: "   ", kaspiDetails: "" }));
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.patch).toEqual({ kaspiPhone: "", kaspiDetails: "" });
    expect(built.changed).toEqual(["kaspiPhone", "kaspiDetails"]);
  });

  it("отклоняет пустые числовые поля", () => {
    expect(buildTariffPatch(tariff(), form({ starsAmount: "" }))).toEqual({
      ok: false,
      error: "Цена в Stars должно быть целым числом"
    });
    expect(buildTariffPatch(tariff(), form({ kaspiAmountKzt: "  " }))).toEqual({
      ok: false,
      error: "Цена в тенге должно быть целым числом"
    });
    expect(buildTariffPatch(tariff(), form({ durationDays: "" }))).toEqual({
      ok: false,
      error: "Длительность подписки должно быть целым числом"
    });
    expect(buildTariffPatch(tariff(), form({ reminderDaysBefore: "" }))).toEqual({
      ok: false,
      error: "Напоминание до окончания должно быть целым числом"
    });
  });

  it("отклоняет дробные числа и значения вне диапазона", () => {
    expect(buildTariffPatch(tariff(), form({ starsAmount: "1,5" }))).toEqual({
      ok: false,
      error: "Цена в Stars должно быть целым числом"
    });
    expect(buildTariffPatch(tariff(), form({ starsAmount: "0" }))).toEqual({
      ok: false,
      error: "Цена в Stars должно быть в диапазоне 1..1000000"
    });
    expect(buildTariffPatch(tariff(), form({ kaspiAmountKzt: "99" }))).toEqual({
      ok: false,
      error: "Цена в тенге должно быть в диапазоне 100..100000000"
    });
    expect(buildTariffPatch(tariff(), form({ durationDays: "0" }))).toEqual({
      ok: false,
      error: "Длительность подписки должно быть в диапазоне 1..3650"
    });
    expect(buildTariffPatch(tariff(), form({ reminderDaysBefore: "91" }))).toEqual({
      ok: false,
      error: "Напоминание до окончания должно быть в диапазоне 0..90"
    });
  });

  it("принимает нулевое напоминание и отклоняет неверный телефон", () => {
    const zero = buildTariffPatch(tariff(), form({ reminderDaysBefore: "0" }));
    expect(zero.ok).toBe(true);
    if (zero.ok) {
      expect(zero.patch).toEqual({ reminderDaysBefore: 0 });
      expect(zero.next.reminderDaysBefore).toBe(0);
    }

    expect(buildTariffPatch(tariff(), form({ kaspiPhone: "позвоните мне" }))).toEqual({
      ok: false,
      error: "Телефон Kaspi должен содержать только цифры, пробелы, +, скобки и дефис"
    });
  });

  it("собирает патч USDT: дробная цена с запятой и нормализованный TON-адрес", () => {
    const current = tariff();
    const built = buildTariffPatch(current, form({ usdtAmount: " 12,5 ", usdtAddress: " 0:b113a994b5024a16719f69139328eb759596c38a25f59028b146fecdc3621dfe " }));
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.patch).toEqual({
      usdtAmount: 12.5,
      usdtAddress: "UQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_p0p"
    });
    expect(built.changed).toEqual(["usdtAmount", "usdtAddress"]);
  });

  it("отклоняет некорректные цену и адрес USDT", () => {
    expect(buildTariffPatch(tariff(), form({ usdtAmount: "" }))).toEqual({
      ok: false,
      error: "Цена в USDT должно быть числом"
    });
    expect(buildTariffPatch(tariff(), form({ usdtAmount: "10.123" }))).toEqual({
      ok: false,
      error: "Цена в USDT должна иметь не более 2 знаков после запятой"
    });
    expect(buildTariffPatch(tariff(), form({ usdtAmount: "0" }))).toEqual({
      ok: false,
      error: "Цена в USDT должно быть в диапазоне 1..100000"
    });
    expect(buildTariffPatch(tariff(), form({ usdtAddress: "EQbad" }))).toEqual({
      ok: false,
      error: "Некорректный TON-адрес получателя USDT"
    });
  });
});
