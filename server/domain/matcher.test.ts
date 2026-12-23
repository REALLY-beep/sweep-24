import { describe, expect, it } from "vitest";
import { matchListing, type MatchableListing } from "./matcher";
import { parseQuery } from "./normalize";

const base: MatchableListing = {
  modelKey: "iphone-13-pro",
  modelName: "iPhone 13 Pro",
  storageGb: 128,
  price: 235000,
  city: "Алматы",
  title: "iPhone 13 Pro 128GB Graphite",
  description: "Состояние хорошее, всё работает, без дефектов. Полный комплект, чек.",
  condition: "good"
};

describe("матчер поисков", () => {
  it("пропускает подходящее объявление", () => {
    const f = parseQuery("айфон 13 pro до 250к Алматы не битый");
    expect(matchListing(f, base)).toBe(true);
  });

  it("отсекает по цене, городу, памяти и модели", () => {
    const f = parseQuery("айфон 13 pro до 250к Алматы не битый");
    expect(matchListing(f, { ...base, price: 255000 })).toBe(false);
    expect(matchListing(f, { ...base, city: "Шымкент" })).toBe(false);
    expect(matchListing(parseQuery("iphone 13 pro 256"), base)).toBe(false);
    expect(matchListing(parseQuery("iphone 14 pro"), base)).toBe(false);
  });

  it("отсекает дефектные объявления при «не битый»", () => {
    const f = parseQuery("айфон 13 pro до 250к не битый");
    expect(matchListing(f, { ...base, description: "Есть трещина на стекле, всё работает" })).toBe(false);
    expect(matchListing(f, { ...base, condition: "damaged" })).toBe(false);
  });

  it("требует ключевые слова с учётом словоформ", () => {
    const f = parseQuery("redmi note 13 pro 256 до 100к чек");
    const listing: MatchableListing = {
      modelKey: "redmi-note-13-pro",
      modelName: "Xiaomi Redmi Note 13 Pro",
      storageGb: 256,
      price: 90000,
      city: "Шымкент",
      title: "Redmi Note 13 Pro 8/256GB",
      description: "Состояние отличное, есть чек и коробка",
      condition: "good"
    };
    expect(matchListing(f, listing)).toBe(true);
    expect(matchListing(f, { ...listing, description: "Состояние отличное, коробка есть" })).toBe(false);
  });

  it("поддерживает несколько моделей в одном поиске", () => {
    const f = parseQuery("pixel 8 8a Шымкент до 180к");
    const p8a: MatchableListing = {
      modelKey: "pixel-8a",
      modelName: "Google Pixel 8a",
      storageGb: 128,
      price: 165000,
      city: "Шымкент",
      title: "Google Pixel 8a 128GB",
      description: "Как новый",
      condition: "like_new"
    };
    expect(matchListing(f, p8a)).toBe(true);
    expect(matchListing(f, { ...p8a, modelKey: "pixel-9", modelName: "Google Pixel 9" })).toBe(false);
  });

  it("слитный запрос «iphone13pro» находит объявление iPhone 13 Pro", () => {
    const f = parseQuery("iphone13pro 128 до 250к");
    expect(f.models).toEqual(["iphone-13-pro"]);
    expect(f.keywords).toEqual([]);
    expect(matchListing(f, base)).toBe(true);
    expect(matchListing(f, { ...base, modelKey: "iphone-13", modelName: "iPhone 13" })).toBe(false);

    const glued = parseQuery("samsung s23 5g 256");
    const s23: MatchableListing = {
      modelKey: "galaxy-s23",
      modelName: "Samsung Galaxy S23",
      storageGb: 256,
      price: 190000,
      city: "Алматы",
      title: "Samsung Galaxy S23 5G 256GB",
      description: "Отличное состояние",
      condition: "like_new"
    };
    expect(matchListing(glued, s23)).toBe(true);
  });

  it("не-телефонное объявление без модели матчится по словам, цене, городу и числу в тексте", () => {
    const f = parseQuery("ноутбук 16 гб до 200к Алматы не битый");
    expect(f.models).toEqual([]);
    expect(f.storageGb).toBe(16);
    expect(f.keywords).toEqual(["ноутбук"]);
    const laptop: MatchableListing = {
      modelKey: null,
      modelName: null,
      storageGb: null,
      price: 180000,
      city: "Алматы",
      title: "Ноутбук ASUS Vivobook 16 ГБ ОЗУ 512 ГБ",
      description: "Состояние хорошее, без дефектов",
      condition: "good"
    };
    expect(matchListing(f, laptop)).toBe(true);
    expect(matchListing(f, { ...laptop, title: "Ноутбук ASUS Vivobook", description: "Состояние хорошее" })).toBe(false);
    expect(matchListing(f, { ...laptop, price: 250000 })).toBe(false);
    expect(matchListing(f, { ...laptop, city: "Шымкент" })).toBe(false);
    expect(matchListing(f, { ...laptop, description: "Есть трещина на корпусе" })).toBe(false);

    const plain = parseQuery("ноутбук");
    expect(matchListing(plain, laptop)).toBe(true);
    expect(matchListing(plain, { ...laptop, title: "Телевизор Samsung 43", description: "Рабочий" })).toBe(false);
  });

  it("числовые ключевые слова точны, включая слитное написание", () => {
    const generic = (title: string): MatchableListing => ({
      modelKey: null,
      modelName: null,
      storageGb: null,
      price: 50000,
      city: "Алматы",
      title,
      description: "Хорошее состояние",
      condition: "good"
    });
    const ps5 = parseQuery("playstation 5");
    expect(ps5.keywords).toEqual(["playstation", "5"]);
    expect(matchListing(ps5, generic("Sony PlayStation 5 Slim"))).toBe(true);
    expect(matchListing(ps5, generic("Sony PlayStation5"))).toBe(true);
    expect(matchListing(ps5, generic("Sony PS5 Slim"))).toBe(true);
    expect(matchListing(ps5, generic("Плейстешен 5 в хорошем состоянии"))).toBe(true);
    expect(matchListing(parseQuery("пс5"), generic("Sony PlayStation 5"))).toBe(true);
    expect(matchListing(ps5, generic("Sony PlayStation 4"))).toBe(false);
    expect(matchListing(ps5, generic("Sony PS4, 5 игр в комплекте"))).toBe(false);

    const glued = parseQuery("playstation5");
    expect(matchListing(glued, generic("Sony PlayStation 5"))).toBe(true);
    expect(matchListing(glued, generic("Sony PlayStation 4"))).toBe(false);
  });

  it("не-телефонному лоту подходят слитные единицы памяти и ТБ без ложных срабатываний", () => {
    const generic = (title: string): MatchableListing => ({
      modelKey: null,
      modelName: null,
      storageGb: null,
      price: 100000,
      city: "Алматы",
      title,
      description: "Хорошее состояние",
      condition: "good"
    });
    const f16 = parseQuery("ноутбук 16 гб");
    expect(f16.storageGb).toBe(16);
    for (const title of [
      "Ноутбук ASUS Vivobook 16GB",
      "Ноутбук ASUS Vivobook 16ГБ",
      "Ноутбук ASUS Vivobook 16 ГБ",
      "Ноутбук ASUS Vivobook 16 гиг",
      "Ноутбук ASUS Vivobook 16 ГБ ОЗУ 512 ГБ"
    ]) {
      expect(matchListing(f16, generic(title)), title).toBe(true);
    }
    // Явная другая ёмкость не должна перекрываться голым числом модели «16»
    expect(matchListing(f16, generic("Ноутбук ASUS Vivobook 16 512GB"))).toBe(false);
    expect(matchListing(f16, generic("Ноутбук ASUS Vivobook 16 ГБ ОЗУ"))).toBe(true);

    const f1tb = parseQuery("ноутбук 1 тб");
    expect(f1tb.storageGb).toBe(1024);
    for (const title of [
      "Ноутбук с накопителем 1TB",
      "Ноутбук с накопителем 1 ТБ",
      "Ноутбук с накопителем 1тб",
      "Ноутбук с накопителем 1024GB",
      "Ноутбук с накопителем 1024 ГБ"
    ]) {
      expect(matchListing(f1tb, generic(title)), title).toBe(true);
    }
    expect(matchListing(f1tb, generic("Ноутбук с накопителем 1 ГБ"))).toBe(false);
    expect(matchListing(f1tb, generic("Ноутбук с накопителем 512GB"))).toBe(false);
    expect(matchListing(parseQuery("ноутбук 1024 гб"), generic("Ноутбук 1 ТБ"))).toBe(true);
  });

  it("RAM в запросе «pixel 8 8gb/128gb» не считается памятью накопителя", () => {
    const f = parseQuery("pixel 8 8gb/128gb");
    expect(f.models).toEqual(["pixel-8"]);
    expect(f.storageGb).toBe(128);
    expect(f.keywords).toEqual([]);
    const pixel8: MatchableListing = {
      modelKey: "pixel-8",
      modelName: "Google Pixel 8",
      storageGb: 128,
      price: 150000,
      city: "Алматы",
      title: "Google Pixel 8 8/128GB",
      description: "Состояние хорошее",
      condition: "good"
    };
    expect(matchListing(f, pixel8)).toBe(true);
    expect(matchListing(f, { ...pixel8, storageGb: 8 })).toBe(false);
  });
});
