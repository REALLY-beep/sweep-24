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

  it("сохраняет значимые числа в ключевых словах произвольного поиска", () => {
    const consoleQuery = parseQuery("playstation 5");
    expect(consoleQuery.models).toEqual([]);
    expect(consoleQuery.keywords).toEqual(["playstation", "5"]);

    const laptop = parseQuery("ноутбук ASUS Vivobook 16 до 250к");
    expect(laptop.models).toEqual([]);
    expect(laptop.priceMax).toBe(250000);
    expect(laptop.keywords).toEqual(expect.arrayContaining(["ноутбук", "asus", "vivobook", "16"]));
    expect(laptop.keywords).not.toContain("250");

    // Числа модели и памяти телефонного поиска не утекают в ключевые слова
    const phone = parseQuery("айфон 13 128");
    expect(phone.models).toEqual(["iphone-13"]);
    expect(phone.storageGb).toBe(128);
    expect(phone.keywords).toEqual([]);
  });

  it("не превращает Apple MacBook, iPad, Watch и AirPods в iPhone, но iPhone остаётся", () => {
    for (const q of [
      "Apple MacBook Air 13",
      "MacBook Pro 14 M3",
      "Apple iPad 13",
      "iPad Air 11",
      "Apple Watch 8",
      "Apple AirPods 2",
      "Apple TV 4K"
    ]) {
      const p = parseQuery(q);
      expect(p.models, q).toEqual([]);
      expect(p.meaningful, q).toBe(true);
      expect(p.tokens.some((t) => t.kind === "keyword"), q).toBe(true);
    }
    expect(parseQuery("iPhone 13").models).toEqual(["iphone-13"]);
    expect(parseQuery("Apple iPhone 13").models).toEqual(["iphone-13"]);
    expect(parseQuery("айфон 13 про 256").models).toEqual(["iphone-13-pro"]);
    expect(parseQuery("Apple 13 128").models).toEqual(["iphone-13"]);
  });

  it("не превращает «ноутбук ASUS Vivobook 16» в iPhone 16, но голый номер iPhone сохраняет", () => {
    const laptop = parseQuery("ноутбук ASUS Vivobook 16");
    expect(laptop.models).toEqual([]);
    expect(laptop.keywords).toEqual(expect.arrayContaining(["ноутбук", "asus", "vivobook"]));
    expect(laptop.meaningful).toBe(true);

    const laptopGb = parseQuery("ноутбук 16 гб");
    expect(laptopGb.models).toEqual([]);
    expect(laptopGb.keywords).toEqual(["ноутбук"]);
    expect(laptopGb.meaningful).toBe(true);

    expect(parseQuery("13 pro 256").models).toEqual(["iphone-13-pro"]);
    expect(parseQuery("айфон 16 256").models).toEqual(["iphone-16"]);
    expect(parseQuery("iphone 16 256").models).toEqual(["iphone-16"]);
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

  it("кэшированные parseQuery и extractAttributes возвращают независимые копии", () => {
    const first = parseQuery("iPhone 13 128 Алматы до 250к");
    const second = parseQuery("iPhone 13 128 Алматы до 250к");
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
    expect(first.tokens.length).toBeGreaterThan(0);

    first.models.push("hacked-model");
    first.keywords.push("hacked-keyword");
    first.tokens[0].label = "hacked-label";
    first.summary = "hacked-summary";

    const third = parseQuery("iPhone 13 128 Алматы до 250к");
    expect(third).toEqual(second);
    expect(third.models).toEqual(["iphone-13"]);
    expect(third.keywords).toEqual([]);
    expect(third.tokens[0].label).not.toBe("hacked-label");
    expect(third.summary).not.toBe("hacked-summary");

    const attrs1 = extractAttributes("Samsung Galaxy S23 Ultra 256gb", "Состояние отличное");
    const attrs2 = extractAttributes("Samsung Galaxy S23 Ultra 256gb", "Состояние отличное");
    expect(attrs2).toEqual(attrs1);
    expect(attrs2).not.toBe(attrs1);
    attrs1.modelKey = "hacked";
    attrs1.condition = "damaged";
    const attrs3 = extractAttributes("Samsung Galaxy S23 Ultra 256gb", "Состояние отличное");
    expect(attrs3).toEqual(attrs2);
    expect(attrs3.modelKey).toBe("galaxy-s23-ultra");
    expect(attrs3.condition).not.toBe("damaged");
  });

  it("extractStorageFromText корректно кэширует и число, и null", () => {
    expect(extractStorageFromText("Pixel 8 16 ГБ ОЗУ")).toBeNull();
    expect(extractStorageFromText("Pixel 8 16 ГБ ОЗУ")).toBeNull();
    expect(extractStorageFromText("Pixel 8 16 ГБ ОЗУ 256 ГБ")).toBe(256);
    expect(extractStorageFromText("Pixel 8 16 ГБ ОЗУ 256 ГБ")).toBe(256);
  });

  it("osaDistance переживает рост буферов на строках длиннее 64 символов", () => {
    const referenceOsa = (a: string, b: string): number => {
      const d = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
      for (let i = 0; i <= a.length; i++) d[i][0] = i;
      for (let j = 0; j <= b.length; j++) d[0][j] = j;
      for (let i = 1; i <= a.length; i++) {
        for (let j = 1; j <= b.length; j++) {
          const cost = a[i - 1] === b[j - 1] ? 0 : 1;
          d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
          if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
            d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
          }
        }
      }
      return d[a.length][b.length];
    };

    const longA = "iphone13pro256gb ".repeat(6) + "tail";
    const longB = "iphone12pro128gb ".repeat(6) + "tale";
    expect(longA.length).toBeGreaterThan(64);
    expect(longB.length).toBeGreaterThan(64);
    const expected = referenceOsa(longA, longB);
    expect(osaDistance(longA, longB)).toBe(expected);
    expect(osaDistance(longB, longA)).toBe(expected);
    // После роста буферов короткие строки считаются как раньше.
    expect(osaDistance("нот", "note")).toBe(4);
    expect(osaDistance("abcd", "abdc")).toBe(1);
    expect(osaDistance("a".repeat(80), "a".repeat(65))).toBe(15);
  });
});
