import type { Confidence, ConditionKey, ListingStatus, Verdict } from "../../shared/types";

export const VERDICT_LABEL: Record<Verdict, string> = {
  deal: "ВЫГОДНО",
  fair: "ПО РЫНКУ",
  overpriced: "ДОРОГО",
  suspicious: "ПРОВЕРЬ",
  unknown: "БЕЗ ОЦЕНКИ"
};

export const CONDITION_LABEL: Record<ConditionKey, string> = {
  like_new: "как новый",
  good: "хорошее",
  used: "б/у, рабочий",
  damaged: "с дефектами"
};

export const CONFIDENCE_LABEL: Record<Confidence, string> = {
  high: "высокая",
  medium: "средняя",
  low: "низкая"
};

export const STATUS_LABEL: Record<ListingStatus, string> = {
  new: "НОВЫЙ",
  contacted: "В РАБОТЕ",
  bought: "КУПЛЕНО",
  declined: "ОТКАЗ"
};

export const SEVERITY_LABEL: Record<string, string> = {
  high: "ВЫСОКИЙ",
  medium: "СРЕДНИЙ",
  low: "НИЗКИЙ"
};

export function conditionLabel(key: string): string {
  return CONDITION_LABEL[key as ConditionKey] ?? key;
}

const CATEGORY_LABEL: Record<string, string> = {
  phones: "Телефоны",
  electronics: "Электроника",
  computers: "Компьютеры и ноутбуки",
  "home-appliances": "Техника для дома",
  "audio-video": "Аудио и видео",
  gaming: "Игры и приставки",
  transport: "Транспорт",
  "auto-parts": "Запчасти",
  fashion: "Одежда и обувь",
  hobbies: "Хобби и отдых",
  "home-garden": "Дом и сад",
  other: "Другое"
};

/** Человекочитаемая подпись категории OLX; неизвестные значения показываем как есть. */
export function categoryLabel(key: string | null | undefined): string {
  if (!key) return "Другое";
  return CATEGORY_LABEL[key] ?? key;
}
