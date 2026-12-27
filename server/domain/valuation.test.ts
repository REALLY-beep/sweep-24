import { describe, expect, it } from "vitest";
import { priorPrice } from "./ontology";
import { buildValuation, normalizeValuationInBand, rangeGatedDiscount, type Comp, type Valuation, type ValuationInput } from "./valuation";

const baseInput: ValuationInput = {
  modelKey: "iphone-13",
  storageGb: 128,
  price: 150000,
  city: "Алматы",
  condition: "good",
  title: "iPhone 13 128GB Midnight",
  description: "Состояние хорошее, всё работает, без дефектов. Аккумулятор 91%. Полный комплект: коробка, чек.",
  hasPhoto: true,
  sellerNew: false,
  sellerRating: 4.8,
  sellerListings: 4,
  latencyMs: 14000
};

describe("оценщик стоимости", () => {
  it("приор зависит от города и состояния", () => {
    const almaty = priorPrice("iphone-13", 128, "Алматы", "good").price;
    const shymkent = priorPrice("iphone-13", 128, "Шымкент", "good").price;
    const damaged = priorPrice("iphone-13", 128, "Алматы", "damaged").price;
    expect(almaty).toBe(185000);
    expect(shymkent).toBeLessThan(almaty);
    expect(damaged).toBeLessThan(almaty);
  });

  it("выгодная цена без компаров получает вердикт deal и объяснение", () => {
    const v = buildValuation(baseInput, []);
    expect(v.marketEstimate).toBeGreaterThan(180000);
    expect(v.discountPct).toBeGreaterThan(15);
    expect(v.verdict).toBe("deal");
    expect(v.score).toBeGreaterThan(40);
    expect(v.risk.map((r) => r.code)).not.toContain("too_cheap");
    expect(v.reasons.length).toBeGreaterThanOrEqual(3);
    expect(v.method).toBe("prior");
    expect(v.signals.batteryPct).toBe(91);
    expect(v.signals.completeSet).toBe(true);
  });

  it("считает рынок как 80% средней OLX, диапазон 60–100% и нормализует компары", () => {
    const comps: Comp[] = [
      { price: 180000, city: "Алматы", condition: "good" },
      { price: 175000, city: "Алматы", condition: "good" },
      { price: 190000, city: "Алматы", condition: "good" },
      { price: 200000, city: "Шымкент", condition: "good" },
      { price: 160000, city: "Алматы", condition: "damaged" }
    ];
    const v = buildValuation(baseInput, comps);
    expect(v.method).toBe("comparables");
    expect(v.comps).toBe(4);
    expect(v.confidence).toBe("medium");
    // Шымкент нормализуется к Алматы (÷0,95), «с дефектами» не участвует,
    // поправки baseInput: АКБ 91% +1,5% и полный комплект +1,5%.
    const olxAverage = ((180000 + 175000 + 190000 + 200000 / 0.95) / 4) * 1.03;
    expect(v.marketEstimate).toBe(Math.round((olxAverage * 0.8) / 1000) * 1000);
    expect(v.rangeLow).toBe(Math.round((olxAverage * 0.6) / 1000) * 1000);
    expect(v.rangeHigh).toBe(Math.round(olxAverage / 1000) * 1000);
    expect(v.reasons.some((r) => r.label.includes("Средняя OLX"))).toBe(true);
    expect(v.reasons.some((r) => r.label.includes("80%"))).toBe(true);
  });

  it("даже один OLX-компар заменяет приор и задаёт диапазон 60–100% средней OLX", () => {
    const v = buildValuation(baseInput, [
      { price: 200000, city: "Алматы", condition: "good", storageGb: 128 }
    ]);
    expect(v.method).toBe("comparables");
    expect(v.comps).toBe(1);
    expect(v.confidence).toBe("low");
    const olxAverage = 200000 * 1.03;
    expect(v.marketEstimate).toBe(Math.round((olxAverage * 0.8) / 1000) * 1000);
    expect(v.rangeLow).toBe(Math.round((olxAverage * 0.6) / 1000) * 1000);
    expect(v.rangeHigh).toBe(Math.round(olxAverage / 1000) * 1000);
  });

  it("слишком большая скидка от новичка — suspicious, а не deal", () => {
    const v = buildValuation(
      {
        ...baseInput,
        price: 95000,
        description: "Срочно, только предоплата на карту, отправлю доставкой.",
        hasPhoto: false,
        sellerNew: true,
        sellerRating: null,
        sellerListings: 0
      },
      []
    );
    expect(v.verdict).toBe("suspicious");
    expect(v.risk.map((r) => r.code)).toEqual(expect.arrayContaining(["too_cheap", "prepay", "no_photo", "new_seller"]));
    expect(v.score).toBeLessThanOrEqual(32);
  });

  it("низкий заряд АКБ снижает оценку, дорогая цена — overpriced", () => {
    const healthy = buildValuation(baseInput, []);
    const worn = buildValuation(
      { ...baseInput, description: "Б/у, аккумулятор 77%, есть потёртости.", price: 150000 },
      []
    );
    expect((worn.marketEstimate ?? 0)).toBeLessThan(healthy.marketEstimate ?? 0);

    const over = buildValuation({ ...baseInput, price: 265000 }, []);
    expect(over.verdict).toBe("overpriced");
    expect(over.discountPct).toBeLessThan(-8);
  });

  it("неизвестная модель — unknown без ложной оценки", () => {
    const v = buildValuation({ ...baseInput, modelKey: null, title: "Телефон", description: "Рабочий" }, []);
    expect(v.verdict).toBe("unknown");
    expect(v.method).toBe("none");
    expect(v.marketEstimate).toBeNull();
    expect(v.rangeLow).toBeNull();
    expect(v.rangeHigh).toBeNull();
    expect(v.discountPct).toBeNull();
    expect(v.discountAbs).toBeNull();
    expect(v.risk.map((r) => r.code)).toContain("no_model");
    expect(Number.isFinite(v.score)).toBe(true);
  });

  it("распознаёт предоплату и не срабатывает на отрицание", () => {
    const noPrepay = buildValuation(
      { ...baseInput, description: "Состояние хорошее. Без предоплаты, оплата при встрече." },
      []
    );
    expect(noPrepay.risk.map((r) => r.code)).not.toContain("prepay");

    const notRequired = buildValuation(
      { ...baseInput, description: "Состояние хорошее. Предоплата не требуется, залог не нужен." },
      []
    );
    expect(notRequired.risk.map((r) => r.code)).not.toContain("prepay");

    for (const text of ["Переведите на карту и ждите отправку", "Только предоплата 5000 тг", "Нужна оплата на карту, залог обязателен"]) {
      const v = buildValuation({ ...baseInput, description: text }, []);
      expect(v.risk.map((r) => r.code), text).toContain("prepay");
      expect(v.risk.find((r) => r.code === "prepay")?.severity, text).toBe("high");
    }
  });

  it("«коробки нет» не считается полным комплектом, а «коробка есть» — считается", () => {
    const missing = buildValuation(
      { ...baseInput, description: "Состояние хорошее, всё работает. Коробки нет, чека нет." },
      []
    );
    expect(missing.signals.completeSet).toBe(false);

    const present = buildValuation(
      { ...baseInput, description: "Состояние хорошее, всё работает. Полный комплект: коробка, чек." },
      []
    );
    expect(present.signals.completeSet).toBe(true);
  });

  it("компары с другой памятью нормализуются по приорам и не завышают оценку 128 ГБ", () => {
    const same = [
      { price: 190000, city: "Алматы", condition: "good", storageGb: 128 },
      { price: 188000, city: "Алматы", condition: "good", storageGb: 128 },
      { price: 192000, city: "Алматы", condition: "good", storageGb: 128 }
    ];
    const sameOnly = buildValuation(baseInput, same);
    const mixed = buildValuation(baseInput, [
      ...same,
      { price: 360000, city: "Алматы", condition: "good", storageGb: 512 },
      { price: 370000, city: "Алматы", condition: "good", storageGb: 512 },
      { price: 350000, city: "Алматы", condition: "good", storageGb: 512 }
    ]);
    // При наличии трёх компаров с той же памятью дорогие 512 ГБ не влияют на оценку
    expect(mixed.comps).toBe(3);
    expect(mixed.marketEstimate).toBe(sameOnly.marketEstimate);
    expect(mixed.marketEstimate).toBeLessThan(200000);

    // Если компаров с той же памятью мало, 512 ГБ приводятся к 128 ГБ через отношение приоров
    const fallback = buildValuation(baseInput, [
      { price: 360000, city: "Алматы", condition: "good", storageGb: 512 },
      { price: 360000, city: "Алматы", condition: "good", storageGb: 512 },
      { price: 360000, city: "Алматы", condition: "good", storageGb: 512 }
    ]);
    const prior128 = priorPrice("iphone-13", 128, "Алматы", "good").price;
    expect(fallback.method).toBe("comparables");
    // 360 000 × (185 000 / 250 000) = 266 400, а не 360 000
    expect(fallback.marketEstimate).toBeLessThan(240000);
    expect(fallback.marketEstimate).toBeGreaterThan(prior128);
  });

  it("компары без указанной памяти не размывают оценку при наличии трёх точных по памяти", () => {
    const input: ValuationInput = {
      ...baseInput,
      modelKey: "iphone-13-pro",
      storageGb: 128,
      price: 205000,
      title: "iPhone 13 Pro 128GB",
      description: "Состояние хорошее, всё работает, без дефектов."
    };
    const exact: Comp[] = [
      { price: 250000, city: "Алматы", condition: "good", storageGb: 128 },
      { price: 250000, city: "Алматы", condition: "good", storageGb: 128 },
      { price: 250000, city: "Алматы", condition: "good", storageGb: 128 }
    ];
    const unknown: Comp[] = Array.from({ length: 6 }, () => ({
      price: 170000,
      city: "Алматы",
      condition: "good",
      storageGb: null
    }));
    const onlyExact = buildValuation(input, exact);
    const mixed = buildValuation(input, [...exact, ...unknown]);
    expect(onlyExact.comps).toBe(3);
    expect(mixed.comps).toBe(3);
    expect(mixed.marketEstimate).toBe(onlyExact.marketEstimate);
    expect(mixed.dispersion).toBe(onlyExact.dispersion);
    expect(mixed.confidence).toBe(onlyExact.confidence);
    expect(mixed.verdict).toBe(onlyExact.verdict);

    // Если точных компаров меньше трёх, запасной пул учитывает и объявления без памяти
    const fallback = buildValuation(input, [...exact.slice(0, 2), ...unknown]);
    expect(fallback.comps).toBe(8);
    expect(fallback.marketEstimate!).toBeLessThan(onlyExact.marketEstimate!);
  });

  it("распознаёт отрицание предоплаты в сложных формулировках и сохраняет положительные случаи", () => {
    const negative = [
      "Без залога и предоплаты, оплата при встрече.",
      "Предоплату не беру, всё при встрече.",
      "Телефон не в залоге, показываю при встрече.",
      "Предоплату не прошу, оплата при получении.",
      "Залог не беру и предоплата не нужна.",
      "Не требуется предоплата, оплата при встрече.",
      "Не требую предоплату, оплата при встрече.",
      "Предоплату не требую, оплата при встрече.",
      "Предоплата мне не нужна, оплата при встрече.",
      "Без залога, предоплаты и перевода.",
      "Телефон не в залоге и не под залог."
    ];
    for (const text of negative) {
      const v = buildValuation({ ...baseInput, description: text }, []);
      expect(v.risk.map((r) => r.code), text).not.toContain("prepay");
      expect(v.verdict, text).not.toBe("suspicious");
    }

    const positive = [
      "Без залога и предоплаты не отправляю, нужна предоплата 5000 тг.",
      "Предоплату не беру, но залог обязателен.",
      "Телефон не в залоге, но нужна оплата на карту.",
      "Предоплату не прошу, однако переведите на карту.",
      "Мне нужна предоплата.",
      "Мне нужен залог.",
      "Без залога, предоплата обязательна.",
      "Без предоплаты не отправляю."
    ];
    for (const text of positive) {
      const v = buildValuation({ ...baseInput, description: text }, []);
      expect(v.risk.map((r) => r.code), text).toContain("prepay");
      expect(v.risk.find((r) => r.code === "prepay")?.severity, text).toBe("high");
      expect(v.verdict, text).toBe("suspicious");
    }
  });

  it("rangeGatedDiscount обнуляет скидку внутри полосы включительно и считает её только за границами", () => {
    expect(rangeGatedDiscount(160000, 160000, 120000, 200000)).toEqual({ discountAbs: 0, discountPct: 0 });
    expect(rangeGatedDiscount(120000, 160000, 120000, 200000)).toEqual({ discountAbs: 0, discountPct: 0 });
    expect(rangeGatedDiscount(200000, 160000, 120000, 200000)).toEqual({ discountAbs: 0, discountPct: 0 });
    expect(rangeGatedDiscount(100000, 160000, 120000, 200000)).toEqual({ discountAbs: 60000, discountPct: 37.5 });
    expect(rangeGatedDiscount(220000, 160000, 120000, 200000)).toEqual({ discountAbs: -60000, discountPct: -37.5 });
    // Без диапазона поведение прежнее: скидка считается от рынка.
    expect(rangeGatedDiscount(160000, 160000, null, null)).toEqual({ discountAbs: 0, discountPct: 0 });
    expect(rangeGatedDiscount(100000, 160000, null, null)).toEqual({ discountAbs: 60000, discountPct: 37.5 });
    expect(rangeGatedDiscount(100000, 0, 120000, 200000)).toBeNull();
    expect(rangeGatedDiscount(Number.NaN, 160000, 120000, 200000)).toBeNull();
    // Перевёрнутый диапазон не гейтит скидку.
    expect(rangeGatedDiscount(100000, 160000, 200000, 120000)).toEqual({ discountAbs: 60000, discountPct: 37.5 });
  });

  it("по кампарам: внутри полосы 0% и fair, ниже rangeLow — скидка, выше rangeHigh — наценка", () => {
    const comps: Comp[] = [
      { price: 180000, city: "Алматы", condition: "good" },
      { price: 175000, city: "Алматы", condition: "good" },
      { price: 190000, city: "Алматы", condition: "good" },
      { price: 200000, city: "Шымкент", condition: "good" }
    ];
    const ref = buildValuation({ ...baseInput, price: 150000 }, comps);
    const estimate = ref.marketEstimate!;
    const low = ref.rangeLow!;
    const high = ref.rangeHigh!;
    expect(low).toBeLessThan(estimate);
    expect(estimate).toBeLessThan(high);

    for (const price of [low, estimate, high]) {
      const v = buildValuation({ ...baseInput, price }, comps);
      expect(v.discountPct, `цена ${price}`).toBe(0);
      expect(v.discountAbs, `цена ${price}`).toBe(0);
      expect(v.verdict, `цена ${price}`).toBe("fair");
      expect(v.risk.map((r) => r.code), `цена ${price}`).not.toContain("too_cheap");
      const reason = v.reasons.find((r) => r.label === "Цена в пределах рыночного диапазона");
      expect(reason?.value, `цена ${price}`).toBe("0.0% · 0 ₸");
      expect(reason?.tone, `цена ${price}`).toBe("neutral");
    }

    const below = buildValuation({ ...baseInput, price: low - 1000 }, comps);
    expect(below.discountAbs).toBe(estimate - (low - 1000));
    expect(below.discountPct).toBeGreaterThan(0);
    expect(below.verdict).toBe("deal");

    const above = buildValuation({ ...baseInput, price: high + 1000 }, comps);
    expect(above.discountAbs).toBe(estimate - (high + 1000));
    expect(above.discountPct).toBeLessThan(0);
    expect(above.verdict).toBe("overpriced");
  });

  it("по приору: внутри полосы скидки нет, за границами — скидка и наценка", () => {
    const ref = buildValuation({ ...baseInput, price: 150000 }, []);
    expect(ref.method).toBe("prior");
    const estimate = ref.marketEstimate!;
    const low = ref.rangeLow!;
    const high = ref.rangeHigh!;

    for (const price of [low, estimate, high]) {
      const v = buildValuation({ ...baseInput, price }, []);
      expect(v.discountPct, `цена ${price}`).toBe(0);
      expect(v.discountAbs, `цена ${price}`).toBe(0);
      expect(v.verdict, `цена ${price}`).toBe("fair");
      expect(v.reasons.find((r) => r.label === "Цена в пределах рыночного диапазона")?.value).toBe("0.0% · 0 ₸");
    }

    const below = buildValuation({ ...baseInput, price: low - 10000 }, []);
    expect(below.discountPct).toBeGreaterThan(0);
    expect(below.discountAbs).toBe(estimate - (low - 10000));
    expect(below.verdict).toBe("deal");

    const above = buildValuation({ ...baseInput, price: high + 10000 }, []);
    expect(above.discountPct).toBeLessThan(0);
    expect(above.verdict).toBe("overpriced");
  });

  it("normalizeValuationInBand приводит старую оценку внутри полосы к свежей без скидки", () => {
    const comps: Comp[] = [
      { price: 180000, city: "Алматы", condition: "good" },
      { price: 175000, city: "Алматы", condition: "good" },
      { price: 190000, city: "Алматы", condition: "good" },
      { price: 200000, city: "Шымкент", condition: "good" }
    ];
    const input: ValuationInput = {
      ...baseInput,
      price: 150000,
      sellerNew: true,
      sellerRating: null,
      sellerListings: 0
    };
    const ref = buildValuation(input, comps);
    const low = ref.rangeLow!;
    const high = ref.rangeHigh!;
    const price = low + 1000;
    const fresh = buildValuation({ ...input, price }, comps);
    expect(fresh.discountPct).toBe(0);
    expect(fresh.verdict).toBe("fair");

    const legacy: Valuation = {
      ...fresh,
      discountPct: 24.1,
      discountAbs: fresh.marketEstimate! - price,
      verdict: "deal",
      score: 88,
      risk: [
        { code: "too_cheap", label: "Скидка 24% — проверь историю продавца", severity: "low" },
        { code: "new_seller", label: "Новый продавец без истории", severity: "medium" }
      ],
      reasons: fresh.reasons.map((r) =>
        r.label === "Цена в пределах рыночного диапазона"
          ? { label: "Цена ниже рынка", value: "+20.0% · 40 000 ₸", tone: "good" }
          : r
      )
    };

    const normalized = normalizeValuationInBand(legacy, {
      price,
      latencyMs: input.latencyMs,
      condition: input.condition
    });
    expect(normalized).toEqual(fresh);

    expect(normalizeValuationInBand(legacy, { price: low - 1, latencyMs: input.latencyMs, condition: input.condition })).toBeNull();
    expect(normalizeValuationInBand(legacy, { price: high + 1, latencyMs: input.latencyMs, condition: input.condition })).toBeNull();
  });
});
