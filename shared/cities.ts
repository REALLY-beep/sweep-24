/**
 * Города Казахстана: справочник для онтологии, оценки, интерфейса и настроек
 * уведомлений. Модуль не зависит от Node.js и базы данных.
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

/**
 * Приводит название города к каноническому имени из справочника.
 * Возвращает null для пустого/неизвестного значения.
 */
export function canonicalCityName(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const direct = cityByName.get(trimmed);
  if (direct) return direct.name;
  const lower = trimmed.toLowerCase();
  for (const city of CITIES) {
    if (city.name.toLowerCase() === lower || city.slug === lower) return city.name;
    if (city.aliases.some((alias) => alias.toLowerCase() === lower)) return city.name;
  }
  return null;
}

/**
 * Валидация выбранного города для настроек уведомлений:
 * null — все города, строка — каноническое имя из справочника.
 */
export function normalizeNotificationCity(raw: unknown): string | null | undefined {
  if (raw === null) return null;
  if (typeof raw !== "string") return undefined;
  const canonical = canonicalCityName(raw);
  return canonical ?? undefined;
}
