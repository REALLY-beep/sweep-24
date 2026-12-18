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
