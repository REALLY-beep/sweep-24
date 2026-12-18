/**
 * Онтология предметной области: города Казахстана, модели телефонов,
 * рыночные приоры и модификаторы. Используется нормализатором запросов,
 * оценщиком стоимости, матчером и генератором демо-потока.
 */

export interface City {
  name: string;
  slug: string;
  /** Множитель рынка относительно Алматы */
  factor: number;
  /** Доля объявлений в потоке (вес при генерации и покрытии) */
  weight: number;
  aliases: string[];
}

export const CITIES: City[] = [
  { name: "Алматы", slug: "almaty", factor: 1.0, weight: 24, aliases: ["алматы", "алмата", "алма-ата", "almaty"] },
  { name: "Астана", slug: "astana", factor: 1.02, weight: 15, aliases: ["астана", "астане", "астану", "нур-султан", "нурсултан", "astana"] },
  { name: "Шымкент", slug: "shymkent", factor: 0.95, weight: 13, aliases: ["шымкент", "шымкенте", "чимкент", "шым", "shymkent"] },
  { name: "Караганда", slug: "karaganda", factor: 0.95, weight: 6, aliases: ["караганда", "караганде", "караганды", "karaganda"] },
  { name: "Актобе", slug: "aktobe", factor: 0.94, weight: 5, aliases: ["актобе", "актюбинск", "aktobe"] },
  { name: "Тараз", slug: "taraz", factor: 0.93, weight: 4, aliases: ["тараз", "таразе", "джамбул", "жамбыл"] },
  { name: "Павлодар", slug: "pavlodar", factor: 0.94, weight: 4, aliases: ["павлодар", "павлодаре"] },
  { name: "Усть-Каменогорск", slug: "ust-kamenogorsk", factor: 0.93, weight: 3, aliases: ["усть-каменогорск", "усть каменогорск", "усть", "уск", "усть-каменогорске"] },
  { name: "Семей", slug: "semey", factor: 0.92, weight: 3, aliases: ["семей", "семее", "семск", "semey"] },
  { name: "Атырау", slug: "atyrau", factor: 1.01, weight: 4, aliases: ["атырау", "атырауе", "atyrau"] },
  { name: "Костанай", slug: "kostanay", factor: 0.93, weight: 3, aliases: ["костанай", "кустанай", "костанае"] },
  { name: "Кызылорда", slug: "kyzylorda", factor: 0.92, weight: 2.5, aliases: ["кызылорда", "кзыл-орда", "кзылорда", "кызылорде"] },
  { name: "Актау", slug: "aktau", factor: 0.98, weight: 3, aliases: ["актау", "актауе", "актау"] },
  { name: "Уральск", slug: "uralsk", factor: 0.93, weight: 2, aliases: ["уральск", "орал", "уральске"] },
  { name: "Петропавловск", slug: "petropavlovsk", factor: 0.91, weight: 2, aliases: ["петропавловск", "петропавловске", "петропавл"] },
  { name: "Туркестан", slug: "turkestan", factor: 0.9, weight: 2.5, aliases: ["туркестан", "туркестане"] },
  { name: "Талдыкорган", slug: "taldykorgan", factor: 0.92, weight: 2, aliases: ["талдыкорган", "талдык", "талдыкоргане"] },
  { name: "Темиртау", slug: "temirtau", factor: 0.9, weight: 2, aliases: ["темиртау", "темиртауе"] },
  { name: "Кокшетау", slug: "kokshetau", factor: 0.92, weight: 2, aliases: ["кокшетау", "кокчетав", "кокшетауе"] },
  { name: "Экибастуз", slug: "ekibastuz", factor: 0.9, weight: 1.5, aliases: ["экибастуз", "экибастузе"] }
];

export const cityByName = new Map(CITIES.map((c) => [c.name, c]));
export const cityBySlug = new Map(CITIES.map((c) => [c.slug, c]));

export function cityFactor(name: string | null | undefined): number {
  if (!name) return 1;
  return cityByName.get(name)?.factor ?? 1;
}

export type ConditionKey = "like_new" | "good" | "used" | "damaged";

export const CONDITIONS: Record<ConditionKey, { label: string; factor: number }> = {
  like_new: { label: "как новый", factor: 1.05 },
  good: { label: "хорошее", factor: 1.0 },
  used: { label: "б/у, рабочий", factor: 0.92 },
  damaged: { label: "с дефектами", factor: 0.68 }
};

export function conditionFactor(key: string): number {
  return CONDITIONS[key as ConditionKey]?.factor ?? 1;
}

export function conditionLabel(key: string): string {
  return CONDITIONS[key as ConditionKey]?.label ?? key;
}

/** Общие группы синонимов брендов */
const G = {
  iphone: ["iphone", "айфон", "ифон", "аифон", "эпл", "apple"],
  samsung: ["samsung", "самсунг", "самс", "galaxy", "галакси"],
  redmi: ["redmi", "редми", "рэдми", "xiaomi", "сяоми", "ксиоми", "ксиаоми"],
  xiaomi: ["xiaomi", "сяоми", "ксиоми", "ксиаоми", "ми"],
  poco: ["poco", "поко"],
  pixel: ["pixel", "пиксель", "гугл", "google"],
  oneplus: ["oneplus", "ванплас", "уанплас"],
  realme: ["realme", "реалми"],
  tecno: ["tecno", "текно"],
  infinix: ["infinix", "инфиникс"],
  honor: ["honor", "хонор"],
  nothing: ["nothing", "ноусинг", "натхинг"],
  note: ["note", "нот", "ноут", "ноте"],
  camon: ["camon", "камон"],
  pro: ["pro", "про"],
  max: ["max", "макс"],
  ultra: ["ultra", "ультра"],
  plus: ["plus", "плюс"],
  mini: ["mini", "мини"]
} as const;

/** Токены-модификаторы: если модификатор есть в запросе, он обязан быть у модели */
export const MODIFIER_GROUPS: readonly (readonly string[])[] = [G.pro, G.max, G.ultra, G.plus, G.mini];

export interface PhoneModel {
  key: string;
  brand: string;
  name: string;
  family: string;
  brandGroup: string[];
  /** Группы обязательных токенов (без бренда). Каждая группа — «любой из синонимов» */
  required: readonly (readonly string[])[];
  brandOptional?: boolean;
  /** Базовый приор: хранилище (ГБ) -> цена в Алматы, хорошее состояние, KZT */
  prices: Record<string, number>;
  ram?: Record<string, string>;
  colors: string[];
  releaseYear: number;
}

const iphoneBrand = [...G.iphone];
const samsungBrand = [...G.samsung];

export const MODELS: PhoneModel[] = [
  {
    key: "iphone-11", brand: "Apple", name: "iPhone 11", family: "iphone-11",
    brandGroup: iphoneBrand, brandOptional: true, required: [["11"]],
    prices: { "64": 110000, "128": 125000, "256": 145000 },
    colors: ["Black", "White", "Red", "Green", "Purple", "Yellow"], releaseYear: 2019
  },
  {
    key: "iphone-12", brand: "Apple", name: "iPhone 12", family: "iphone-12",
    brandGroup: iphoneBrand, brandOptional: true, required: [["12"]],
    prices: { "64": 140000, "128": 160000, "256": 185000 },
    colors: ["Black", "White", "Blue", "Green", "Red", "Purple"], releaseYear: 2020
  },
  {
    key: "iphone-13", brand: "Apple", name: "iPhone 13", family: "iphone-13",
    brandGroup: iphoneBrand, brandOptional: true, required: [["13"]],
    prices: { "128": 185000, "256": 210000, "512": 250000 },
    colors: ["Midnight", "Starlight", "Blue", "Pink", "Green", "Red"], releaseYear: 2021
  },
  {
    key: "iphone-13-pro", brand: "Apple", name: "iPhone 13 Pro", family: "iphone-13",
    brandGroup: iphoneBrand, brandOptional: true, required: [["13"], [...G.pro]],
    prices: { "128": 235000, "256": 265000, "512": 310000 },
    colors: ["Graphite", "Gold", "Silver", "Sierra Blue", "Alpine Green"], releaseYear: 2021
  },
  {
    key: "iphone-13-pro-max", brand: "Apple", name: "iPhone 13 Pro Max", family: "iphone-13",
    brandGroup: iphoneBrand, brandOptional: true, required: [["13"], [...G.pro], [...G.max]],
    prices: { "128": 270000, "256": 305000, "512": 350000 },
    colors: ["Graphite", "Gold", "Silver", "Sierra Blue", "Alpine Green"], releaseYear: 2021
  },
  {
    key: "iphone-14", brand: "Apple", name: "iPhone 14", family: "iphone-14",
    brandGroup: iphoneBrand, brandOptional: true, required: [["14"]],
    prices: { "128": 230000, "256": 260000 },
    colors: ["Midnight", "Starlight", "Blue", "Purple", "Red", "Yellow"], releaseYear: 2022
  },
  {
    key: "iphone-14-pro", brand: "Apple", name: "iPhone 14 Pro", family: "iphone-14",
    brandGroup: iphoneBrand, brandOptional: true, required: [["14"], [...G.pro]],
    prices: { "128": 300000, "256": 335000, "512": 380000 },
    colors: ["Deep Purple", "Space Black", "Silver", "Gold"], releaseYear: 2022
  },
  {
    key: "iphone-14-pro-max", brand: "Apple", name: "iPhone 14 Pro Max", family: "iphone-14",
    brandGroup: iphoneBrand, brandOptional: true, required: [["14"], [...G.pro], [...G.max]],
    prices: { "128": 340000, "256": 380000, "512": 420000 },
    colors: ["Deep Purple", "Space Black", "Silver", "Gold"], releaseYear: 2022
  },
  {
    key: "iphone-15", brand: "Apple", name: "iPhone 15", family: "iphone-15",
    brandGroup: iphoneBrand, brandOptional: true, required: [["15"]],
    prices: { "128": 280000, "256": 315000, "512": 360000 },
    colors: ["Black", "Blue", "Green", "Yellow", "Pink"], releaseYear: 2023
  },
  {
    key: "iphone-15-pro", brand: "Apple", name: "iPhone 15 Pro", family: "iphone-15",
    brandGroup: iphoneBrand, brandOptional: true, required: [["15"], [...G.pro]],
    prices: { "128": 360000, "256": 400000, "512": 450000 },
    colors: ["Natural Titanium", "Blue Titanium", "White Titanium", "Black Titanium"], releaseYear: 2023
  },
  {
    key: "iphone-15-pro-max", brand: "Apple", name: "iPhone 15 Pro Max", family: "iphone-15",
    brandGroup: iphoneBrand, brandOptional: true, required: [["15"], [...G.pro], [...G.max]],
    prices: { "256": 450000, "512": 500000 },
    colors: ["Natural Titanium", "Blue Titanium", "White Titanium", "Black Titanium"], releaseYear: 2023
  },
  {
    key: "iphone-16", brand: "Apple", name: "iPhone 16", family: "iphone-16",
    brandGroup: iphoneBrand, brandOptional: true, required: [["16"]],
    prices: { "128": 330000, "256": 365000 },
    colors: ["Black", "White", "Pink", "Teal", "Ultramarine"], releaseYear: 2024
  },
  {
    key: "iphone-16-pro", brand: "Apple", name: "iPhone 16 Pro", family: "iphone-16",
    brandGroup: iphoneBrand, brandOptional: true, required: [["16"], [...G.pro]],
    prices: { "128": 430000, "256": 480000 },
    colors: ["Black Titanium", "White Titanium", "Natural Titanium", "Desert Titanium"], releaseYear: 2024
  },
  {
    key: "iphone-16-pro-max", brand: "Apple", name: "iPhone 16 Pro Max", family: "iphone-16",
    brandGroup: iphoneBrand, brandOptional: true, required: [["16"], [...G.pro], [...G.max]],
    prices: { "256": 540000, "512": 590000 },
    colors: ["Black Titanium", "White Titanium", "Natural Titanium", "Desert Titanium"], releaseYear: 2024
  },

  {
    key: "galaxy-s23", brand: "Samsung", name: "Samsung Galaxy S23", family: "galaxy-s23",
    brandGroup: samsungBrand, required: [["s23"]],
    prices: { "128": 190000, "256": 210000 },
    colors: ["Phantom Black", "Cream", "Green", "Lavender"], releaseYear: 2023
  },
  {
    key: "galaxy-s23-ultra", brand: "Samsung", name: "Samsung Galaxy S23 Ultra", family: "galaxy-s23",
    brandGroup: samsungBrand, required: [["s23"], [...G.ultra]],
    prices: { "256": 270000, "512": 300000 },
    colors: ["Phantom Black", "Green", "Cream", "Lavender", "Graphite"], releaseYear: 2023
  },
  {
    key: "galaxy-s24", brand: "Samsung", name: "Samsung Galaxy S24", family: "galaxy-s24",
    brandGroup: samsungBrand, required: [["s24"]],
    prices: { "256": 270000 },
    colors: ["Onyx Black", "Marble Gray", "Cobalt Violet", "Amber Yellow", "Jade Green"], releaseYear: 2024
  },
  {
    key: "galaxy-s24-ultra", brand: "Samsung", name: "Samsung Galaxy S24 Ultra", family: "galaxy-s24",
    brandGroup: samsungBrand, required: [["s24"], [...G.ultra]],
    prices: { "256": 360000, "512": 400000 },
    colors: ["Titanium Gray", "Titanium Black", "Titanium Violet", "Titanium Yellow"], releaseYear: 2024
  },
  {
    key: "galaxy-a54", brand: "Samsung", name: "Samsung Galaxy A54", family: "galaxy-a54",
    brandGroup: samsungBrand, required: [["a54"]],
    prices: { "128": 95000, "256": 110000 },
    colors: ["Awesome Graphite", "Awesome White", "Awesome Violet", "Awesome Lime"], releaseYear: 2023
  },
  {
    key: "galaxy-a55", brand: "Samsung", name: "Samsung Galaxy A55", family: "galaxy-a55",
    brandGroup: samsungBrand, required: [["a55"]],
    prices: { "128": 120000, "256": 135000 },
    colors: ["Awesome Navy", "Awesome Iceblue", "Awesome Lilac", "Awesome Lemon"], releaseYear: 2024
  },

  {
    key: "redmi-note-13-pro", brand: "Xiaomi", name: "Xiaomi Redmi Note 13 Pro", family: "redmi-note-13",
    brandGroup: [...G.redmi], required: [G.note, ["13"], [...G.pro]],
    prices: { "256": 85000, "512": 100000 },
    ram: { "256": "8/256", "512": "12/512" },
    colors: ["Midnight Black", "Lavender Purple", "Forest Green", "Ocean Blue"], releaseYear: 2024
  },
  {
    key: "redmi-note-12-pro", brand: "Xiaomi", name: "Xiaomi Redmi Note 12 Pro", family: "redmi-note-12",
    brandGroup: [...G.redmi], required: [G.note, ["12"], [...G.pro]],
    prices: { "128": 60000, "256": 70000 },
    ram: { "128": "6/128", "256": "8/256" },
    colors: ["Midnight Gray", "Polar White", "Frost Blue"], releaseYear: 2023
  },
  {
    key: "redmi-13c", brand: "Xiaomi", name: "Xiaomi Redmi 13C", family: "redmi-13c",
    brandGroup: [...G.redmi], required: [["13c"]],
    prices: { "128": 45000, "256": 55000 },
    ram: { "128": "6/128", "256": "8/256" },
    colors: ["Midnight Black", "Clover Green", "Glacier Blue"], releaseYear: 2023
  },
  {
    key: "poco-x6-pro", brand: "Xiaomi", name: "Xiaomi Poco X6 Pro", family: "poco-x6",
    brandGroup: [...G.poco], required: [["x6"], [...G.pro]],
    prices: { "256": 95000, "512": 115000 },
    ram: { "256": "8/256", "512": "12/512" },
    colors: ["Yellow", "Black", "Blue"], releaseYear: 2024
  },
  {
    key: "poco-f6", brand: "Xiaomi", name: "Xiaomi Poco F6", family: "poco-f6",
    brandGroup: [...G.poco], required: [["f6"]],
    prices: { "256": 110000, "512": 130000 },
    ram: { "256": "8/256", "512": "12/512" },
    colors: ["Black", "Titanium", "Green"], releaseYear: 2024
  },
  {
    key: "xiaomi-14t", brand: "Xiaomi", name: "Xiaomi 14T", family: "xiaomi-14t",
    brandGroup: [...G.xiaomi], required: [["14t"]],
    prices: { "256": 180000, "512": 200000 },
    ram: { "256": "12/256", "512": "12/512" },
    colors: ["Titanium Black", "Titanium Blue", "Titanium Gray"], releaseYear: 2024
  },

  {
    key: "pixel-7a", brand: "Google", name: "Google Pixel 7a", family: "pixel-7",
    brandGroup: [...G.pixel], required: [["7a"]],
    prices: { "128": 120000 },
    colors: ["Obsidian", "Snow", "Sea", "Lemongrass"], releaseYear: 2023
  },
  {
    key: "pixel-7-pro", brand: "Google", name: "Google Pixel 7 Pro", family: "pixel-7",
    brandGroup: [...G.pixel], required: [["7"], [...G.pro]],
    prices: { "128": 150000, "256": 170000 },
    colors: ["Obsidian", "Snow", "Hazel"], releaseYear: 2022
  },
  {
    key: "pixel-8", brand: "Google", name: "Google Pixel 8", family: "pixel-8",
    brandGroup: [...G.pixel], required: [["8"]],
    prices: { "128": 180000, "256": 200000 },
    colors: ["Obsidian", "Hazel", "Rose", "Mint"], releaseYear: 2023
  },
  {
    key: "pixel-8a", brand: "Google", name: "Google Pixel 8a", family: "pixel-8",
    brandGroup: [...G.pixel], required: [["8a"]],
    prices: { "128": 150000, "256": 170000 },
    colors: ["Obsidian", "Porcelain", "Bay", "Aloe"], releaseYear: 2024
  },
  {
    key: "pixel-8-pro", brand: "Google", name: "Google Pixel 8 Pro", family: "pixel-8",
    brandGroup: [...G.pixel], required: [["8"], [...G.pro]],
    prices: { "128": 240000, "256": 265000, "512": 300000 },
    colors: ["Obsidian", "Porcelain", "Bay"], releaseYear: 2023
  },
  {
    key: "pixel-9", brand: "Google", name: "Google Pixel 9", family: "pixel-9",
    brandGroup: [...G.pixel], required: [["9"]],
    prices: { "128": 260000, "256": 285000 },
    colors: ["Obsidian", "Porcelain", "Wintergreen", "Peony", "Mojito"], releaseYear: 2024
  },

  {
    key: "oneplus-11", brand: "OnePlus", name: "OnePlus 11", family: "oneplus-11",
    brandGroup: [...G.oneplus], required: [["11"]],
    prices: { "256": 170000 },
    colors: ["Titan Black", "Eternal Green"], releaseYear: 2023
  },
  {
    key: "oneplus-12", brand: "OnePlus", name: "OnePlus 12", family: "oneplus-12",
    brandGroup: [...G.oneplus], required: [["12"]],
    prices: { "256": 240000, "512": 270000 },
    colors: ["Silky Black", "Flowy Emerald"], releaseYear: 2024
  },

  {
    key: "realme-12-pro-plus", brand: "Realme", name: "Realme 12 Pro+", family: "realme-12",
    brandGroup: [...G.realme], required: [["12"], [...G.pro]],
    prices: { "256": 130000 },
    colors: ["Submarine Blue", "Navigator Beige"], releaseYear: 2024
  },
  {
    key: "realme-11-pro", brand: "Realme", name: "Realme 11 Pro", family: "realme-11",
    brandGroup: [...G.realme], required: [["11"], [...G.pro]],
    prices: { "256": 90000 },
    colors: ["Astral Black", "Sunrise Beige", "Oasis Green"], releaseYear: 2023
  },

  {
    key: "tecno-camon-30", brand: "Tecno", name: "Tecno Camon 30", family: "tecno-camon-30",
    brandGroup: [...G.tecno], required: [G.camon, ["30"]],
    prices: { "256": 75000 },
    colors: ["Iceland Basaltic Dark", "Uyuni Salt White", "Sahara Sand Brown"], releaseYear: 2024
  },
  {
    key: "infinix-note-40-pro", brand: "Infinix", name: "Infinix Note 40 Pro", family: "infinix-note-40",
    brandGroup: [...G.infinix], required: [G.note, ["40"], [...G.pro]],
    prices: { "256": 80000 },
    colors: ["Obsidian Black", "Titan Gold", "Vintage Green"], releaseYear: 2024
  },
  {
    key: "honor-x9b", brand: "Honor", name: "Honor X9b", family: "honor-x9b",
    brandGroup: [...G.honor], required: [["x9b"]],
    prices: { "256": 85000 },
    colors: ["Midnight Black", "Titanium Silver", "Emerald Green"], releaseYear: 2024
  },
  {
    key: "nothing-phone-2a", brand: "Nothing", name: "Nothing Phone (2a)", family: "nothing-2a",
    brandGroup: [...G.nothing], required: [["2a"]],
    prices: { "128": 110000, "256": 125000 },
    ram: { "128": "8/128", "256": "12/256" },
    colors: ["Black", "White", "Blue"], releaseYear: 2024
  }
];

export const modelByKey = new Map(MODELS.map((m) => [m.key, m]));

/**
 * Семейства брендов: нужны, чтобы «Realme 12 Pro» не принимался за «iPhone 12 Pro»,
 * а «OnePlus 11» — за «iPhone 11». Модели iPhone могут не содержать бренд в тексте,
 * но только если в тексте нет другого бренда.
 */
export const BRAND_FAMILIES: { id: string; groups: readonly (readonly string[])[] }[] = [
  { id: "apple", groups: [G.iphone] },
  { id: "samsung", groups: [G.samsung] },
  { id: "xiaomi", groups: [G.redmi, G.xiaomi, G.poco] },
  { id: "google", groups: [G.pixel] },
  { id: "oneplus", groups: [G.oneplus] },
  { id: "realme", groups: [G.realme] },
  { id: "tecno", groups: [G.tecno] },
  { id: "infinix", groups: [G.infinix] },
  { id: "honor", groups: [G.honor] },
  { id: "nothing", groups: [G.nothing] }
];

/** Плоский список групп синонимов (бренды, семейства, модификаторы) для поиска по ленте */
export const SEARCH_SYNONYM_GROUPS: readonly (readonly string[])[] = [
  ...BRAND_FAMILIES.flatMap((f) => f.groups),
  G.note,
  G.camon,
  ...MODIFIER_GROUPS
];

export function modelBrandFamilyId(model: PhoneModel): string {
  for (const fam of BRAND_FAMILIES) {
    if (fam.groups.some((g) => model.brandGroup.some((t) => g.includes(t)))) return fam.id;
  }
  return "other";
}

/** Все токены-модификаторы (для проверки лишних модификаторов в запросе) */
export const ALL_MODIFIER_TOKENS: string[] = MODIFIER_GROUPS.flat();

export function modelStorages(model: PhoneModel): number[] {
  return Object.keys(model.prices).map(Number).sort((a, b) => a - b);
}

/** Приор рынка: модель + желаемая память + город + состояние (Алматы = 1.0) */
export function priorPrice(
  modelKey: string | null | undefined,
  storageGb: number | null | undefined,
  city?: string | null,
  condition?: string | null
): { price: number; storageUsed: number | null; modelName: string | null } {
  const model = modelKey ? modelByKey.get(modelKey) : undefined;
  if (!model) return { price: 0, storageUsed: null, modelName: null };
  const storages = modelStorages(model);
  let used = storageGb && model.prices[String(storageGb)] ? storageGb : null;
  if (!used) {
    // Берём ближайшую доступную память (по умолчанию 128/256)
    used = storages.includes(128) ? 128 : storages.includes(256) ? 256 : storages[0];
  }
  const base = model.prices[String(used)] ?? storages[0];
  const price = base * cityFactor(city) * conditionFactor(condition ?? "good");
  return { price: Math.round(price / 1000) * 1000, storageUsed: used, modelName: model.name };
}

export function pickWeighted<T>(items: T[], weight: (item: T) => number, rnd: () => number = Math.random): T {
  const total = items.reduce((sum, it) => sum + weight(it), 0);
  let r = rnd() * total;
  for (const it of items) {
    r -= weight(it);
    if (r <= 0) return it;
  }
  return items[items.length - 1];
}
