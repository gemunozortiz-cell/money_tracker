/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Live market prices of custom assets (stocks/ETFs), kept OUT of the synced
 * portfolio. They change every minute during market hours; storing them in the
 * portfolio used to re-upload the whole portfolio each time, which is what let
 * a stale device overwrite the other one.
 *
 * - Live prices live only on this device (memory + localStorage, "last known").
 * - The portfolio still carries `livePriceMxn/livePriceUsd` on each asset, but
 *   only as the price at creation / last migration: a fallback shown until a
 *   live or last-known price exists on this device.
 */

import type { PortfolioState } from "./portfolioState";

export const LIVE_PRICES_STORAGE_KEY = "live_prices_v1";

export type LivePrices = Record<string, { mxn: number; usd: number }>;

const isValid = (p: any) =>
  p && typeof p.mxn === "number" && typeof p.usd === "number" && isFinite(p.mxn) && isFinite(p.usd);

export function loadLivePrices(): LivePrices {
  try {
    const raw = localStorage.getItem(LIVE_PRICES_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    const out: LivePrices = {};
    for (const [sym, p] of Object.entries(parsed || {})) if (isValid(p)) out[sym] = p as any;
    return out;
  } catch {
    return {};
  }
}

export function saveLivePrices(prices: LivePrices) {
  try {
    localStorage.setItem(LIVE_PRICES_STORAGE_KEY, JSON.stringify(prices));
  } catch {
    // storage full / private mode: live prices are re-fetched anyway
  }
}

/** Merge a fresh batch into the current prices. Returns `prev` itself when nothing changed. */
export function mergeLivePrices(prev: LivePrices, incoming: LivePrices): LivePrices {
  let changed = false;
  const next: LivePrices = { ...prev };
  for (const [sym, p] of Object.entries(incoming)) {
    if (!isValid(p)) continue;
    const cur = prev[sym];
    if (!cur || cur.mxn !== p.mxn || cur.usd !== p.usd) {
      next[sym] = { mxn: p.mxn, usd: p.usd };
      changed = true;
    }
  }
  return changed ? next : prev;
}

/** The portfolio as the UI should see it: each asset priced with the live/last-known price if any. */
export function applyLivePrices(state: PortfolioState, prices: LivePrices): PortfolioState {
  const assets = state.customAssets;
  if (!assets || assets.length === 0) return state;
  let changed = false;
  const priced = assets.map(a => {
    const p = prices[a.symbol];
    if (!p || (p.mxn === a.livePriceMxn && p.usd === a.livePriceUsd)) return a;
    changed = true;
    return { ...a, livePriceMxn: p.mxn, livePriceUsd: p.usd };
  });
  return changed ? { ...state, customAssets: priced } : state;
}
