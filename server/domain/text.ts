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

/** Расстояние Дамерау — Левенштейна (оптимальное строковое выравнивание) */
export function osaDistance(a: string, b: string): number {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const d: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = 0; i <= m; i++) d[i][0] = i;
  for (let j = 0; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
  }
  return d[m][n];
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

export function translit(input: string): string {
  let out = "";
  for (const ch of input) out += TRANSLIT[ch] ?? ch;
  return out;
}

export function fuzzyTokenEquals(queryToken: string, synonym: string): boolean {
  if (queryToken === synonym) return true;
  const tq = translit(queryToken);
  const ts = translit(synonym);
  // Точное совпадение после транслитерации («с23» → «s23», «рэдми» → «redmi»)
  if (tq === ts) return true;
  // Цифры и короткие числовые обозначения (s23, a55, 8a) — только точно
  if (/\d/.test(synonym)) return false;
  const variants: [string, string][] = [
    [queryToken, synonym],
    [tq, synonym],
    [tq, ts]
  ];
  for (const [a, b] of variants) {
    const limit = maxTypos(b.length);
    if (limit === 0) continue;
    if (Math.abs(a.length - b.length) > limit) continue;
    if (osaDistance(a, b) <= limit) return true;
  }
  return false;
}

/** Есть ли в наборе токенов хотя бы один синоним из группы (с учётом опечаток) */
export function hasAnySynonym(tokens: string[], group: readonly string[]): boolean {
  for (const synonym of group) {
    const parts = words(synonym);
    if (parts.length === 0) continue;
    if (parts.length === 1) {
      if (tokens.some((t) => fuzzyTokenEquals(t, parts[0]))) return true;
    } else if (parts.every((p) => tokens.some((t) => fuzzyTokenEquals(t, p)))) {
      return true;
    }
  }
  return false;
}
