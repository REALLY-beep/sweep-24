import { describe, expect, it } from "vitest";
import { normalizePriceInput, priceParam, priceRangeError } from "./priceFilter";

describe("ценовые фильтры ленты", () => {
  it("оставляет только целые цифры и ограничивает длину серверным максимумом", () => {
    expect(normalizePriceInput("150 000 ₸")).toBe("150000");
    expect(normalizePriceInput("от 120000 до 150000")).toBe("120000150000");
    expect(normalizePriceInput("-500")).toBe("500");
    expect(normalizePriceInput("12.5")).toBe("125");
    expect(normalizePriceInput("99999999999999999999")).toBe("999999999999999");
    expect(normalizePriceInput("abc")).toBe("");
  });

  it("пустая строка выключает фильтр, цифры превращаются в число", () => {
    expect(priceParam("")).toBeUndefined();
    expect(priceParam("   ")).toBeUndefined();
    expect(priceParam("12abc")).toBeUndefined();
    expect(priceParam("-5")).toBeUndefined();
    expect(priceParam("0")).toBe(0);
    expect(priceParam("150000")).toBe(150000);
    expect(priceParam("999999999999999")).toBe(999999999999999);
    expect(priceParam("999999999999999")!).toBeLessThan(1e15);
  });

  it("сообщает о перевёрнутом диапазоне цен только когда заданы обе границы", () => {
    expect(priceRangeError("150000", "100000")).toContain("Минимальная цена больше максимальной");
    expect(priceRangeError("150000", "150000")).toBeNull();
    expect(priceRangeError("100000", "150000")).toBeNull();
    expect(priceRangeError("150000", "")).toBeNull();
    expect(priceRangeError("", "100000")).toBeNull();
    expect(priceRangeError("abc", "100000")).toBeNull();
  });
});
