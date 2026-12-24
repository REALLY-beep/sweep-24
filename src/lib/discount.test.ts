import { describe, expect, it } from "vitest";
import { DISCOUNT_THRESHOLD_ERROR, discountPctError, parseDiscountPct } from "./discount";

describe("порог скидки поиска", () => {
  it("принимает пустое значение, обычные и отрицательные проценты в пределах −100…100", () => {
    expect(parseDiscountPct("")).toEqual({ ok: true, value: null });
    expect(parseDiscountPct("  ")).toEqual({ ok: true, value: null });
    expect(parseDiscountPct("15")).toEqual({ ok: true, value: 15 });
    expect(parseDiscountPct("12,5")).toEqual({ ok: true, value: 12.5 });
    expect(parseDiscountPct("-10")).toEqual({ ok: true, value: -10 });
    expect(parseDiscountPct("-100")).toEqual({ ok: true, value: -100 });
    expect(parseDiscountPct("100")).toEqual({ ok: true, value: 100 });
  });

  it("отклоняет значение вне диапазона и нечисловой ввод", () => {
    expect(parseDiscountPct("150")).toEqual({ ok: false, error: DISCOUNT_THRESHOLD_ERROR });
    expect(parseDiscountPct("-101")).toEqual({ ok: false, error: DISCOUNT_THRESHOLD_ERROR });
    expect(parseDiscountPct("abc")).toEqual({ ok: false, error: DISCOUNT_THRESHOLD_ERROR });
    expect(discountPctError("150")).toBe(DISCOUNT_THRESHOLD_ERROR);
    expect(discountPctError("")).toBeNull();
    expect(discountPctError("-25")).toBeNull();
  });
});
