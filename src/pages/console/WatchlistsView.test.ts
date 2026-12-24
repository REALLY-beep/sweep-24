import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { AlertDTO } from "../../../shared/types";
import { AlertRow } from "./WatchlistsView";

const NOW = 1_800_000_000_000;

function alert(overrides: { price?: number; previousPrice?: number | null } = {}): AlertDTO {
  return {
    id: 1,
    listingId: "lot-1",
    watchlistId: 1,
    watchlistQuery: "iphone 13",
    watchlistName: "iPhone 13",
    createdAt: NOW - 60_000,
    listing: {
      id: "lot-1",
      title: "iPhone 13 128GB",
      price: overrides.price ?? 150_000,
      previousPrice: overrides.previousPrice === undefined ? 200_000 : overrides.previousPrice,
      priceChangedAt: NOW - 10_000,
      verdict: "deal",
      discountPct: 25
    } as AlertDTO["listing"]
  };
}

function render(value: AlertDTO): string {
  return renderToStaticMarkup(createElement(AlertRow, {
    alert: value,
    now: NOW,
    onOpen: () => undefined
  })).replace(/\u00a0/g, " ");
}

describe("WatchlistsView: журнал совпадений", () => {
  it("показывает старую цену, процент снижения и текущую цену", () => {
    const html = render(alert());
    expect(html).toContain("iPhone 13 128GB");
    expect(html).toContain("«iPhone 13»");
    expect(html).toContain("<s>200 000 ₸</s>");
    expect(html).toContain("−25.0%");
    expect(html).toContain("150 000 ₸");
    expect(html).toContain("1 мин назад");
  });

  it("не показывает старую цену, если цена не снижалась", () => {
    const unchanged = render(alert({ previousPrice: 150_000 }));
    expect(unchanged).toContain("150 000 ₸");
    expect(unchanged).not.toContain("<s>");
    expect(unchanged).not.toContain("−0.0%");

    const noPrevious = render(alert({ previousPrice: null }));
    expect(noPrevious).toContain("150 000 ₸");
    expect(noPrevious).not.toContain("<s>");
  });
});
