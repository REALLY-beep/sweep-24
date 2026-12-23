/** Нормализация текста, токенизация и нечёткое сравнение слов */

export function norm(input: string): string {
  return String(input ?? "")
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[–—−]/g, "-")
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Основные токены: последовательности букв/цифр */
export function words(input: string): string[] {
  return norm(input).match(/[a-zа-я0-9]+/g) ?? [];
}

/**
 * Расширенная токенизация: к основным токенам добавляются части,
 * полученные разбиением по границе букв/цифр («iphone13pro» → iphone, 13, pro).
 */
export function expandTokens(input: string): string[] {
  const base = words(input);
  const out = new Set<string>(base);
  for (const tok of base) {
    if (/[a-zа-я]/.test(tok) && /\d/.test(tok) && tok.length > 2) {
      for (const part of tok.match(/[a-zа-я]+|\d+/g) ?? []) out.add(part);
    }
  }
  return [...out];
}

// Переиспользуемые плоские ряды для osaDistance: на телефоне функция вызывается
// десятки тысяч раз за проход, поэтому не аллоцируем три массива на каждый вызов.
let OSA_BUF_A = new Int32Array(64);
let OSA_BUF_B = new Int32Array(64);
let OSA_BUF_C = new Int32Array(64);

/** Расстояние Дамерау — Левенштейна (оптимальное строковое выравнивание) */
export function osaDistance(a: string, b: string): number {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const width = n + 1;
  if (OSA_BUF_A.length < width) {
    const size = Math.max(width, OSA_BUF_A.length * 2);
    OSA_BUF_A = new Int32Array(size);
    OSA_BUF_B = new Int32Array(size);
    OSA_BUF_C = new Int32Array(size);
  }
  // Три плоских ряда вместо двумерного массива: меньше аллокаций на горячем пути.
  let prev2 = OSA_BUF_A;
  let prev = OSA_BUF_B;
  let cur = OSA_BUF_C;
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    const ca = a.charCodeAt(i - 1);
    const caPrev = i > 1 ? a.charCodeAt(i - 2) : -1;
    for (let j = 1; j <= n; j++) {
      const cb = b.charCodeAt(j - 1);
      const cost = ca === cb ? 0 : 1;
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (i > 1 && j > 1 && ca === b.charCodeAt(j - 2) && caPrev === cb) {
        const trans = prev2[j - 2] + 1;
        if (trans < v) v = trans;
      }
      cur[j] = v;
    }
    const tmp = prev2;
    prev2 = prev;
    prev = cur;
    cur = tmp;
  }
  return prev[n];
}

/** Допустимая опечатка: до 1 для коротких слов, до 2 для длинных */
export function maxTypos(len: number): number {
  if (len <= 3) return 0;
  if (len <= 6) return 1;
  return 2;
}

/** Транслитерация кириллицы в латиницу — чтобы ловить опечатки «нот» → note, «піксель» и т.п. */
const TRANSLIT: Record<string, string> = {
  а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e", ж: "zh", з: "z", и: "i",
  й: "y", к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r", с: "s", т: "t",
  у: "u", ф: "f", х: "h", ц: "c", ч: "ch", ш: "sh", щ: "shch", ъ: "", ы: "y", ь: "",
  э: "e", ю: "yu", я: "ya"
};

const CYRILLIC_RE = /[а-яё]/;
const TRANSLIT_CACHE = new Map<string, string>();
const TRANSLIT_CACHE_LIMIT = 20000;

export function translit(input: string): string {
  // Латиница и цифры не меняются — не тратим время на посимвольный проход.
  if (!CYRILLIC_RE.test(input)) return input;
  const cached = TRANSLIT_CACHE.get(input);
  if (cached !== undefined) return cached;
  let out = "";
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    out += TRANSLIT[ch] ?? ch;
  }
  if (TRANSLIT_CACHE.size >= TRANSLIT_CACHE_LIMIT) TRANSLIT_CACHE.clear();
  TRANSLIT_CACHE.set(input, out);
  return out;
}

/** Кэш результатов нечёткого сравнения пар «токен объявления — синоним». */
const FUZZY_CACHE = new Map<string, boolean>();
const FUZZY_CACHE_LIMIT = 60000;

function fuzzyTokenEqualsUncached(queryToken: string, synonym: string): boolean {
  if (queryToken === synonym) return true;
  const tq = translit(queryToken);
  const ts = translit(synonym);
  // Точное совпадение после транслитерации («с23» → «s23», «рэдми» → «redmi»)
  if (tq === ts) return true;
  // Цифры и короткие числовые обозначения (s23, a55, 8a) — только точно
  if (/\d/.test(synonym)) return false;
  const limitSyn = maxTypos(synonym.length);
  if (limitSyn > 0) {
    if (Math.abs(queryToken.length - synonym.length) <= limitSyn && osaDistance(queryToken, synonym) <= limitSyn) {
      return true;
    }
    if (tq !== queryToken && Math.abs(tq.length - synonym.length) <= limitSyn && osaDistance(tq, synonym) <= limitSyn) {
      return true;
    }
  }
  // Вариант [tq, ts] совпадает с [tq, synonym], когда транслит синонима не изменился.
  if (ts !== synonym) {
    const limitTs = maxTypos(ts.length);
    if (limitTs > 0 && Math.abs(tq.length - ts.length) <= limitTs && osaDistance(tq, ts) <= limitTs) {
      return true;
    }
  }
  return false;
}

export function fuzzyTokenEquals(queryToken: string, synonym: string): boolean {
  if (queryToken === synonym) return true;
  const key = `${queryToken}\u0000${synonym}`;
  const cached = FUZZY_CACHE.get(key);
  if (cached !== undefined) return cached;
  const result = fuzzyTokenEqualsUncached(queryToken, synonym);
  if (FUZZY_CACHE.size >= FUZZY_CACHE_LIMIT) FUZZY_CACHE.clear();
  FUZZY_CACHE.set(key, result);
  return result;
}

interface CompiledPart {
  raw: string;
  translit: string;
  hasDigit: boolean;
  rawLen: number;
  translitLen: number;
  rawLimit: number;
  translitLimit: number;
}

interface CompiledPhrase {
  parts: CompiledPart[];
}

/** Предкомпилированные группы синонимов: words()/translit() выполняются один раз на группу. */
const GROUP_CACHE = new WeakMap<readonly string[], CompiledPhrase[]>();

function compileGroup(group: readonly string[]): CompiledPhrase[] {
  const cached = GROUP_CACHE.get(group);
  if (cached) return cached;
  const compiled: CompiledPhrase[] = [];
  for (const synonym of group) {
    const parts = words(synonym);
    if (parts.length === 0) continue;
    compiled.push({
      parts: parts.map((raw) => {
        const tr = translit(raw);
        return {
          raw,
          translit: tr,
          hasDigit: /\d/.test(raw),
          rawLen: raw.length,
          translitLen: tr.length,
          rawLimit: maxTypos(raw.length),
          translitLimit: maxTypos(tr.length)
        };
      })
    });
  }
  GROUP_CACHE.set(group, compiled);
  return compiled;
}

interface TokenEntry {
  raw: string;
  translit: string;
  rawLen: number;
  translitLen: number;
}

interface TokenProfile {
  entries: TokenEntry[];
  exact: Set<string>;
  translits: Set<string>;
}

const TOKEN_PROFILE_CACHE = new WeakMap<readonly string[], TokenProfile>();

function tokenProfile(tokens: readonly string[]): TokenProfile {
  const cached = TOKEN_PROFILE_CACHE.get(tokens);
  if (cached) return cached;
  const entries: TokenEntry[] = [];
  const exact = new Set<string>();
  const translits = new Set<string>();
  for (const raw of tokens) {
    exact.add(raw);
    const tr = translit(raw);
    translits.add(tr);
    entries.push({ raw, translit: tr, rawLen: raw.length, translitLen: tr.length });
  }
  const profile = { entries, exact, translits };
  TOKEN_PROFILE_CACHE.set(tokens, profile);
  return profile;
}

function partMatches(part: CompiledPart, profile: TokenProfile): boolean {
  // Точное совпадение или совпадение после транслитерации: проверяется по множествам.
  if (profile.exact.has(part.raw) || profile.translits.has(part.translit)) return true;
  // Синонимы с цифрами (s23, a55, 11) сравниваются только точно — опечатки не допускаются.
  if (part.hasDigit) return false;
  const rawLimit = part.rawLimit;
  const translitChanged = part.translit !== part.raw;
  const translitLimit = part.translitLimit;
  if (rawLimit <= 0 && translitLimit <= 0) return false;
  for (let i = 0; i < profile.entries.length; i++) {
    const e = profile.entries[i];
    if (rawLimit > 0) {
      if (Math.abs(e.rawLen - part.rawLen) <= rawLimit && osaDistance(e.raw, part.raw) <= rawLimit) {
        return true;
      }
      if (
        e.translit !== e.raw &&
        Math.abs(e.translitLen - part.rawLen) <= rawLimit &&
        osaDistance(e.translit, part.raw) <= rawLimit
      ) {
        return true;
      }
    }
    if (
      translitChanged &&
      translitLimit > 0 &&
      Math.abs(e.translitLen - part.translitLen) <= translitLimit &&
      osaDistance(e.translit, part.translit) <= translitLimit
    ) {
      return true;
    }
  }
  return false;
}

/** Есть ли в наборе токенов хотя бы один синоним из группы (с учётом опечаток) */
export function hasAnySynonym(tokens: string[], group: readonly string[]): boolean {
  if (tokens.length === 0 || group.length === 0) return false;
  const phrases = compileGroup(group);
  const profile = tokenProfile(tokens);
  for (const phrase of phrases) {
    const parts = phrase.parts;
    let all = true;
    for (let i = 0; i < parts.length; i++) {
      if (!partMatches(parts[i], profile)) {
        all = false;
        break;
      }
    }
    if (all) return true;
  }
  return false;
}
