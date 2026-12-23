/**
 * Распознавание моделей вне телефонного каталога: игровые консоли, ноутбуки
 * и другие конкретные модели из произвольных поисков. Нужно, чтобы и для них
 * считалась рыночная оценка по OLX-компарам (средняя OLX → рынок 80% / диапазон 60–100%).
 */
import { norm, translit } from "./text";

export interface GenericModel {
  /** Ключ в пространстве `g:*`, чтобы не пересекаться с ключами телефонного каталога. */
  key: string;
  name: string;
}

function model(key: string, name: string): GenericModel {
  return { key: `g:${key}`, name };
}

/** Латинизированная строка, разбитая на слова через пробел. */
function latinWords(text: string): string {
  return translit(norm(text))
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Признаки объявления-аксессуара/игры, а не самой консоли. */
const ACCESSORY_START =
  /^\s*(?:продам|продаю|продаётся|продается|продажа)?\s*(?:игр[аы]?|диск[и]?|аксессуар[а-я]*|геймпад[а-я]*|джойстик[а-я]*|кабель[а-я]*|чехол[а-я]*|наклейк[а-я]*|подставк[а-я]*|кронштейн[а-я]*|запчаст[а-я]*|картридж[а-я]*)/;
const ACCESSORY_FOR =
  /(?:^|[^а-яa-z0-9])(?:для|на|под)\s+(?:sony\s+|сон[иы]\s+)?(?:playstation|ps|пс|xbox|иксбокс|switch)/;
const CONSOLE_ACCESSORY =
  /(?:^|[^а-яa-z0-9])(?:для|на|под)\s+(?:sony\s+)?(?:playstation|ps|пс|xbox|иксбокс|switch)(?:$|[^а-яa-z0-9])/;

function isAccessoryTitle(raw: string): boolean {
  return ACCESSORY_START.test(raw) || ACCESSORY_FOR.test(raw) || CONSOLE_ACCESSORY.test(raw);
}

function detectConsole(raw: string, lat: string): GenericModel | null {
  if (isAccessoryTitle(raw)) return null;

  // PlayStation 5 / 4: «playstation 5», «ps5», «пс 5», «плейстейшен 5».
  for (const gen of ["5", "4"] as const) {
    const re = new RegExp(
      `(?:^|[^a-zа-я0-9])(?:playstation|ps|пс|плейсте[й]?ш[еи]?н)\\s*${gen}(?![0-9])`
    );
    if (!re.test(raw)) continue;
    if (/(?:^|[^a-zа-я0-9])slim(?:$|[^a-zа-я0-9])|(?:^|[^a-zа-я0-9])слим(?:$|[^a-zа-я0-9])/.test(raw)) {
      return model(`playstation-${gen}-slim`, `PlayStation ${gen} Slim`);
    }
    if (/(?:^|[^a-zа-я0-9])pro(?:$|[^a-zа-я0-9])/.test(raw)) {
      return model(`playstation-${gen}-pro`, `PlayStation ${gen} Pro`);
    }
    return model(`playstation-${gen}`, `PlayStation ${gen}`);
  }

  if (/\bxbox\b/.test(lat)) {
    if (/\bxbox\s+series\s+x\b/.test(lat)) return model("xbox-series-x", "Xbox Series X");
    if (/\bxbox\s+series\s+s\b/.test(lat)) return model("xbox-series-s", "Xbox Series S");
    if (/\bxbox\s+one\b/.test(lat)) return model("xbox-one", "Xbox One");
  }

  if (/\b(?:nintendo\s+)?switch\b/.test(lat)) {
    if (/\bswitch\s+oled\b/.test(lat) || /\b(?:nintendo\s+)?oled\b/.test(lat)) {
      if (/\bswitch\b/.test(lat)) return model("nintendo-switch-oled", "Nintendo Switch OLED");
    }
    if (/\bswitch\s+lite\b/.test(lat)) return model("nintendo-switch-lite", "Nintendo Switch Lite");
    if (/\bnintendo\s+switch\b/.test(lat) || /\bswitch\b/.test(lat)) {
      return model("nintendo-switch", "Nintendo Switch");
    }
  }
  return null;
}

type LaptopBrand = "asus" | "acer" | "lenovo" | "hp" | "msi" | "dell" | "apple";

/** Явно указанные в объявлении бренды ноутбуков (для защиты от «Lenovo vivobook»). */
function laptopBrands(lat: string): Set<LaptopBrand> {
  const out = new Set<LaptopBrand>();
  if (/\b(?:asus|asuf|azus|aus)\b/.test(lat)) out.add("asus");
  if (/\b(?:acer|aser)\b/.test(lat)) out.add("acer");
  if (/\b(?:lenovo|lenova|lenevo|lenobo|lenov[a-z]*)\b/.test(lat)) out.add("lenovo");
  if (/\b(?:hp|hpx)\b/.test(lat)) out.add("hp");
  if (/\bmsi\b/.test(lat)) out.add("msi");
  if (/\bdell\b/.test(lat)) out.add("dell");
  if (/\b(?:macbook|mac\s+book)\b/.test(lat)) out.add("apple");
  return out;
}

function brandAllowed(brands: Set<LaptopBrand>, expected: LaptopBrand): boolean {
  return brands.size === 0 || brands.has(expected);
}

function detectLaptop(lat: string): GenericModel | null {
  const brands = laptopBrands(lat);

  // Apple MacBook
  if (/\bmacbook\b/.test(lat) || /\bmac\s+book\b/.test(lat)) {
    const lineMatch = /\bmacbook\s+(air|pro)\b/.exec(lat);
    const line = lineMatch?.[1] ?? "";
    const chipMatch = /\bm([1-5])\b/.exec(lat);
    const chip = chipMatch ? `m${chipMatch[1]}` : "";
    const displayLine = line === "air" ? "Air" : line === "pro" ? "Pro" : "";
    const name = `MacBook${displayLine ? ` ${displayLine}` : ""}${chip ? ` ${chip.toUpperCase()}` : ""}`;
    const key = ["apple", "macbook", line, chip].filter(Boolean).join("-");
    return model(key, name);
  }

  // Acer Nitro / Aspire
  if (/\bnitro\b/.test(lat) && brandAllowed(brands, "acer")) {
    const v = /\bnitro\s+v\s*(\d{1,2})\b/.exec(lat);
    if (v) return model(`acer-nitro-v${v[1]}`, `Acer Nitro V${v[1]}`);
    const n = /\bnitro\s+(\d{1,2})\b/.exec(lat);
    if (n) return model(`acer-nitro-${n[1]}`, `Acer Nitro ${n[1]}`);
    return model("acer-nitro", "Acer Nitro");
  }
  if (/\baspire\b/.test(lat) && brandAllowed(brands, "acer")) {
    const m = /\baspire(?:\s+([a-z])\b)?(?:\s+(\d{1,3})\b)?/.exec(lat);
    const letter = m?.[1]?.toUpperCase() ?? "";
    const num = m?.[2] ?? "";
    const parts = [letter, num].filter(Boolean);
    if (parts.length > 0) {
      return model(`acer-aspire-${parts.join("-").toLowerCase()}`, `Acer Aspire ${parts.join(" ")}`);
    }
    return model("acer-aspire", "Acer Aspire");
  }

  // ASUS TUF / VivoBook / ZenBook / ROG
  if (/\btuf\b/.test(lat) && brandAllowed(brands, "asus")) {
    const series = /\b([fa]\d{2})\b/.exec(lat);
    if (series) {
      const code = series[1].toUpperCase();
      return model(`asus-tuf-${code.toLowerCase()}`, `ASUS TUF Gaming ${code}`);
    }
    const sku = /\b([a-z]{2}\d{3}[a-z0-9]{0,4})\b/.exec(lat);
    if (sku) {
      const code = sku[1].toUpperCase();
      return model(`asus-tuf-${code.toLowerCase()}`, `ASUS TUF Gaming ${code}`);
    }
    return model("asus-tuf-gaming", "ASUS TUF Gaming");
  }
  if (/\bvivobook\b/.test(lat) && brandAllowed(brands, "asus")) {
    const num = /\bvivobook\s*(\d{1,2})\b/.exec(lat)?.[1] ?? "";
    return num
      ? model(`asus-vivobook-${num}`, `ASUS VivoBook ${num}`)
      : model("asus-vivobook", "ASUS VivoBook");
  }
  if (/\bzenbook\b/.test(lat) && brandAllowed(brands, "asus")) {
    const num = /\bzenbook\s*(\d{1,2})\b/.exec(lat)?.[1] ?? "";
    return num
      ? model(`asus-zenbook-${num}`, `ASUS ZenBook ${num}`)
      : model("asus-zenbook", "ASUS ZenBook");
  }
  if (/\brog\b/.test(lat) && brandAllowed(brands, "asus")) {
    return model("asus-rog", "ASUS ROG");
  }

  // Lenovo IdeaPad / Legion / ThinkPad / ThinkBook / Yoga
  if (/\bideapad\b/.test(lat) && brandAllowed(brands, "lenovo")) {
    const gaming = /\bideapad\s+gaming(?:\s+(\d{1,2})\b)?/.exec(lat);
    if (gaming) {
      const n = gaming[1] ?? "";
      return n
        ? model(`lenovo-ideapad-gaming-${n}`, `Lenovo IdeaPad Gaming ${n}`)
        : model("lenovo-ideapad-gaming", "Lenovo IdeaPad Gaming");
    }
    const token = /\bideapad\s+([a-z0-9][a-z0-9]*)\b/.exec(lat)?.[1] ?? "";
    if (/^\d{1,3}$/.test(token)) {
      return model(`lenovo-ideapad-${token}`, `Lenovo IdeaPad ${token}`);
    }
    if (/^\d{1,3}[a-z]{1,4}\d{0,2}$/.test(token)) {
      return model(`lenovo-ideapad-${token}`, `Lenovo IdeaPad ${token.toUpperCase()}`);
    }
    return model("lenovo-ideapad", "Lenovo IdeaPad");
  }
  if (/\blegion\b/.test(lat) && brandAllowed(brands, "lenovo")) {
    const tag = /\blegion\s+(pro|slim|\d)\b/.exec(lat)?.[1] ?? "";
    if (tag) {
      const display = tag === "pro" ? "Pro" : tag === "slim" ? "Slim" : tag;
      return model(`lenovo-legion-${tag}`, `Lenovo Legion ${display}`);
    }
    return model("lenovo-legion", "Lenovo Legion");
  }
  if (/\bthinkpad\b/.test(lat) && brandAllowed(brands, "lenovo")) {
    const code = /\bthinkpad\s+([a-z]\d{1,2})\b/.exec(lat)?.[1];
    if (code) return model(`lenovo-thinkpad-${code}`, `Lenovo ThinkPad ${code.toUpperCase()}`);
    return model("lenovo-thinkpad", "Lenovo ThinkPad");
  }
  if (/\bthinkbook\b/.test(lat) && brandAllowed(brands, "lenovo")) {
    return model("lenovo-thinkbook", "Lenovo ThinkBook");
  }
  if (/\byoga\b/.test(lat) && brandAllowed(brands, "lenovo")) {
    return model("lenovo-yoga", "Lenovo Yoga");
  }

  // HP Victus / Omen / Pavilion / ProBook / EliteBook / Spectre / Envy, HP 250 G6 и т. п.
  for (const line of ["victus", "omen", "pavilion", "probook", "elitebook", "spectre", "envy"] as const) {
    if (new RegExp(`\\b${line}\\b`).test(lat) && brandAllowed(brands, "hp")) {
      const num = new RegExp(`\\b${line}\\s+(\\d{1,2})\\b`).exec(lat)?.[1] ?? "";
      const display = line[0].toUpperCase() + line.slice(1);
      return num ? model(`hp-${line}-${num}`, `HP ${display} ${num}`) : model(`hp-${line}`, `HP ${display}`);
    }
  }
  if (brandAllowed(brands, "hp")) {
    const hp = /\bhp\s+(\d{2,3})(?:\s+(g\d{1,2}))?\b/.exec(lat);
    if (hp) {
      const series = hp[1];
      const gen = hp[2]?.toUpperCase() ?? "";
      return gen
        ? model(`hp-${series}-${gen.toLowerCase()}`, `HP ${series} ${gen}`)
        : model(`hp-${series}`, `HP ${series}`);
    }
  }

  // MSI Pulse GL76 / Katana / Bravo и т. п.
  const msiLine =
    /\b(pulse|katana|bravo|stealth|raider|vector|creator|modern|prestige|cyborg|sword)\b/.exec(lat)?.[1] ?? "";
  if (msiLine && brandAllowed(brands, "msi")) {
    const code = new RegExp(`\\b${msiLine}\\s+([a-z]{0,3}\\d{2,3}[a-z0-9]*)\\b`).exec(lat)?.[1] ?? "";
    const display = msiLine[0].toUpperCase() + msiLine.slice(1);
    return code
      ? model(`msi-${msiLine}-${code}`, `MSI ${display} ${code.toUpperCase()}`)
      : model(`msi-${msiLine}`, `MSI ${display}`);
  }
  if (brandAllowed(brands, "msi")) {
    const msiCode = /\b(gf63|gf65|gf75|gl65|gl75|gp66|gp76|ge66|ge76|gt77|gv72|gs66|ws66)\b/.exec(lat)?.[1];
    if (msiCode) return model(`msi-${msiCode}`, `MSI ${msiCode.toUpperCase()}`);
  }

  // Dell Inspiron / Latitude / Vostro / Precision / Alienware / XPS
  for (const line of ["inspiron", "latitude", "vostro", "precision", "alienware", "xps"] as const) {
    if (new RegExp(`\\b${line}\\b`).test(lat) && brandAllowed(brands, "dell")) {
      const num = new RegExp(`\\b${line}\\s+(\\d{1,4})\\b`).exec(lat)?.[1] ?? "";
      const display = line === "xps" ? "XPS" : line[0].toUpperCase() + line.slice(1);
      return num ? model(`dell-${line}-${num}`, `Dell ${display} ${num}`) : model(`dell-${line}`, `Dell ${display}`);
    }
  }

  return null;
}

const GENERIC_MODEL_CACHE = new Map<string, GenericModel | null>();
const GENERIC_MODEL_CACHE_LIMIT = 512;

/**
 * Определяет конкретную модель товара вне каталога телефонов.
 * Для телефонов возвращает null: ими занимается каталог и телефонный конвейер.
 */
export function detectGenericModel(
  title: string,
  description = "",
  category: string | null = null
): GenericModel | null {
  if (category === "phones") return null;
  const key = `${category ?? ""}\u0000${title}\u0000${description}`;
  const cached = GENERIC_MODEL_CACHE.get(key);
  if (cached !== undefined) {
    GENERIC_MODEL_CACHE.delete(key);
    GENERIC_MODEL_CACHE.set(key, cached);
    return cached ? { ...cached } : null;
  }
  const result = detectGenericModelUncached(title, description);
  if (GENERIC_MODEL_CACHE.size >= GENERIC_MODEL_CACHE_LIMIT) {
    const oldest = GENERIC_MODEL_CACHE.keys().next().value;
    if (oldest !== undefined) GENERIC_MODEL_CACHE.delete(oldest);
  }
  GENERIC_MODEL_CACHE.set(key, result);
  return result ? { ...result } : null;
}

function detectGenericModelUncached(title: string, description: string): GenericModel | null {
  const raw = norm(title);
  if (!raw) return null;
  const lat = latinWords(raw);
  const consoleModel = detectConsole(raw, lat);
  if (consoleModel) return consoleModel;
  if (/(?:^|[^a-zа-я0-9])(?:iphone|айфон|ифон|samsung|galaxy|самсунг|redmi|xiaomi|poco|pixel|realme|honor|huawei|oneplus)(?:$|[^a-zа-я0-9])/.test(raw)) {
    // Телефоны вне каталога не смешиваем с ноутбучными правилами (например, «Xiaomi Book»).
    if (!/\b(?:noutbuk|nout|notebook|laptop|ultrabook)\b/.test(lat)) return null;
  }
  const laptop = isAccessoryTitle(raw) ? null : detectLaptop(lat);
  if (laptop) return laptop;
  // Если в заголовке нет модели, но описание явно начинается с неё (например, «Acer Nitro 5 ...»),
  // пробуем короткий фрагмент описания.
  if (description) {
    const dRaw = norm(description).slice(0, 240);
    if (dRaw && !isAccessoryTitle(dRaw)) {
      const dLat = latinWords(dRaw);
      const fromDescription = detectLaptop(dLat);
      if (fromDescription) return fromDescription;
    }
  }
  return null;
}
