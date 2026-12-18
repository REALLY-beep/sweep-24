import { describe, expect, it } from "vitest";
import {
  extractAttributes,
  extractRamFromText,
  extractStorage,
  extractStorageFromText,
  findRamStoragePairs,
  hasDamageText,
  parseQuery
} from "./normalize";
import { expandTokens, fuzzyTokenEquals, osaDistance } from "./text";

describe("нормализатор запросов", () => {
  it("разбирает естественный запрос с опечатками и отрицанием дефектов", () => {
    const p = parseQuery("айфон 13 pro до 250к Алматы не битый");
    expect(p.models).toEqual(["iphone-13-pro"]);
    expect(p.priceMax).toBe(250000);
    expect(p.city).toBe("Алматы");
    expect(p.excludeDamaged).toBe(true);
    expect(p.keywords).toEqual([]);
    expect(p.meaningful).toBe(true);
    expect(p.tokens.map((t) => t.kind)).toEqual(expect.arrayContaining(["model", "price", "city", "exclude"]));
  });

  it("понимает память, диапазон цен и «пм» как Pro Max", () => {
    const p = parseQuery("айфон 15 пм 256 до 480к");
    expect(p.models).toEqual(["iphone-15-pro-max"]);
    expect(p.storageGb).toBe(256);
    expect(p.priceMax).toBe(480000);

    const range = parseQuery("samsung s23 ultra 200-300к");
    expect(range.models).toEqual(["galaxy-s23-ultra"]);
    expect(range.priceMin).toBe(200000);
    expect(range.priceMax).toBe(300000);
  });

  it("находит несколько моделей: Pixel 8 и Pixel 8a", () => {
    const p = parseQuery("pixel 8 8a Шымкент до 180к");
    expect(p.models.sort()).toEqual(["pixel-8", "pixel-8a"]);
    expect(p.city).toBe("Шымкент");
    expect(p.priceMax).toBe(180000);
  });

  it("распознаёт опечатки в бренде и модели", () => {
    const p = parseQuery("редми нот 13 про 256");
    expect(p.models).toEqual(["redmi-note-13-pro"]);
    expect(p.storageGb).toBe(256);
    expect(p.keywords).toEqual([]);
  });

  it("не путает Realme 12 Pro и OnePlus 11 с айфонами", () => {
    expect(parseQuery("realme 12 pro 256").models).toEqual(["realme-12-pro-plus"]);
    expect(parseQuery("oneplus 11 256").models).toEqual(["oneplus-11"]);
    expect(parseQuery("poco x6 pro 512").models).toEqual(["poco-x6-pro"]);
    expect(parseQuery("tecno camon 30").models).toEqual(["tecno-camon-30"]);
    expect(parseQuery("infinix note 40 pro").models).toEqual(["infinix-note-40-pro"]);
  });

  it("извлекает ключевые слова вне модели и не включает их в модель", () => {
    const p = parseQuery("redmi note 13 pro 256 до 95к чек");
    expect(p.models).toEqual(["redmi-note-13-pro"]);
    expect(p.storageGb).toBe(256);
    expect(p.priceMax).toBe(95000);
    expect(p.keywords).toEqual(["чек"]);
  });

  it("не считает осмысленным запрос только с бюджетом или мусором", () => {
    expect(parseQuery("до 150к").meaningful).toBe(false);
    expect(parseQuery("").meaningful).toBe(false);
  });

  it("извлекает атрибуты из «сырого» объявления", () => {
    const a = extractAttributes("Айфон 13 про 128 гб графит, срочно", "Аккумулятор 89%, полный комплект, без сколов и трещин");
    expect(a.modelKey).toBe("iphone-13-pro");
    expect(a.storageGb).toBe(128);
    expect(a.isDamaged).toBe(false);
    expect(a.condition).not.toBe("damaged");

    const b = extractAttributes("Samsung Galaxy S23 Ultra 256gb", "Разбит экран, продаю на запчасти");
    expect(b.modelKey).toBe("galaxy-s23-ultra");
    expect(b.isDamaged).toBe(true);
    expect(b.condition).toBe("damaged");
  });

  it("расстояние Дамерау — Левенштейна и разбиение токенов работают", () => {
    // «нот» и «note» в разных алфавитах — сравниваем через транслитерацию
    expect(osaDistance("нот", "note")).toBe(4);
    expect(fuzzyTokenEquals("нот", "note")).toBe(true);
    expect(fuzzyTokenEquals("ноте", "note")).toBe(true);
    expect(fuzzyTokenEquals("с23", "s23")).toBe(true);
    expect(fuzzyTokenEquals("айфон", "айфон")).toBe(true);
    expect(fuzzyTokenEquals("s24", "s23")).toBe(false);
    expect(expandTokens("iphone13pro 256gb")).toEqual(expect.arrayContaining(["iphone", "13", "pro", "256", "gb"]));
  });

  it("диапазон цен не поглощает номер модели и объём памяти", () => {
    const plain = parseQuery("iphone 13 200-250к");
    expect(plain.models).toEqual(["iphone-13"]);
    expect(plain.priceMin).toBe(200000);
    expect(plain.priceMax).toBe(250000);
    expect(plain.storageGb).toBeNull();

    const withStorage = parseQuery("iphone 13 256 200-250к");
    expect(withStorage.models).toEqual(["iphone-13"]);
    expect(withStorage.storageGb).toBe(256);
    expect(withStorage.priceMin).toBe(200000);
    expect(withStorage.priceMax).toBe(250000);

    const spaced = parseQuery("iphone 15 pro max 256 300 000 - 400 000 тг");
    expect(spaced.models).toEqual(["iphone-15-pro-max"]);
    expect(spaced.storageGb).toBe(256);
    expect(spaced.priceMin).toBe(300000);
    expect(spaced.priceMax).toBe(400000);

    const grouped = parseQuery("samsung s23 ultra 200 000 - 300 000 тг");
    expect(grouped.models).toEqual(["galaxy-s23-ultra"]);
    expect(grouped.priceMin).toBe(200000);
    expect(grouped.priceMax).toBe(300000);

    // Номер модели перед диапазоном не должен склеиваться с первой ценой
    const pixel8 = parseQuery("pixel 8 400 000-500000 тг");
    expect(pixel8.models).toEqual(["pixel-8"]);
    expect(pixel8.priceMin).toBe(400000);
    expect(pixel8.priceMax).toBe(500000);

    const iphone13 = parseQuery("iphone 13 700 000-850000 тг");
    expect(iphone13.models).toEqual(["iphone-13"]);
    expect(iphone13.priceMin).toBe(700000);
    expect(iphone13.priceMax).toBe(850000);
  });

  it("не принимает 5G за объём памяти 5 ГБ", () => {
    const p = parseQuery("samsung s23 5g 256");
    expect(p.models).toEqual(["galaxy-s23"]);
    expect(p.storageGb).toBe(256);

    const noStorage = parseQuery("samsung s23 5g");
    expect(noStorage.models).toEqual(["galaxy-s23"]);
    expect(noStorage.storageGb).toBeNull();

    const attr = extractAttributes("Samsung Galaxy S23 5G", "");
    expect(attr.modelKey).toBe("galaxy-s23");
    expect(attr.storageGb).toBeNull();
    expect(extractAttributes("Samsung Galaxy S23 5G 256GB", "").storageGb).toBe(256);
  });

  it("смешанный диапазон цен с явной валютой и защита номера модели", () => {
    const mixed = parseQuery("iphone 13 200 000-250000 тг");
    expect(mixed.models).toEqual(["iphone-13"]);
    expect(mixed.priceMin).toBe(200000);
    expect(mixed.priceMax).toBe(250000);
    expect(mixed.storageGb).toBeNull();

    const reverse = parseQuery("iphone 13 200000-250 000 тг");
    expect(reverse.models).toEqual(["iphone-13"]);
    expect(reverse.priceMin).toBe(200000);
    expect(reverse.priceMax).toBe(250000);

    const groupedModel = parseQuery("iphone 13 200 000 - 250 000 тг");
    expect(groupedModel.models).toEqual(["iphone-13"]);
    expect(groupedModel.priceMin).toBe(200000);
    expect(groupedModel.priceMax).toBe(250000);

    const withStorage = parseQuery("iphone 15 pro max 256 300 000-400000 тг");
    expect(withStorage.models).toEqual(["iphone-15-pro-max"]);
    expect(withStorage.storageGb).toBe(256);
    expect(withStorage.priceMin).toBe(300000);
    expect(withStorage.priceMax).toBe(400000);

    // Без явной валюты/единицы смешанная запись не принимается
    const noCurrency = parseQuery("iphone 13 200 000-250000");
    expect(noCurrency.models).toEqual(["iphone-13"]);
    expect(noCurrency.priceMin).toBeNull();
    expect(noCurrency.priceMax).toBeNull();
    expect(noCurrency.storageGb).toBeNull();
  });

  it("пара ОЗУ/память трактуется как накопитель, а не как ОЗУ", () => {
    for (const q of ["pixel 8 8gb/128gb", "pixel 8 8/128", "pixel 8 8+128", "pixel 8 8/128gb", "pixel 8 8 гб / 128 гб"]) {
      const p = parseQuery(q);
      expect(p.models, q).toEqual(["pixel-8"]);
      expect(p.storageGb, q).toBe(128);
      expect(p.keywords, q).toEqual([]);
    }
    const cyr = parseQuery("pixel 8 6гб/128");
    expect(cyr.models).toEqual(["pixel-8"]);
    expect(cyr.storageGb).toBe(128);
    expect(cyr.keywords).toEqual([]);

    const redmi = parseQuery("redmi note 13 pro 8/256");
    expect(redmi.models).toEqual(["redmi-note-13-pro"]);
    expect(redmi.storageGb).toBe(256);
    expect(redmi.keywords).toEqual([]);

    // Одиночное «8gb» и «5g» не становятся памятью накопителя
    expect(parseQuery("pixel 8 8gb").storageGb).toBeNull();
    expect(parseQuery("pixel 8 5g").storageGb).toBeNull();

    const attrs = extractAttributes("Google Pixel 8 8gb/128gb Obsidian", "");
    expect(attrs.modelKey).toBe("pixel-8");
    expect(attrs.storageGb).toBe(128);
    expect(extractAttributes("Google Pixel 8 8+256", "").storageGb).toBe(256);

    // Модель со знаком «+» и слэш после номера модели — не пара ОЗУ/память
    expect(findRamStoragePairs("Samsung S24+ 256GB")).toEqual([]);
    const s24 = extractAttributes("Samsung S24+ 256GB", "");
    expect(s24.modelKey).toBe("galaxy-s24");
    expect(s24.storageGb).toBe(256);
    expect(extractRamFromText("Samsung S24+ 256GB", 256)).toBeNull();

    expect(findRamStoragePairs("iPhone 16/256")).toEqual([]);
    const iphone16 = extractAttributes("iPhone 16/256", "");
    expect(iphone16.modelKey).toBe("iphone-16");
    expect(iphone16.storageGb).toBe(256);
    expect(extractRamFromText("iPhone 16/256", 256)).toBeNull();
  });

  it("явно помеченная ОЗУ не становится накопителем", () => {
    const storage = extractStorage("pixel 8 16 ГБ ОЗУ 256 ГБ");
    expect(storage.storage).toBe(256);
    expect(extractStorageFromText("Pixel 8 16 ГБ ОЗУ 256 ГБ")).toBe(256);
    expect(extractStorageFromText("Pixel 8 16GB RAM 256GB")).toBe(256);
    expect(extractStorageFromText("Pixel 8 ОЗУ 16 ГБ, 256 ГБ")).toBe(256);
    expect(extractStorageFromText("Pixel 8 16 ГБ оперативной памяти, накопитель 256 ГБ")).toBe(256);
    expect(parseQuery("pixel 8 16 ГБ ОЗУ 256 ГБ").storageGb).toBe(256);

    // Если накопитель не указан, ОЗУ не подменяет его
    expect(extractStorageFromText("Pixel 8 16 ГБ ОЗУ")).toBeNull();
    // Обычная пара ОЗУ/память при этом сохраняется
    expect(findRamStoragePairs("Pixel 8 8gb/128gb")).toEqual([
      expect.objectContaining({ ram: 8, storage: 128 })
    ]);
  });

  it("слитное написание модели не остаётся обязательным ключевым словом", () => {
    const p = parseQuery("iphone13pro 256");
    expect(p.models).toEqual(["iphone-13-pro"]);
    expect(p.storageGb).toBe(256);
    expect(p.keywords).toEqual([]);
    expect(p.meaningful).toBe(true);
  });

  it("детектор дефектов не срабатывает на «сколько», «несколько» и отрицания", () => {
    expect(hasDamageText("сколько стоит")).toBe(false);
    expect(hasDamageText("несколько царапин")).toBe(false);
    expect(hasDamageText("не битый, без сколов и трещин")).toBe(false);
    expect(hasDamageText("сколов и трещин нет")).toBe(false);
    expect(hasDamageText("царапин нет, корпус целый")).toBe(false);
    expect(hasDamageText("есть скол на углу")).toBe(true);
    expect(hasDamageText("разбит экран")).toBe(true);
    expect(hasDamageText("трещина на стекле")).toBe(true);
    expect(hasDamageText("не работает камера")).toBe(true);
    expect(hasDamageText("дефект аккумулятора")).toBe(true);
  });

  it("детектор дефектов линеен на длинном мусорном тексте", () => {
    const long = "не ".repeat(6000) + "битый " + "царапин и ".repeat(4000) + "нет";
    const started = performance.now();
    expect(hasDamageText(long)).toBe(false);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(250);
    expect(hasDamageText("сколько ".repeat(5000))).toBe(false);
  });
});
