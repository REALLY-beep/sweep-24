import type { Db } from "../db";
import { getComps, insertListing, nextListingId, type NewListingInput } from "../db";
import {
  CITIES,
  CONDITIONS,
  MODELS,
  cityByName,
  modelByKey,
  pickWeighted,
  priorPrice,
  type City,
  type ConditionKey,
  type PhoneModel
} from "./ontology";
import { buildValuation } from "./valuation";

/** RNG, который можно зафиксировать в тестах */
export type Rnd = () => number;

function mulberry32(seed: number): Rnd {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const seededRnd = (seed = 20261218): Rnd => mulberry32(seed);

const pick = <T,>(arr: T[], rnd: Rnd): T => arr[Math.floor(rnd() * arr.length)];
const randInt = (min: number, max: number, rnd: Rnd) => Math.floor(rnd() * (max - min + 1)) + min;
const randFloat = (min: number, max: number, rnd: Rnd) => min + rnd() * (max - min);

export const MODEL_WEIGHTS: Record<string, number> = {
  "iphone-13-pro": 6, "iphone-13-pro-max": 5, "iphone-13": 5, "iphone-14-pro": 4, "iphone-14-pro-max": 4,
  "iphone-15": 4, "iphone-15-pro": 3, "iphone-15-pro-max": 3, "iphone-16": 2, "iphone-16-pro": 2,
  "iphone-16-pro-max": 2, "iphone-11": 4, "iphone-12": 4, "iphone-14": 4,
  "galaxy-s23-ultra": 4, "galaxy-s23": 2, "galaxy-s24-ultra": 3, "galaxy-s24": 2, "galaxy-a54": 3, "galaxy-a55": 3,
  "redmi-note-13-pro": 5, "redmi-note-12-pro": 3, "redmi-13c": 3, "poco-x6-pro": 3, "poco-f6": 2, "xiaomi-14t": 2,
  "pixel-7a": 2, "pixel-7-pro": 2, "pixel-8": 3, "pixel-8a": 3, "pixel-8-pro": 2, "pixel-9": 2,
  "oneplus-11": 1, "oneplus-12": 1, "realme-12-pro-plus": 2, "realme-11-pro": 1,
  "tecno-camon-30": 2, "infinix-note-40-pro": 2, "honor-x9b": 1, "nothing-phone-2a": 1
};

const DISTRICTS: Record<string, string[]> = {
  "Алматы": ["Бостандыкский", "Алмалинский", "Ауэзовский", "Медеуский", "Наурызбайский", "Жетысуский"],
  "Астана": ["Есиль", "Алматы", "Сарыарка", "Байконыр"],
  "Шымкент": ["Аль-Фарабийский", "Абайский", "Енбекшинский", "Каратауский"],
  "Караганда": ["Казыбекбийский", "Октябрьский"],
  "Актобе": ["Алматы", "Астана", "Центр"],
  "Тараз": ["Центр", "Самал"],
  "Павлодар": ["Центр", "Усолка"]
};

export const PRIVATE_SELLERS = [
  "Азамат", "Ержан", "Данияр", "Нурлан", "Алия", "Динара", "Тимур", "Руслан", "Санжар", "Айгерим",
  "Бекзат", "Мадияр", "Асхат", "Жанат", "Кайрат", "Дамир", "Ислам", "Алишер", "Аружан", "Ерасыл",
  "Мирас", "Тамерлан", "Арман", "Самат", "Олжас", "Айбек", "Жандос", "Диас", "Рамазан", "Адиль",
  "Асель", "Мадина", "Жулдыз", "Нурсултан", "Бакыт", "Ерлан", "Серик", "Марат", "Ануар", "Даулет"
];

export const SHOP_SELLERS = [
  "TechnoPlus", "Mobile Hub", "iStore KZ", "Телефоны Опт", "Barakholka Store", "GSM Hub",
  "Smart Shop", "MegaPhone", "AppleShop Almaty", "Цифровой мир", "ТехноДом", "Phone Lab"
];

export interface DemoDraft {
  model: PhoneModel;
  storageGb: number;
  ramGb: number | null;
  color: string;
  city: City;
  district: string | null;
  condition: ConditionKey;
  price: number;
  title: string;
  description: string;
  sellerName: string;
  sellerRating: number | null;
  sellerListings: number;
  sellerNew: boolean;
  hasPhoto: boolean;
  isRepost: boolean;
  externalId: string;
}

function titleFor(model: PhoneModel, storageGb: number, color: string, rnd: Rnd): string {
  const isIphone = model.key.startsWith("iphone");
  const short = model.name.replace(/^iPhone\s+/i, "");
  const ram = model.ram?.[String(storageGb)];
  if (isIphone) {
    const variants = [
      `${model.name} ${storageGb}GB ${color}`,
      `Айфон ${short} ${storageGb} ГБ${rnd() < 0.4 ? " " + color : ""}`,
      `${model.name} ${storageGb} ${color}`,
      `${short} ${storageGb}gb ${color.toLowerCase()}`,
      `Apple ${model.name} ${storageGb}GB`
    ];
    let t = pick(variants, rnd);
    const suffixes = ["", "", "", ", оригинал", " (комплект)", ", срочно", ", торг", " в идеале"];
    return t + pick(suffixes, rnd);
  }
  // В онтологии ram уже хранится в виде «8/256» (ОЗУ/накопитель) — не добавляем память повторно
  const mem = ram ?? `${storageGb}`;
  const variants = [
    `${model.name} ${mem}GB ${color}`,
    `${model.name} ${mem} ГБ ${color.toLowerCase()}`,
    `${model.name} ${mem} ${color}`,
    `${model.name} ${storageGb}GB`
  ];
  return pick(variants, rnd) + pick(["", "", ", оригинал", ", чек", ", срочно", ", торг"], rnd);
}

function descriptionFor(
  d: {
    model: PhoneModel;
    storageGb: number;
    color: string;
    city: City;
    district: string | null;
    condition: ConditionKey;
  },
  scam: boolean,
  noPhoto: boolean,
  rnd: Rnd
): string {
  const { model, storageGb, color, city, district, condition } = d;
  const parts: string[] = [];
  const memText = model.ram?.[String(storageGb)] ? `${model.ram[String(storageGb)]} ГБ` : `${storageGb} ГБ`;
  parts.push(`Продаю ${model.name} ${memText}, цвет ${color}.`);

  if (condition === "like_new") {
    parts.push(pick(["Состояние идеальное, как новый, использовался пару недель.", "Как новый, всё в плёнке, не использовал.", "Состояние идеальное, ни царапины."], rnd));
  } else if (condition === "good") {
    parts.push(pick(["Состояние хорошее, всё работает, без дефектов.", "В хорошем состоянии, использовался аккуратно, всё работает.", "Хорошее состояние, без сколов и трещин."], rnd));
  } else if (condition === "used") {
    parts.push(pick(["Б/у, рабочий, есть небольшие потёртости на рамке.", "Пользовался год, всё работает, царапины незначительные.", "Б/у, состояние рабочее, следы эксплуатации."], rnd));
  } else {
    parts.push(pick(["Есть трещина на задней крышке, на работу не влияет.", "Разбит экран, замена 25 000 тг, всё остальное работает.", "Есть скол на углу и дефект камеры.", "Не включается, продаю на запчасти."], rnd));
  }

  if (condition !== "damaged" && rnd() < 0.7) {
    const batt = condition === "used" ? randInt(80, 92, rnd) : randInt(88, 100, rnd);
    parts.push(`Аккумулятор ${batt}%.`);
  } else if (condition === "damaged" && rnd() < 0.5) {
    parts.push(`Аккумулятор ${randInt(76, 87, rnd)}%.`);
  }

  if (rnd() < 0.45) {
    parts.push(pick(["Полный комплект: коробка, чек, кабель.", "Есть коробка и документы.", "Полный комплект, оригинальная упаковка."], rnd));
  } else if (rnd() < 0.3) {
    parts.push(pick(["Коробки нет, только телефон.", "Без коробки, есть чек.", "Отдам с кабелем, коробку не сохранил."], rnd));
  }

  if (scam) {
    parts.push(pick([
      "Срочно, только предоплата на карту, отправлю доставкой.",
      "Нужна предоплата 5000 тг, остальное при встрече. Залог обязателен.",
      "Только перевод на карту, отправка сегодня. 100% предоплата."
    ], rnd));
    if (noPhoto) parts.push("Фото с сайта, свои скину в мессенджер.");
  } else {
    const closers = [
      "Причина продажи — перешёл на новую модель.",
      "Торг возможен при быстрой сделке.",
      "Срочно, нужны деньги.",
      "Обмен не интересует.",
      "Покажу всё при встрече, можно проверить в сервисе."
    ];
    if (rnd() < 0.55) parts.push(pick(closers, rnd));
    parts.push(`Самовывоз: ${city.name}${district ? ", " + district : ""}.`);
  }
  return parts.join(" ");
}

function sellerFor(d: { priceFactor: number; underpriced: boolean }, rnd: Rnd): {
  sellerName: string;
  sellerRating: number | null;
  sellerListings: number;
  sellerNew: boolean;
} {
  if (rnd() < 0.22) {
    return {
      sellerName: pick(SHOP_SELLERS, rnd),
      sellerRating: Math.round(randFloat(4.3, 4.9, rnd) * 10) / 10,
      sellerListings: randInt(24, 180, rnd),
      sellerNew: false
    };
  }
  const isNew = rnd() < 0.24 || d.priceFactor < 0.65;
  if (isNew) {
    return { sellerName: pick(PRIVATE_SELLERS, rnd), sellerRating: null, sellerListings: randInt(0, 1, rnd), sellerNew: true };
  }
  return {
    sellerName: pick(PRIVATE_SELLERS, rnd),
    sellerRating: Math.round(randFloat(4.2, 5.0, rnd) * 10) / 10,
    sellerListings: randInt(2, 16, rnd),
    sellerNew: false
  };
}

/** Генерирует черновик объявления без привязки ко времени и оценке */
export function generateDraft(rnd: Rnd = Math.random): DemoDraft {
  const model = pickWeighted(MODELS, (m) => MODEL_WEIGHTS[m.key] ?? 1, rnd);
  const storages = Object.keys(model.prices).map(Number).sort((a, b) => a - b);
  const storageGb = pick(storages, rnd);
  const color = pick(model.colors, rnd);

  const city = pickWeighted(CITIES, (c) => c.weight, rnd);
  const districts = DISTRICTS[city.name];
  const district = districts && rnd() < 0.72 ? pick(districts, rnd) : null;

  const condRoll = rnd();
  const condition: ConditionKey = condRoll < 0.1 ? "like_new" : condRoll < 0.6 ? "good" : condRoll < 0.9 ? "used" : "damaged";

  const fair = priorPrice(model.key, storageGb, city.name, condition).price;
  const tierRoll = rnd();
  let factor: number;
  let scam = false;
  if (tierRoll < 0.14) {
    factor = randFloat(1.1, 1.32, rnd); // дороже рынка
  } else if (tierRoll < 0.42) {
    factor = randFloat(0.6, 0.86, rnd); // выгодный
    if (rnd() < 0.17) {
      scam = true;
      factor = randFloat(0.5, 0.6, rnd);
    }
  } else {
    factor = randFloat(0.93, 1.07, rnd); // по рынку
  }
  let price = Math.round((fair * factor) / 500) * 500;
  price = Math.max(price, 12000);

  const noPhoto = scam ? rnd() < 0.45 : rnd() < 0.03;
  const seller = sellerFor({ priceFactor: factor, underpriced: factor < 0.86 }, rnd);

  const title = titleFor(model, storageGb, color, rnd);
  const description = descriptionFor({ model, storageGb, color, city, district, condition }, scam, noPhoto, rnd);

  return {
    model,
    storageGb,
    ramGb: model.ram?.[String(storageGb)] ? Number(model.ram[String(storageGb)].split("/")[0]) : null,
    color,
    city,
    district,
    condition,
    price,
    title,
    description,
    sellerName: seller.sellerName,
    sellerRating: seller.sellerRating,
    sellerListings: seller.sellerListings,
    sellerNew: seller.sellerNew,
    hasPhoto: !noPhoto,
    isRepost: rnd() < 0.04,
    externalId: `dm-${Math.floor(rnd() * 1e9).toString(36)}`
  };
}

const COMPS_WINDOW_MS = 21 * 24 * 3600 * 1000;

export interface MaterializeOptions {
  caughtAt: number;
  latencyMs?: number;
  source?: "demo" | "olx";
}

/** Превращает черновик в запись БД: считает оценку по компам из БД и вставляет */
export function materializeDraft(db: Db, draft: DemoDraft, opts: MaterializeOptions): NewListingInput {
  const id = nextListingId(db);
  const latency = opts.latencyMs ?? randInt(6000, 34000, Math.random);
  const postedAt = opts.caughtAt - latency;
  const valuation = buildValuation(
    {
      modelKey: draft.model.key,
      storageGb: draft.storageGb,
      price: draft.price,
      city: draft.city.name,
      condition: draft.condition,
      title: draft.title,
      description: draft.description,
      hasPhoto: draft.hasPhoto,
      sellerNew: draft.sellerNew,
      sellerRating: draft.sellerRating,
      sellerListings: draft.sellerListings,
      latencyMs: latency
    },
    getComps(db, draft.model.key, id, opts.caughtAt - COMPS_WINDOW_MS, opts.source ?? "demo")
  );
  const listing: NewListingInput = {
    id,
    source: opts.source ?? "demo",
    externalId: draft.externalId,
    url: `https://www.olx.kz/obyavlenie/${draft.externalId}.html`,
    title: draft.title,
    description: draft.description,
    price: draft.price,
    city: draft.city.name,
    district: draft.district,
    modelKey: draft.model.key,
    modelName: draft.model.name,
    brand: draft.model.brand,
    storageGb: draft.storageGb,
    ramGb: draft.ramGb,
    condition: draft.condition,
    color: draft.color,
    sellerName: draft.sellerName,
    sellerRating: draft.sellerRating,
    sellerListings: draft.sellerListings,
    sellerNew: draft.sellerNew,
    hasPhoto: draft.hasPhoto,
    postedAt,
    caughtAt: opts.caughtAt,
    latencyMs: latency,
    refreshedAt: postedAt,
    discoveryLatencyMs: latency,
    discoveryKind: "category",
    isRepost: draft.isRepost,
    valuation
  };
  insertListing(db, listing);
  return listing;
}

/** Создаёт одно живое объявление (для тика симулятора) */
export function generateLiveListing(db: Db, now = Date.now(), rnd: Rnd = Math.random): NewListingInput {
  const draft = generateDraft(rnd);
  const latencyMs = randInt(6000, 32000, rnd);
  return materializeDraft(db, draft, { caughtAt: now, latencyMs, source: "demo" });
}

/** Находит город по имени для покрытия */
export function cityByNameSafe(name: string): City | undefined {
  return cityByName.get(name);
}

export { CONDITIONS, modelByKey };
