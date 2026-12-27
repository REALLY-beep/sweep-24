import { describe, expect, it } from "vitest";
import { formatDiscountPct, formatDiscountToMarket, formatDurationMs, formatPriceDropPct, priceDropPct } from "./format";

describe("снижение цены", () => {
  it("считает процент и метку только при снижении", () => {
    expect(priceDropPct(150_000, 200_000)).toBe(25);
    expect(formatPriceDropPct(150_000, 200_000)).toBe("−25.0%");
    expect(formatPriceDropPct(133_333, 200_000)).toBe("−33.3%");
    expect(formatPriceDropPct(200_000, 200_000)).toBeNull();
    expect(formatPriceDropPct(210_000, 200_000)).toBeNull();
    expect(formatPriceDropPct(150_000, null)).toBeNull();
    expect(formatPriceDropPct(150_000, undefined)).toBeNull();
    expect(formatPriceDropPct(Number.NaN, 200_000)).toBeNull();
    expect(formatPriceDropPct(150_000, 0)).toBeNull();
  });
});

describe("скидка к рынку", () => {
  it("нулевая скидка внутри полосы показывается без минуса и наценки", () => {
    expect(formatDiscountPct(0)).toBe("0.0%");
    expect(formatDiscountPct(-0)).toBe("0.0%");
    expect(formatDiscountToMarket(0)).toBe("в пределах рынка");
    expect(formatDiscountPct(12.34)).toBe("−12.3%");
    expect(formatDiscountPct(-9.87)).toBe("+9.9%");
    expect(formatDiscountToMarket(12.34).replace(/\u00a0/g, " ")).toBe("−12.3% к рынку");
    expect(formatDiscountToMarket(-9.87).replace(/\u00a0/g, " ")).toBe("+9.9% к рынку");
    expect(formatDiscountPct(null)).toBe("—");
    expect(formatDiscountToMarket(undefined)).toBe("—");
  });
});

describe("formatDurationMs", () => {
  it("показывает секунды, минуты, часы и дни, а для отсутствующего замера — прочерк", () => {
    expect(formatDurationMs(8400).replace(/\u00a0/g, " ")).toBe("8.4 с");
    expect(formatDurationMs(801232).replace(/\u00a0/g, " ")).toBe("13 мин 21 с");
    expect(formatDurationMs(3 * 3600_000 + 5 * 60_000).replace(/\u00a0/g, " ")).toBe("3 ч 5 мин");
    expect(formatDurationMs(2 * 24 * 3600_000 + 4 * 3600_000).replace(/\u00a0/g, " ")).toBe("2 дн 4 ч");
    expect(formatDurationMs(0).replace(/\u00a0/g, " ")).toBe("0.0 с");
    expect(formatDurationMs(59_940).replace(/\u00a0/g, " ")).toBe("59.9 с");
    // Округление до 60.0 с не должно давать «60.0 с»: переходим к минутам
    expect(formatDurationMs(59_950).replace(/\u00a0/g, " ")).toBe("1 мин 0 с");
    expect(formatDurationMs(60_000).replace(/\u00a0/g, " ")).toBe("1 мин 0 с");
    expect(formatDurationMs(null)).toBe("—");
    expect(formatDurationMs(undefined)).toBe("—");
    expect(formatDurationMs(Number.NaN)).toBe("—");
    expect(formatDurationMs(-1)).toBe("—");
  });
});
