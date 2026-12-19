import { describe, expect, it } from "vitest";
import { formatDurationMs } from "./format";

describe("formatDurationMs", () => {
  it("показывает секунды, минуты, часы и дни, а для отсутствующего замера — прочерк", () => {
    expect(formatDurationMs(8400).replace(/\u00a0/g, " ")).toBe("8.4 с");
    expect(formatDurationMs(801232).replace(/\u00a0/g, " ")).toBe("13 мин 21 с");
    expect(formatDurationMs(3 * 3600_000 + 5 * 60_000).replace(/\u00a0/g, " ")).toBe("3 ч 5 мин");
    expect(formatDurationMs(2 * 24 * 3600_000 + 4 * 3600_000).replace(/\u00a0/g, " ")).toBe("2 дн 4 ч");
    expect(formatDurationMs(0).replace(/\u00a0/g, " ")).toBe("0.0 с");
    expect(formatDurationMs(null)).toBe("—");
    expect(formatDurationMs(undefined)).toBe("—");
    expect(formatDurationMs(Number.NaN)).toBe("—");
    expect(formatDurationMs(-1)).toBe("—");
  });
});
