import { describe, it, expect, beforeEach } from "vitest";
import { applyLivePrices, loadLivePrices, mergeLivePrices, LIVE_PRICES_STORAGE_KEY } from "./livePrices";
import { EMPTY_STATE } from "./portfolioState";

const asset = (symbol: string, mxn: number) => ({ id: symbol, name: symbol, symbol, type: "ETF", livePriceMxn: mxn, livePriceUsd: mxn / 20 });

describe("livePrices", () => {
  beforeEach(() => localStorage.clear());

  it("applyLivePrices pone el precio vivo solo a los activos que lo tienen y no toca nada más", () => {
    const s = { ...EMPTY_STATE, customAssets: [asset("VOO", 100), asset("AAPL", 50)] };
    const out = applyLivePrices(s, { VOO: { mxn: 120, usd: 6 } });
    expect(out.customAssets!.map(a => a.livePriceMxn)).toEqual([120, 50]);
    expect(out.customAssets![1]).toBe(s.customAssets[1]);
    expect(s.customAssets[0].livePriceMxn).toBe(100); // input not mutated
  });

  it("applyLivePrices devuelve el mismo objeto si nada cambia", () => {
    const s = { ...EMPTY_STATE, customAssets: [asset("VOO", 100)] };
    expect(applyLivePrices(s, {})).toBe(s);
    expect(applyLivePrices(s, { VOO: { mxn: 100, usd: 5 } })).toBe(s);
  });

  it("mergeLivePrices devuelve el mismo objeto si nada cambia e ignora valores inválidos", () => {
    const prev = { VOO: { mxn: 1, usd: 2 } };
    expect(mergeLivePrices(prev, { VOO: { mxn: 1, usd: 2 } })).toBe(prev);
    expect(mergeLivePrices(prev, { X: { mxn: NaN, usd: 1 } as any })).toBe(prev);
    expect(mergeLivePrices(prev, { AAPL: { mxn: 3, usd: 4 } })).toEqual({ VOO: { mxn: 1, usd: 2 }, AAPL: { mxn: 3, usd: 4 } });
  });

  it("loadLivePrices tolera basura en el almacenamiento", () => {
    localStorage.setItem(LIVE_PRICES_STORAGE_KEY, "{no es json");
    expect(loadLivePrices()).toEqual({});
    localStorage.setItem(LIVE_PRICES_STORAGE_KEY, JSON.stringify({ VOO: { mxn: 1, usd: 2 }, MALO: { mxn: "x" } }));
    expect(loadLivePrices()).toEqual({ VOO: { mxn: 1, usd: 2 } });
  });
});
