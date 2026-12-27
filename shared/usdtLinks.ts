/**
 * Ссылки на перевод USDT (TON) для кошельков (общий чистый модуль без Node.js).
 *
 * Telegram URL-кнопки принимают только http/https/tg://, поэтому вместо `ton://`
 * используются HTTPS-ссылки кошельков: они открывают приложение (или веб-версию)
 * с уже подставленными получателем, токеном, точной суммой и комментарием-memo.
 */

import {
  USDT_TON_DECIMALS,
  USDT_TON_MASTER_ADDRESS,
  normalizeTonAddress
} from "./tonAddress";

export type UsdtWalletId = "tonkeeper" | "mytonwallet" | "tonhub";

export interface UsdtWalletLink {
  id: UsdtWalletId;
  label: string;
  url: string;
}

const WALLETS: readonly { id: UsdtWalletId; label: string; base: string }[] = [
  { id: "tonkeeper", label: "Tonkeeper", base: "https://app.tonkeeper.com/transfer/" },
  { id: "mytonwallet", label: "MyTonWallet", base: "https://my.tt/transfer/" },
  { id: "tonhub", label: "Tonhub", base: "https://tonhub.com/transfer/" }
];

/** Переводит сумму USDT в микроединицы (6 знаков) или возвращает null. */
export function usdtAmountToMicro(amount: number): string | null {
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const micro = Math.round(amount * 10 ** USDT_TON_DECIMALS);
  if (!Number.isSafeInteger(micro) || micro <= 0) return null;
  return String(micro);
}

/** Собирает HTTPS deep links кошельков для счёта USDT (TON). */
export function buildUsdtWalletLinks(input: {
  address: string;
  amount: number;
  memo: string;
}): UsdtWalletLink[] {
  const address = normalizeTonAddress(input.address);
  const amount = usdtAmountToMicro(input.amount);
  const memo = input.memo.trim();
  if (!address || !amount || !memo) return [];
  const query =
    `amount=${amount}` +
    `&jetton=${encodeURIComponent(USDT_TON_MASTER_ADDRESS)}` +
    `&text=${encodeURIComponent(memo)}`;
  return WALLETS.map((wallet) => ({
    id: wallet.id,
    label: wallet.label,
    url: `${wallet.base}${encodeURIComponent(address)}?${query}`
  }));
}
