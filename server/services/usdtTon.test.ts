import { describe, expect, it, vi } from "vitest";
import { USDT_TON_MASTER_RAW, encodeTonFriendlyAddress } from "../../shared/tonAddress";
import {
  TON_API_BASE_URL,
  USDT_TON_FETCH_TIMEOUT_MS,
  UsdtTonApiError,
  fetchUsdtTonTransfers,
  parseTonApiEvents,
  tonviewerTxUrl
} from "./usdtTon";

const NOW = 1_800_000_000_000;
const WALLET_RAW = "0:168538dbfc15473c0041440b349b9bf20efde7660671bc6ff3b097913f6807aa";
const WALLET_FRIENDLY = encodeTonFriendlyAddress(WALLET_RAW) as string;
const SENDER_RAW = "0:" + "4".repeat(64);
const SENDER_FRIENDLY = encodeTonFriendlyAddress(SENDER_RAW) as string;
const MASTER_FRIENDLY = "EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs";
const TX_HASH = "f".repeat(64);

function validEvent(overrides: Record<string, unknown> = {}) {
  return {
    event_id: "evt-1",
    timestamp: Math.floor(NOW / 1000),
    actions: [
      {
        type: "JettonTransfer",
        status: "ok",
        JettonTransfer: {
          sender: { address: SENDER_FRIENDLY },
          recipient: { address: WALLET_FRIENDLY },
          amount: "10010000",
          jetton: { address: MASTER_FRIENDLY, decimals: "6", symbol: "USDT" },
          comment: "  sw24-usdt-abc  "
        }
      }
    ],
    base_transactions: [{ hash: TX_HASH, lt: 987654321 }],
    ...overrides
  };
}

describe("usdtTon: parseTonApiEvents", () => {
  it("разбирает валидный JettonTransfer в raw-адреса и micro-единицы", () => {
    const parsed = parseTonApiEvents({ events: [validEvent()] });
    expect(parsed).toEqual([
      {
        eventId: "evt-1",
        timestamp: Math.floor(NOW / 1000),
        senderAddress: SENDER_RAW,
        recipientAddress: WALLET_RAW,
        jettonMaster: USDT_TON_MASTER_RAW,
        jettonDecimals: 6,
        amountMicro: 10010000n,
        amountRaw: "10010000",
        comment: "sw24-usdt-abc",
        txHash: TX_HASH,
        lt: "987654321"
      }
    ]);
  });

  it("принимает raw-адреса, числовую сумму и пустой комментарий; отсутствие base_transactions допустимо", () => {
    const event = validEvent({
      actions: [
        {
          type: "JettonTransfer",
          status: "ok",
          JettonTransfer: {
            sender: { address: SENDER_RAW },
            recipient: { address: WALLET_RAW },
            amount: 2500000,
            jetton: { address: USDT_TON_MASTER_RAW, decimals: 6 },
            comment: "   "
          }
        }
      ],
      base_transactions: undefined
    });
    expect(parseTonApiEvents({ events: [event] })).toEqual([
      {
        eventId: "evt-1",
        timestamp: Math.floor(NOW / 1000),
        senderAddress: SENDER_RAW,
        recipientAddress: WALLET_RAW,
        jettonMaster: USDT_TON_MASTER_RAW,
        jettonDecimals: 6,
        amountMicro: 2500000n,
        amountRaw: "2500000",
        comment: null,
        txHash: null,
        lt: null
      }
    ]);
  });

  it("пропускает битые события, чужие действия, неверные суммы и адреса без исключений", () => {
    const base = validEvent();
    const actions = (base.actions[0] as { JettonTransfer: Record<string, unknown> }).JettonTransfer;
    const withAction = (action: unknown, rest: Record<string, unknown> = {}) =>
      validEvent({ actions: [action], ...rest });
    const goodAction = (jtOverrides: Record<string, unknown> = {}, actionOverrides: Record<string, unknown> = {}) => ({
      ...(base.actions[0] as Record<string, unknown>),
      ...actionOverrides,
      JettonTransfer: { ...actions, ...jtOverrides }
    });

    const payload = {
      events: [
        null,
        "строка",
        validEvent({ event_id: "" }),
        validEvent({ event_id: 123 }),
        validEvent({ timestamp: 0 }),
        validEvent({ timestamp: "abc" }),
        validEvent({ actions: "not-array" }),
        validEvent({ actions: [null, { type: "Transfer", status: "ok" }, { type: "JettonTransfer", status: "failed", JettonTransfer: actions }] }),
        withAction(goodAction({ amount: "0" })),
        withAction(goodAction({ amount: "-5" })),
        withAction(goodAction({ amount: "1.5" })),
        withAction(goodAction({ amount: Number.MAX_SAFE_INTEGER + 2 })),
        withAction(goodAction({ recipient: { address: "bad-address" } })),
        withAction(goodAction({}, { status: "error" })),
        withAction(null),
        // Валидное действие среди мусора всё равно разбирается.
        withAction(goodAction({ amount: "5000000", comment: null }, {}), { event_id: "evt-ok", timestamp: 1700000000 }),
        // Адреса sender/recipient и jetton могут отсутствовать — strict-парсер не падает.
        validEvent({
          event_id: "evt-minimal",
          timestamp: 1700000001,
          base_transactions: undefined,
          actions: [
            {
              type: "JettonTransfer",
              status: "ok",
              JettonTransfer: { recipient: { address: WALLET_FRIENDLY }, amount: "1" }
            }
          ]
        })
      ]
    };
    const parsed = parseTonApiEvents(payload);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({
      eventId: "evt-ok",
      timestamp: 1700000000,
      amountMicro: 5000000n,
      amountRaw: "5000000",
      comment: null
    });
    expect(parsed[1]).toEqual({
      eventId: "evt-minimal",
      timestamp: 1700000001,
      senderAddress: null,
      recipientAddress: WALLET_RAW,
      jettonMaster: "",
      jettonDecimals: -1,
      amountMicro: 1n,
      amountRaw: "1",
      comment: null,
      txHash: null,
      lt: null
    });
  });

  it("возвращает пустой список для null, не-объекта, отсутствующего events и не-массива", () => {
    expect(parseTonApiEvents(null)).toEqual([]);
    expect(parseTonApiEvents(undefined)).toEqual([]);
    expect(parseTonApiEvents("events")).toEqual([]);
    expect(parseTonApiEvents({})).toEqual([]);
    expect(parseTonApiEvents({ events: {} })).toEqual([]);
    expect(parseTonApiEvents({ events: [] })).toEqual([]);
  });
});

describe("usdtTon: fetchUsdtTonTransfers", () => {
  it("отклоняет некорректный адрес без сетевого запроса", async () => {
    const fetchMock = vi.fn();
    await expect(
      fetchUsdtTonTransfers("not-a-wallet", { fetchImpl: fetchMock as unknown as typeof fetch })
    ).rejects.toThrow(new UsdtTonApiError("Некорректный TON-адрес получателя USDT"));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("запрашивает /accounts/{friendly}/events?limit=10 с Bearer-ключом и разбирает ответ", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ events: [validEvent()] }), { status: 200 }));
    const parsed = await fetchUsdtTonTransfers(WALLET_RAW, {
      fetchImpl: fetchMock as unknown as typeof fetch,
      apiKey: "  secret-key  ",
      baseUrl: "https://ton.test/v2/"
    });
    expect(parsed).toHaveLength(1);
    expect(parsed[0].eventId).toBe("evt-1");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`https://ton.test/v2/accounts/${encodeURIComponent(WALLET_FRIENDLY)}/events?limit=10`);
    expect(init).toMatchObject({
      method: "GET",
      headers: { Accept: "application/json", Authorization: "Bearer secret-key" }
    });
    expect(init.signal).toBeInstanceOf(AbortSignal);

    // Без ключа заголовок Authorization не появляется, базовый URL по умолчанию — tonapi.io/v2.
    const noKey = vi.fn(async () => new Response(JSON.stringify({ events: [] }), { status: 200 }));
    await fetchUsdtTonTransfers(WALLET_FRIENDLY, { fetchImpl: noKey as unknown as typeof fetch });
    const [defaultUrl, defaultInit] = noKey.mock.calls[0] as unknown as [string, RequestInit];
    expect(defaultUrl).toBe(`${TON_API_BASE_URL}/accounts/${encodeURIComponent(WALLET_FRIENDLY)}/events?limit=10`);
    expect((defaultInit.headers as Record<string, string>).Authorization).toBeUndefined();
    expect(USDT_TON_FETCH_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it("преобразует HTTP-ошибку и сетевой сбой в UsdtTonApiError", async () => {
    const http = vi.fn(async () => new Response("fail", { status: 503 }));
    await expect(
      fetchUsdtTonTransfers(WALLET_FRIENDLY, { fetchImpl: http as unknown as typeof fetch })
    ).rejects.toThrow(new UsdtTonApiError("TON API ответил HTTP 503"));

    const network = vi.fn(async () => {
      throw new Error("ECONNRESET");
    });
    await expect(
      fetchUsdtTonTransfers(WALLET_FRIENDLY, { fetchImpl: network as unknown as typeof fetch })
    ).rejects.toMatchObject({
      name: "UsdtTonApiError",
      message: "Не удалось проверить оплату в сети TON: ECONNRESET"
    });
  });

  it("отменяется внешним AbortSignal и по таймауту", async () => {
    const pendingFetch = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          const onAbort = () => reject(new Error("aborted"));
          if (signal?.aborted) onAbort();
          else signal?.addEventListener("abort", onAbort, { once: true });
        })
    );

    const external = new AbortController();
    const bySignal = fetchUsdtTonTransfers(WALLET_FRIENDLY, {
      fetchImpl: pendingFetch as unknown as typeof fetch,
      signal: external.signal
    });
    external.abort();
    await expect(bySignal).rejects.toThrow(new UsdtTonApiError("Проверка оплаты USDT отменена"));

    const byTimeout = await fetchUsdtTonTransfers(WALLET_FRIENDLY, {
      fetchImpl: pendingFetch as unknown as typeof fetch,
      timeoutMs: 15
    }).catch((err: unknown) => err);
    expect(byTimeout).toBeInstanceOf(UsdtTonApiError);
    expect((byTimeout as Error).message).toBe("TON API не ответил вовремя");

    // Уже отменённый сигнал не делает повторный запрос успешным.
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      fetchUsdtTonTransfers(WALLET_FRIENDLY, {
        fetchImpl: pendingFetch as unknown as typeof fetch,
        signal: preAborted.signal
      })
    ).rejects.toBeInstanceOf(UsdtTonApiError);
  });
});

describe("usdtTon: tonviewerTxUrl", () => {
  it("строит ссылку на транзакцию по хешу, иначе по event_id, и null без обоих", () => {
    expect(tonviewerTxUrl({ txHash: "abc/123", eventId: "evt-1" })).toBe(
      "https://tonviewer.com/transaction/abc%2F123"
    );
    expect(tonviewerTxUrl({ txHash: null, eventId: "evt 1" })).toBe(
      "https://tonviewer.com/transaction/evt%201"
    );
    expect(tonviewerTxUrl({ txHash: "", eventId: "" })).toBeNull();
  });
});
