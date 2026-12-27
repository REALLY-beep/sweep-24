import { describe, expect, it } from "vitest";
import { USDT_TON_MASTER_ADDRESS } from "./tonAddress";
import { buildUsdtWalletLinks, usdtAmountToMicro } from "./usdtLinks";

const WALLET = "UQAWhTjb_BVHPABBRAs0m5vyDv3nZgZxvG_zsJeRP2gHqqr5";
const WALLET_RAW = "0:168538dbfc15473c0041440b349b9bf20efde7660671bc6ff3b097913f6807aa";

describe("Ссылки кошельков для оплаты USDT (TON)", () => {
  it("переводит сумму USDT в микроединицы с 6 знаками", () => {
    expect(usdtAmountToMicro(10.01)).toBe("10010000");
    expect(usdtAmountToMicro(10)).toBe("10000000");
    expect(usdtAmountToMicro(0.01)).toBe("10000");
    expect(usdtAmountToMicro(1.234567)).toBe("1234567");
    expect(usdtAmountToMicro(0)).toBeNull();
    expect(usdtAmountToMicro(-1)).toBeNull();
    expect(usdtAmountToMicro(Number.NaN)).toBeNull();
    expect(usdtAmountToMicro(Number.POSITIVE_INFINITY)).toBeNull();
  });

  it("собирает HTTPS-ссылки Tonkeeper, MyTonWallet и Tonhub с адресом, jetton, суммой и memo", () => {
    const links = buildUsdtWalletLinks({
      address: WALLET_RAW,
      amount: 10.01,
      memo: "sw24-usdt-abc123"
    });
    expect(links.map((link) => [link.id, link.label])).toEqual([
      ["tonkeeper", "Tonkeeper"],
      ["mytonwallet", "MyTonWallet"],
      ["tonhub", "Tonhub"]
    ]);
    const bases = {
      tonkeeper: "https://app.tonkeeper.com/transfer/",
      mytonwallet: "https://my.tt/transfer/",
      tonhub: "https://tonhub.com/transfer/"
    };
    for (const link of links) {
      expect(link.url.startsWith(bases[link.id])).toBe(true);
      const parsed = new URL(link.url);
      expect(parsed.protocol).toBe("https:");
      expect(parsed.pathname).toBe(`/transfer/${WALLET}`);
      expect(parsed.searchParams.get("amount")).toBe("10010000");
      expect(parsed.searchParams.get("jetton")).toBe(USDT_TON_MASTER_ADDRESS);
      expect(parsed.searchParams.get("text")).toBe("sw24-usdt-abc123");
    }
  });

  it("не создаёт ссылки для невалидного адреса, суммы или пустого memo", () => {
    expect(buildUsdtWalletLinks({ address: "bad", amount: 10, memo: "sw24-usdt-1" })).toEqual([]);
    expect(buildUsdtWalletLinks({ address: WALLET, amount: 0, memo: "sw24-usdt-1" })).toEqual([]);
    expect(buildUsdtWalletLinks({ address: WALLET, amount: 10, memo: "  " })).toEqual([]);
  });
});
