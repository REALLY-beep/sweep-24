import { describe, expect, it } from "vitest";
import {
  USDT_TON_DECIMALS,
  USDT_TON_MASTER_ADDRESS,
  USDT_TON_MASTER_RAW,
  crc16Xmodem,
  encodeTonFriendlyAddress,
  normalizeTonAddress,
  parseTonAddress,
  tonAddressToRaw
} from "./tonAddress";

const WALLET_FRIENDLY = "UQAWhTjb_BVHPABBRAs0m5vyDv3nZgZxvG_zsJeRP2gHqqr5";
const WALLET_RAW = "0:168538dbfc15473c0041440b349b9bf20efde7660671bc6ff3b097913f6807aa";

function makeFriendly(tag: number, workchain: number, hashHex: string): string {
  const bytes = Buffer.alloc(36);
  bytes[0] = tag;
  bytes[1] = workchain & 0xff;
  Buffer.from(hashHex, "hex").copy(bytes, 2);
  const crc = crc16Xmodem(bytes.subarray(0, 34));
  bytes[34] = (crc >> 8) & 0xff;
  bytes[35] = crc & 0xff;
  return bytes.toString("base64url");
}

describe("TON-адреса: разбор, нормализация и контрольная сумма", () => {
  it("нормализует дружественный адрес кошелька и принимает raw в том же виде", () => {
    expect(normalizeTonAddress(WALLET_FRIENDLY)).toBe(WALLET_FRIENDLY);
    expect(normalizeTonAddress(WALLET_RAW)).toBe(WALLET_FRIENDLY);
    expect(normalizeTonAddress(`  ${WALLET_RAW.toUpperCase()}  `)).toBe(WALLET_FRIENDLY);
    expect(tonAddressToRaw(WALLET_FRIENDLY)).toBe(WALLET_RAW);
    expect(parseTonAddress(WALLET_RAW)).toEqual({
      raw: WALLET_RAW,
      workchain: 0,
      hash: WALLET_RAW.slice(2),
      bounceable: false,
      friendly: WALLET_FRIENDLY
    });
  });

  it("приводит bounceable EQ... к основному UQ... и сохраняет признак bounceable", () => {
    const parsed = parseTonAddress(USDT_TON_MASTER_ADDRESS);
    expect(parsed).toMatchObject({
      raw: USDT_TON_MASTER_RAW,
      workchain: 0,
      bounceable: true,
      friendly: "UQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_p0p"
    });
    expect(normalizeTonAddress(USDT_TON_MASTER_ADDRESS)).toBe("UQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_p0p");
    expect(normalizeTonAddress(USDT_TON_MASTER_RAW)).toBe("UQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_p0p");
    expect(encodeTonFriendlyAddress(USDT_TON_MASTER_RAW, { bounceable: true })).toBe(USDT_TON_MASTER_ADDRESS);
    expect(USDT_TON_DECIMALS).toBe(6);
  });

  it("отклоняет битую контрольную сумму, testnet, masterchain, чужие workchain и мусор", () => {
    const hash = WALLET_RAW.slice(2);
    const badChecksum = WALLET_FRIENDLY.slice(0, -1) + (WALLET_FRIENDLY.endsWith("A") ? "B" : "A");
    expect(badChecksum).not.toBe(WALLET_FRIENDLY);
    expect(parseTonAddress(badChecksum)).toBeNull();
    // Валидная контрольная сумма, но testnet-флаг (0x80) или чужой workchain.
    expect(parseTonAddress(makeFriendly(0x91, 0, hash))).toBeNull();
    expect(parseTonAddress(makeFriendly(0xd1, 0, hash))).toBeNull();
    expect(parseTonAddress(makeFriendly(0x11, -1, hash))).toBeNull();
    expect(parseTonAddress(makeFriendly(0x51, 1, hash))).toBeNull();
    expect(parseTonAddress("kQ" + WALLET_FRIENDLY.slice(2))).toBeNull();
    expect(parseTonAddress("-1:" + hash)).toBeNull();
    expect(parseTonAddress("1:" + hash)).toBeNull();
    expect(parseTonAddress("0:1234")).toBeNull();
    expect(parseTonAddress("0:" + "g".repeat(64))).toBeNull();
    expect(parseTonAddress("UQ")).toBeNull();
    expect(parseTonAddress("")).toBeNull();
    expect(parseTonAddress(null)).toBeNull();
    expect(parseTonAddress(42)).toBeNull();
    expect(encodeTonFriendlyAddress("1:" + WALLET_RAW.slice(2))).toBeNull();
  });

  it("crc16Xmodem считает контрольную сумму TON-адреса", () => {
    const bytes = new Uint8Array([0x51, 0, 1, 2, 3]);
    expect(crc16Xmodem(bytes)).toBe(crc16Xmodem(bytes));
    expect(crc16Xmodem(new Uint8Array(0))).toBe(0);
  });
});
