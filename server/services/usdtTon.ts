/**
 * USDT в сети TON: запрос событий кошелька через TON API и защитный разбор
 * JettonTransfer. Сетевой стек передаётся снаружи (в тестах — подмена fetch),
 * ключ TON API необязателен.
 */
import { USDT_TON_MASTER_RAW, normalizeTonAddress, tonAddressToRaw } from "../../shared/tonAddress";

export const TON_API_BASE_URL = "https://tonapi.io/v2";
export const USDT_TON_EVENTS_LIMIT = 10;
export const USDT_TON_FETCH_TIMEOUT_MS = 10_000;

/** Ошибка сети/ответа TON API (маршрут отдаёт её как 502). */
export class UsdtTonApiError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsdtTonApiError";
  }
}

export interface UsdtTonTransfer {
  eventId: string;
  /** Время события в секундах Unix (как отдаёт TON API). */
  timestamp: number;
  senderAddress: string | null;
  recipientAddress: string | null;
  jettonMaster: string;
  jettonDecimals: number;
  amountMicro: bigint;
  amountRaw: string;
  comment: string | null;
  txHash: string | null;
  lt: string | null;
}

export interface UsdtTonFetchOptions {
  fetchImpl?: typeof fetch;
  apiKey?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** База API (в тестах можно подменить); по умолчанию https://tonapi.io/v2. */
  baseUrl?: string;
}

function cleanString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function parseMicroAmount(value: unknown): bigint | null {
  if (typeof value === "bigint") return value >= 0n ? value : null;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === "string" && /^\d{1,80}$/.test(value.trim())) return BigInt(value.trim());
  return null;
}

/**
 * Разбирает ответ TON API `/accounts/{address}/events` в список переводов jetton.
 * Битые/чужие действия пропускаются, исключений нет.
 */
export function parseTonApiEvents(payload: unknown): UsdtTonTransfer[] {
  if (!payload || typeof payload !== "object") return [];
  const events = (payload as { events?: unknown }).events;
  if (!Array.isArray(events)) return [];
  const out: UsdtTonTransfer[] = [];
  for (const event of events) {
    if (!event || typeof event !== "object") continue;
    const ev = event as Record<string, unknown>;
    const eventId = cleanString(ev.event_id);
    const timestamp = Number(ev.timestamp);
    if (!eventId || !Number.isFinite(timestamp) || timestamp <= 0) continue;
    const actions = Array.isArray(ev.actions) ? ev.actions : [];
    const baseTransactions = Array.isArray(ev.base_transactions) ? ev.base_transactions : [];
    const baseTx =
      baseTransactions[0] && typeof baseTransactions[0] === "object"
        ? (baseTransactions[0] as Record<string, unknown>)
        : undefined;
    const txHash = cleanString(baseTx?.hash);
    const lt = baseTx?.lt != null ? String(baseTx.lt) : null;
    for (const action of actions) {
      if (!action || typeof action !== "object") continue;
      const a = action as Record<string, unknown>;
      if (a.type !== "JettonTransfer" || a.status !== "ok") continue;
      const jt = a.JettonTransfer;
      if (!jt || typeof jt !== "object") continue;
      const tr = jt as Record<string, unknown>;
      const amountMicro = parseMicroAmount(tr.amount);
      if (amountMicro === null || amountMicro <= 0n) continue;
      const senderAddress = tonAddressToRaw((tr.sender as { address?: unknown } | undefined)?.address);
      const recipientAddress = tonAddressToRaw((tr.recipient as { address?: unknown } | undefined)?.address);
      if (!recipientAddress) continue;
      const jetton =
        tr.jetton && typeof tr.jetton === "object" ? (tr.jetton as Record<string, unknown>) : {};
      const jettonMaster = tonAddressToRaw(jetton.address) ?? "";
      const decimalsNumber = Number(jetton.decimals);
      const jettonDecimals = Number.isInteger(decimalsNumber) && decimalsNumber >= 0 ? decimalsNumber : -1;
      out.push({
        eventId,
        timestamp,
        senderAddress,
        recipientAddress,
        jettonMaster,
        jettonDecimals,
        amountMicro,
        amountRaw: amountMicro.toString(),
        comment: cleanString(tr.comment),
        txHash,
        lt
      });
    }
  }
  return out;
}

/** Запрос последних событий кошелька TON API; сетевые ошибки → UsdtTonApiError. */
export async function fetchUsdtTonTransfers(
  walletAddress: string,
  opts: UsdtTonFetchOptions = {}
): Promise<UsdtTonTransfer[]> {
  const friendly = normalizeTonAddress(walletAddress);
  if (!friendly) throw new UsdtTonApiError("Некорректный TON-адрес получателя USDT");
  const fetchImpl = opts.fetchImpl ?? fetch;
  const baseUrl = (opts.baseUrl ?? TON_API_BASE_URL).replace(/\/+$/, "");
  const url = `${baseUrl}/accounts/${encodeURIComponent(friendly)}/events?limit=${USDT_TON_EVENTS_LIMIT}`;
  const controller = new AbortController();
  const timeoutMs =
    typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : USDT_TON_FETCH_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onAbort = () => controller.abort();
  if (opts.signal) {
    if (opts.signal.aborted) controller.abort();
    else opts.signal.addEventListener("abort", onAbort, { once: true });
  }
  if (!controller.signal.aborted) {
    timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
  }
  const apiKey = opts.apiKey?.trim();
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {})
      },
      signal: controller.signal
    });
    if (!res.ok) throw new UsdtTonApiError(`TON API ответил HTTP ${res.status}`);
    const data = (await res.json()) as unknown;
    return parseTonApiEvents(data);
  } catch (err) {
    if (err instanceof UsdtTonApiError) throw err;
    if (opts.signal?.aborted) throw new UsdtTonApiError("Проверка оплаты USDT отменена");
    if (controller.signal.aborted) throw new UsdtTonApiError("TON API не ответил вовремя");
    const message = err instanceof Error ? err.message : String(err);
    throw new UsdtTonApiError(`Не удалось проверить оплату в сети TON: ${message}`);
  } finally {
    if (timer) clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }
}

/** Ссылка на транзакцию в Tonviewer (по хешу базовой транзакции или event_id). */
export function tonviewerTxUrl(transfer: Pick<UsdtTonTransfer, "eventId" | "txHash">): string | null {
  const target = transfer.txHash || transfer.eventId;
  if (!target) return null;
  return `https://tonviewer.com/transaction/${encodeURIComponent(target)}`;
}

export { USDT_TON_MASTER_RAW };
