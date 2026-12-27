import { cityFactor, conditionFactor, priorPrice, CONDITIONS } from "./ontology";
import { hasDamageText } from "./normalize";
import { norm } from "./text";

export type Verdict = "deal" | "fair" | "overpriced" | "suspicious" | "unknown";
export type Confidence = "high" | "medium" | "low";

export interface RiskFlag {
  code: "too_cheap" | "prepay" | "no_photo" | "new_seller" | "damage_text" | "no_model" | "no_comps";
  label: string;
  severity: "low" | "medium" | "high";
}

export interface ValuationReason {
  label: string;
  value: string;
  tone: "neutral" | "good" | "warn";
}

/** Символический ноль для нераспознанной модели: поля оценки равны null, а не 0. */
export interface Valuation {
  marketEstimate: number | null;
  rangeLow: number | null;
  rangeHigh: number | null;
  discountPct: number | null;
  discountAbs: number | null;
  score: number;
  verdict: Verdict;
  confidence: Confidence;
  comps: number;
  dispersion: number;
  method: "comparables" | "prior" | "none";
  priorGoodRaw: number;
  priorTarget: number;
  reasons: ValuationReason[];
  risk: RiskFlag[];
  signals: {
    batteryPct: number | null;
    completeSet: boolean;
    urgent: boolean;
    sellerRating: number | null;
  };
}

export interface ValuationInput {
  modelKey: string | null;
  /** Модель вне телефонного каталога (консоли, ноутбуки и т. п.): оценка только по OLX-компарам. */
  generic?: boolean;
  storageGb: number | null;
  price: number;
  city: string;
  condition: string;
  title: string;
  description: string;
  hasPhoto: boolean;
  sellerNew: boolean;
  sellerRating: number | null;
  sellerListings: number;
  latencyMs: number;
}

export interface Comp {
  price: number;
  city: string;
  condition: string;
  storageGb?: number | null;
}

const round1000 = (n: number) => Math.round(n / 1000) * 1000;
const clamp = (n: number, a: number, b: number) => Math.min(b, Math.max(a, n));
const round1 = (n: number) => Math.round(n * 10) / 10;

/**
 * Скидка/наценка к рынку учитывается только за пределами рыночного диапазона.
 * Внутри полосы [rangeLow, rangeHigh] скидки нет: discountPct = 0, discountAbs = 0.
 * Ниже rangeLow цена дешевле рынка (положительная скидка), выше rangeHigh — дороже (отрицательная).
 */
export function rangeGatedDiscount(
  price: number,
  marketEstimate: number | null,
  rangeLow: number | null,
  rangeHigh: number | null
): { discountAbs: number; discountPct: number } | null {
  if (!Number.isFinite(price) || marketEstimate == null || !Number.isFinite(marketEstimate) || marketEstimate <= 0) {
    return null;
  }
  if (
    rangeLow != null &&
    rangeHigh != null &&
    Number.isFinite(rangeLow) &&
    Number.isFinite(rangeHigh) &&
    rangeLow <= rangeHigh &&
    price >= rangeLow &&
    price <= rangeHigh
  ) {
    return { discountAbs: 0, discountPct: 0 };
  }
  const discountAbs = marketEstimate - price;
  const pct = round1((discountAbs / marketEstimate) * 100);
  return { discountAbs, discountPct: pct === 0 ? 0 : pct };
}

/**
 * Пересчёт старой оценки лота, оказавшегося внутри рыночного диапазона:
 * по новому правилу скидка там не начисляется (0% / 0 ₸, вердикт «по рынку»),
 * а скор и риск-флаги приводятся к тем же формулам, что и в buildValuation.
 * Возвращает null, если у лота нет рыночной оценки или диапазона либо цена вне полосы.
 */
export function normalizeValuationInBand(
  v: Valuation,
  input: { price: number; latencyMs: number; condition: string }
): Valuation | null {
  if (
    v.marketEstimate == null ||
    !Number.isFinite(v.marketEstimate) ||
    v.marketEstimate <= 0 ||
    v.rangeLow == null ||
    v.rangeHigh == null ||
    v.rangeLow > v.rangeHigh ||
    !Number.isFinite(input.price) ||
    input.price < v.rangeLow ||
    input.price > v.rangeHigh
  ) {
    return null;
  }
  const risk: RiskFlag[] = v.risk
    .filter((r) => r.code !== "too_cheap")
    .map((r) => (r.code === "new_seller" && r.severity !== "low" ? { ...r, severity: "low" } : r));
  const suspicious = risk.some(
    (r) => r.severity === "high" || (r.code === "too_cheap" && r.severity === "medium") || r.code === "prepay"
  );
  const verdict: Verdict = suspicious ? "suspicious" : "fair";
  let score = 0;
  const lat = input.latencyMs;
  score += lat <= 25000 ? 12 : lat <= 60000 ? 9 : lat <= 300000 ? 6 : 3;
  score += v.confidence === "high" ? 6 : v.confidence === "medium" ? 4 : 1;
  score +=
    input.condition === "like_new"
      ? 6
      : input.condition === "good"
        ? 5
        : input.condition === "used"
          ? 3
          : 0;
  if (v.signals.urgent) score += 2;
  for (const r of risk) score -= r.severity === "high" ? 40 : r.severity === "medium" ? 12 : 4;
  score = Math.round(clamp(score, 0, 100));
  if (verdict === "suspicious") score = Math.min(score, 32);
  const reasons = v.reasons.map((r) =>
    r.label === "Цена ниже рынка" ||
    r.label === "Цена выше рынка" ||
    r.label === "Цена на уровне рынка" ||
    r.label === "Цена в пределах рыночного диапазона"
      ? { label: "Цена в пределах рыночного диапазона", value: "0.0% · 0 ₸", tone: "neutral" as const }
      : r
  );
  return {
    ...v,
    discountPct: 0,
    discountAbs: 0,
    score,
    verdict,
    risk,
    reasons
  };
}

function formatTenge(n: number): string {
  return `${Math.round(n).toLocaleString("ru-RU").replace(/\u00a0/g, " ")} ₸`;
}

function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  if (sorted[base + 1] !== undefined) return sorted[base] + rest * (sorted[base + 1] - sorted[base]);
  return sorted[base];
}

function detectBattery(text: string): number | null {
  const patterns = [
    /(?:акб|акум\w*|аккумулятор\w*|battery|батаре\w*)[^\d%]{0,14}(\d{2,3})\s*%/,
    /(\d{2,3})\s*%[^\d]{0,10}(?:акб|акум\w*|аккумулятор\w*|battery)/
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (m) {
      const v = Number(m[1]);
      if (v >= 50 && v <= 100) return v;
    }
  }
  return null;
}

/** Предоплата/перевод: \w в JS не покрывает кириллицу, поэтому используем [а-я]. */
const PREPAY_RE = new RegExp(
  [
    "предоплат[а-я]*",
    "залог[а-я]*",
    "(?:перевед[а-я]*|переведи(?:те)?|перевести|перевод[а-я]*)\\s+(?:на|деньги|оплату|карту|счет)",
    "только\\s+перевод[а-я]*",
    "оплат[а-я]*\\s+на\\s+карт[а-я]*",
    "100\\s*%\\s*предоплат[а-я]*",
    "брон[ьи]\\s+по\\s+предоплате"
  ].join("|")
);

const PREPAY_NOUN = "(?:предоплат[а-я]*|залог[а-я]*|перевод[а-я]*)";

/** Глаголы отрицания требования: «не нужна», «не требуется», «не беру», «не прошу», «не требую». */
const PREPAY_REFUSAL_VERB =
  "(?:нужн[а-я]*|нужен|надо|требу[а-я]*|бер[а-я]*|возьм[а-я]*|прош[у]|прос[а-я]*|взима[а-я]*)";

/** Глаголы отправки/передачи/брони: «без предоплаты не отправляю» — это требование оплаты. */
const PREPAY_CONDITION_VERB =
  "(?:отправ[а-я]*|отда[а-я]*|высыла[а-я]*|вышл[а-я]*|пересыла[а-я]*|перешл[а-я]*|переда[а-я]*|прода[а-я]*|привез[а-я]*|привоз[а-я]*|повез[а-я]*|поед[а-я]*|поеду|встреч[а-я]*|брон[а-я]*|резерв[а-я]*|кладу|положу|ложу)";

/**
 * Условное требование оплаты: «без предоплаты не отправляю», «не отправлю без залога».
 * Проверяется до снятия отрицаний, иначе «без предоплаты» было бы просто вычеркнуто.
 */
const CONDITIONAL_PREPAY_RE = new RegExp(
  [
    `(?:^|[^а-яёa-z0-9])без\\s+(?:полной\\s+)?${PREPAY_NOUN}` +
      `(?:\\s*(?:,|и|или)\\s*${PREPAY_NOUN})*\\s*,?\\s+не\\s+${PREPAY_CONDITION_VERB}`,
    `(?:^|[^а-яёa-z0-9])не\\s+${PREPAY_CONDITION_VERB}\\s+(?:[а-яё]+\\s+){0,3}без\\s+${PREPAY_NOUN}`
  ].join("|"),
  "i"
);

/**
 * Убирает отрицаемые упоминания предоплаты: «без предоплаты», «без залога и предоплаты»,
 * «предоплата не требуется», «предоплату не беру», «не требую предоплату», «телефон не в залоге» и т.п.
 */
function stripNegatedPrepay(text: string): string {
  const noun = PREPAY_NOUN;
  const verb = PREPAY_REFUSAL_VERB;
  // Перечисление после «без» продолжаем, только если следующее существительное само
  // завершает перечисление (за ним союз/запятая/конец фразы): иначе «без залога, предоплата
  // обязательна» потеряло бы самостоятельное утверждение о предоплате.
  const listContinuation = `(?:\\s*(?:,|и|или)\\s*${noun}(?=\\s*(?:,|(?:и|или)(?![а-яёa-z])|[.!?;]|$)))*`;
  const boundaryBefore = "(?<![а-яёa-z0-9])";
  return text
    .replace(new RegExp(`(?:^|\\s)без\\s+${noun}${listContinuation}`, "g"), " ")
    .replace(new RegExp(`${noun}(?:\\s+(?:мне|нам))?\\s+не\\s+${verb}`, "g"), " ")
    .replace(new RegExp(`${boundaryBefore}не\\s+${verb}\\s+${noun}`, "g"), " ")
    .replace(/(?:^|\s)не\s+в\s+залог[а-я]*/g, " ")
    .replace(/(?:^|\s)не\s+под\s+залог[а-я]*/g, " ");
}

export function detectPrepay(text: string): boolean {
  const t = norm(text);
  if (CONDITIONAL_PREPAY_RE.test(t)) return true;
  return PREPAY_RE.test(stripNegatedPrepay(t));
}

export function buildValuation(input: ValuationInput, comps: Comp[]): Valuation {
  const text = norm(`${input.title} ${input.description}`);
  const priorTarget = priorPrice(input.modelKey, input.storageGb, input.city, input.condition).price;
  const priorGoodRaw = priorPrice(input.modelKey, input.storageGb, "Алматы", "good").price;
  const hasPrior = priorGoodRaw > 0 && priorTarget > 0;
  const generic = input.generic === true;

  const batteryPct = detectBattery(text);
  const negSet =
    /(?:без\s+коробк|коробк[а-я]*\s+нет|нет\s+коробк|без\s+чек|чек[а-я]*\s+нет|нет\s+чек|нет\s+документ|без\s+документ|документ[а-я]*\s+нет|комплект[а-я]*\s+нет|нет\s+комплект)/.test(
      text
    );
  const posSet = /(полный комплект|полн[а-я]* компл|коробк|чек|документ|оригинальная упаковка|не вскрыт)/.test(text);
  const completeSet = posSet && !negSet;
  const urgent = /(срочно|быстро|торг|уступлю|переезд|до конца дня|сегодня)/.test(text);
  const prepay = detectPrepay(text);
  const damageText = hasDamageText(text);

  // Композитные поправки на состояние
  let adjustment = 1;
  const adjustReasons: ValuationReason[] = [];
  if (batteryPct != null) {
    if (batteryPct >= 90) {
      adjustment += 0.015;
      adjustReasons.push({ label: `АКБ ${batteryPct}%`, value: "поправка +1,5%", tone: "good" });
    } else if (batteryPct < 80) {
      adjustment -= 0.04;
      adjustReasons.push({ label: `АКБ ${batteryPct}%`, value: "поправка −4%", tone: "warn" });
    } else {
      adjustReasons.push({ label: `АКБ ${batteryPct}%`, value: "в пределах нормы", tone: "neutral" });
    }
  }
  if (completeSet) {
    adjustment += 0.015;
    adjustReasons.push({ label: "Полный комплект", value: "поправка +1,5%", tone: "good" });
  }

  // Компары: нормализуем каждый к «хорошее состояние, Алматы», отбрасываем выбросы.
  // Цена компа с другой памятью приводится к целевой через отношение приоров модели;
  // если компаров с той же памятью достаточно (≥3), используем только их.
  const tf = conditionFactor(input.condition) * cityFactor(input.city);
  const adjustedAll: { value: number; sameStorage: boolean }[] = [];
  if (hasPrior) {
    for (const c of comps) {
      if (c.condition === "damaged") continue;
      const compStorage = c.storageGb ?? null;
      const compPriorGood = priorPrice(input.modelKey, compStorage ?? input.storageGb, "Алматы", "good").price;
      const storageNorm = compPriorGood > 0 && priorGoodRaw > 0 ? priorGoodRaw / compPriorGood : 1;
      const goodAlmaty = (c.price * storageNorm) / (conditionFactor(c.condition) * cityFactor(c.city));
      if (goodAlmaty < priorGoodRaw * 0.55 || goodAlmaty > priorGoodRaw * 1.5) continue;
      // Точное совпадение памяти: при известной целевой памяти объявления без памяти
      // не считаются «той же памятью» и попадают только в запасной пул (когда точных < 3).
      const sameStorage = input.storageGb == null || compStorage === input.storageGb;
      adjustedAll.push({ value: goodAlmaty * tf, sameStorage });
    }
  } else if (generic) {
    for (const c of comps) {
      if (c.condition === "damaged" || !(c.price > 0)) continue;
      const goodAlmaty = c.price / (conditionFactor(c.condition) * cityFactor(c.city));
      if (!Number.isFinite(goodAlmaty) || goodAlmaty <= 0) continue;
      adjustedAll.push({ value: goodAlmaty * tf, sameStorage: true });
    }
    // У моделей вне каталога нет приора, поэтому выбросы (например, 220 ₸ вместо 220 000)
    // отсекаем робастно — относительно медианы выборки.
    if (adjustedAll.length >= 3) {
      const medianValue = quantile([...adjustedAll].map((c) => c.value).sort((a, b) => a - b), 0.5);
      const kept = adjustedAll.filter((c) => c.value >= medianValue * 0.5 && c.value <= medianValue * 1.8);
      if (kept.length > 0) adjustedAll.splice(0, adjustedAll.length, ...kept);
    }
  }
  const sameStorageValues = adjustedAll.filter((c) => c.sameStorage).map((c) => c.value);
  const adjusted = (sameStorageValues.length >= 3 ? sameStorageValues : adjustedAll.map((c) => c.value)).sort(
    (a, b) => a - b
  );
  const n = adjusted.length;
  let method: Valuation["method"] = hasPrior ? "prior" : "none";
  let compAverage = 0;
  let dispersion = 0;

  if (n >= 1 && (hasPrior || generic)) {
    compAverage = adjusted.reduce((sum, value) => sum + value, 0) / n;
    if (n >= 3) {
      const q1 = quantile(adjusted, 0.25);
      const q3 = quantile(adjusted, 0.75);
      dispersion = compAverage > 0 ? (q3 - q1) / compAverage : 0;
    }
    // При наличии хотя бы одного OLX-компара оценка строится только по OLX, без приора.
    method = "comparables";
  }

  const priced = hasPrior || (generic && method === "comparables");
  let marketEstimate: number | null = null;
  let rangeLow: number | null = null;
  let rangeHigh: number | null = null;
  if (priced) {
    if (method === "comparables") {
      // Средняя OLX (после нормализации к лоту и поправок на АКБ/комплект) = 100%.
      // Рыночный диапазон — от 60% до 100% средней OLX, «рынок» — её середина, 80%.
      const olxAverage = compAverage * adjustment;
      marketEstimate = round1000(olxAverage * 0.8);
      rangeLow = round1000(olxAverage * 0.6);
      rangeHigh = round1000(olxAverage * 1.0);
    } else {
      marketEstimate = round1000(priorTarget * adjustment);
    }
  }

  let confidence: Confidence = "low";
  if (priced) {
    if (method === "comparables" && n >= 8 && dispersion <= 0.12) confidence = "high";
    else if (method === "comparables" && n >= 4) confidence = "medium";
  }

  // Без OLX-компаров у телефонного каталога остаётся запасной приор
  // с прежним симметричным диапазоном.
  if (priced && method === "prior" && marketEstimate != null) {
    const spread = 0.09 + (confidence === "low" ? 0.03 : 0);
    rangeLow = round1000(marketEstimate * (1 - spread));
    rangeHigh = round1000(marketEstimate * (1 + spread));
  }

  const discount = priced ? rangeGatedDiscount(input.price, marketEstimate, rangeLow, rangeHigh) : null;
  const discountAbs = discount?.discountAbs ?? null;
  const discountPct = discount?.discountPct ?? null;

  // Риск-флаги
  const risk: RiskFlag[] = [];
  if (!priced) {
    if (generic) {
      risk.push({
        code: "no_comps",
        label: "Пока нет похожих OLX-объявлений этой модели — оценка появится позже",
        severity: "low"
      });
    } else {
      risk.push({ code: "no_model", label: "Модель не распознана — рыночная оценка недоступна", severity: "low" });
    }
  }
  const trustedSeller = !input.sellerNew && input.sellerRating != null && input.sellerRating >= 4.3 && input.sellerListings >= 3;
  if (priced && discountPct != null) {
    if (discountPct >= 46 || (discountPct >= 38 && !trustedSeller)) {
      risk.push({
        code: "too_cheap",
        label: `Цена на ${Math.round(discountPct)}% ниже рынка — похоже на приманку`,
        severity: discountPct >= 46 ? "high" : "medium"
      });
    } else if (discountPct >= 36) {
      risk.push({ code: "too_cheap", label: `Скидка ${Math.round(discountPct)}% — проверь историю продавца`, severity: "low" });
    }
  }
  if (prepay) {
    risk.push({ code: "prepay", label: "В описании просят предоплату или перевод", severity: "high" });
  }
  if (!input.hasPhoto) {
    risk.push({ code: "no_photo", label: "Нет фото объявления", severity: "medium" });
  }
  if (input.sellerNew) {
    risk.push({
      code: "new_seller",
      label: "Новый продавец без истории",
      severity: discountPct != null && discountPct >= 30 ? "medium" : "low"
    });
  }
  if (damageText && input.condition !== "damaged") {
    risk.push({ code: "damage_text", label: "В описании упоминаются дефекты", severity: "medium" });
  }

  let verdict: Verdict;
  if (!priced || discountPct == null) verdict = "unknown";
  else if (risk.some((r) => r.severity === "high" || (r.code === "too_cheap" && r.severity === "medium") || r.code === "prepay")) {
    verdict = "suspicious";
  } else if (discountPct >= 14) verdict = "deal";
  else if (discountPct >= -8) verdict = "fair";
  else verdict = "overpriced";

  // Скор 0–100
  let score = 0;
  if (priced && discountPct != null) {
    score += clamp((discountPct - 4) / 28, 0, 1) * 66;
    const lat = input.latencyMs;
    score += lat <= 25000 ? 12 : lat <= 60000 ? 9 : lat <= 300000 ? 6 : 3;
    score += confidence === "high" ? 6 : confidence === "medium" ? 4 : 1;
    score += input.condition === "like_new" ? 6 : input.condition === "good" ? 5 : input.condition === "used" ? 3 : 0;
    if (urgent) score += 2;
  }
  for (const r of risk) score -= r.severity === "high" ? 40 : r.severity === "medium" ? 12 : 4;
  score = Math.round(clamp(score, 0, 100));
  if (verdict === "suspicious") score = Math.min(score, 32);

  // Объяснение оценки
  const reasons: ValuationReason[] = [];
  if (method === "comparables") {
    reasons.push({
      label: `Средняя OLX по ${n} похожим объявлениям`,
      value: formatTenge(compAverage),
      tone: "neutral"
    });
    if (marketEstimate != null) {
      reasons.push({
        label: "Рынок — 80% от средней OLX",
        value: formatTenge(marketEstimate),
        tone: "neutral"
      });
    }
  } else if (hasPrior) {
    reasons.push({
      label: "Приор по модели, памяти и состоянию",
      value: formatTenge(priorTarget),
      tone: "neutral"
    });
  } else if (generic) {
    reasons.push({
      label: "OLX-компаров по модели пока нет",
      value: "оценка появится позже",
      tone: "neutral"
    });
  }
  if (priced && discountPct != null && discountAbs != null) {
    reasons.push({
      label:
        discountPct > 0
          ? "Цена ниже рынка"
          : discountPct < 0
            ? "Цена выше рынка"
            : "Цена в пределах рыночного диапазона",
      value: `${discountPct > 0 ? "+" : ""}${discountPct.toFixed(1)}% · ${formatTenge(Math.abs(discountAbs))}`,
      tone: discountPct >= 14 ? "good" : discountPct < -8 ? "warn" : "neutral"
    });
  }
  reasons.push(...adjustReasons);
  if (urgent) reasons.push({ label: "Продавец торопится", value: "в тексте есть «срочно» или «торг»", tone: "good" });
  if (input.sellerRating != null && input.sellerRating > 0) {
    reasons.push({ label: "Продавец", value: `рейтинг ${input.sellerRating.toFixed(1)} · ${input.sellerListings} объявл.`, tone: "neutral" });
  } else {
    reasons.push({ label: "Продавец", value: "без рейтинга", tone: input.sellerNew ? "warn" : "neutral" });
  }
  reasons.push({
    label: "Возраст на момент обнаружения",
    value: `объявлению было ${(input.latencyMs / 1000).toFixed(input.latencyMs < 10000 ? 1 : 0)} с от публикации`,
    tone: "neutral"
  });

  return {
    marketEstimate,
    rangeLow,
    rangeHigh,
    discountPct,
    discountAbs,
    score,
    verdict,
    confidence,
    comps: n,
    dispersion: Math.round(dispersion * 1000) / 1000,
    method,
    priorGoodRaw,
    priorTarget,
    reasons,
    risk,
    signals: {
      batteryPct,
      completeSet,
      urgent,
      sellerRating: input.sellerRating
    }
  };
}

/** Человекочитаемая подпись вердикта */
export const VERDICT_LABELS: Record<Verdict, string> = {
  deal: "выгодный",
  fair: "по рынку",
  overpriced: "дорого",
  suspicious: "проверь",
  unknown: "без оценки"
};

export const CONFIDENCE_LABELS: Record<Confidence, string> = {
  high: "высокая",
  medium: "средняя",
  low: "низкая"
};

export { CONDITIONS };
