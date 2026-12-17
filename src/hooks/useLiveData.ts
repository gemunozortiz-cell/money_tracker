/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState, useCallback } from "react";

/**
 * Re-run `refresh` whenever the user returns to the app (tab becomes visible or
 * window regains focus). Mobile browsers suspend timers in the background and
 * the Render backend may have been asleep, so a fresh fetch on return keeps
 * prices current instead of waiting for the next interval tick.
 */
function useRefreshOnVisible(refresh: () => void) {
  useEffect(() => {
    const onVisible = () => { if (document.visibilityState === "visible") refresh(); };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", refresh);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", refresh);
    };
  }, [refresh]);
}

export interface BtcLiveData {
  priceMxn: number;
  priceUsd: number;
  isLive: boolean;
  source: string;
  loading: boolean;
}

export interface FxLiveData {
  usdMxn: number;
  isLive: boolean;
  source: string;
  loading: boolean;
}

export interface StockPrice {
  symbol: string;
  name: string;
  priceUsd: number;
  priceMxn: number;
  changePercent: number | null;
  marketState: string;
}

export interface StocksLiveData {
  prices: StockPrice[];
  isLive: boolean;
  source: string;
  loading: boolean;
}

export interface NewsItem {
  id: string;
  title: string;
  summary: string;
  link: string;
  date: string;
  source: string;
  category: string;
}

export interface NewsLiveData {
  news: NewsItem[];
  isLive: boolean;
  source: string;
  loading: boolean;
}

// ------------------------------------------------------------
// Last known market prices (this device only). When no fresh price can be
// fetched (server asleep, upstream down, offline) the app shows these, marked
// "Último conocido", instead of a made-up number.
// ------------------------------------------------------------
const MARKET_LAST_KEY = "market_last_v1";
interface MarketLast {
  btc?: { mxn: number; usd: number; at: string };
  fx?: { usdMxn: number; at: string };
}
function loadMarketLast(): MarketLast {
  try { return JSON.parse(localStorage.getItem(MARKET_LAST_KEY) || "{}") || {}; } catch { return {}; }
}
function saveMarketLast(patch: MarketLast) {
  try { localStorage.setItem(MARKET_LAST_KEY, JSON.stringify({ ...loadMarketLast(), ...patch })); } catch { /* ignore */ }
}
const newer = (a?: string, b?: string) => !b || (a !== undefined && Date.parse(a) >= Date.parse(b));
/** The service worker marks responses it served from its cache. */
export const isStaleResponse = (r: Response) => r.headers.get("X-SW-Stale") === "1";
export function lastKnownLabel(at?: string) {
  if (!at || isNaN(Date.parse(at))) return "Último conocido";
  const d = new Date(at);
  return `Último conocido (${d.toLocaleString("es-MX", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })})`;
}

// Bitcoin: poll every 30s (CoinGecko free-tier safe via backend cache).
export function useLiveBtc() {
  const [data, setData] = useState<BtcLiveData>(() => {
    const last = loadMarketLast().btc;
    return {
      priceMxn: last?.mxn ?? 0,
      priceUsd: last?.usd ?? 0,
      isLive: false,
      source: last ? lastKnownLabel(last.at) : "Sincronizando...",
      loading: true
    };
  });

  const refresh = useCallback(async () => {
    setData(prev => ({ ...prev, loading: true }));
    const fallback = () => {
      const last = loadMarketLast().btc;
      setData(prev => last
        ? { priceMxn: last.mxn, priceUsd: last.usd, isLive: false, source: lastKnownLabel(last.at), loading: false }
        : { ...prev, isLive: false, source: "Sin precio disponible", loading: false });
    };
    try {
      const r = await fetch("/api/btc-price");
      const j = await r.json();
      if (!(typeof j.price === "number" && j.price > 0 && typeof j.priceUsd === "number")) return fallback();
      const live = !!j.isLive && !isStaleResponse(r);
      const at = typeof j.timestamp === "string" ? j.timestamp : new Date().toISOString();
      const last = loadMarketLast().btc;
      // A non-live answer older than what this device already knows: keep ours.
      if (!live && last && !newer(at, last.at)) return fallback();
      saveMarketLast({ btc: { mxn: j.price, usd: j.priceUsd, at } });
      setData({
        priceMxn: j.price,
        priceUsd: j.priceUsd,
        isLive: live,
        source: live ? (j.source === "coingecko" ? "CoinGecko" : "Yahoo Finance") : lastKnownLabel(at),
        loading: false
      });
    } catch {
      fallback();
    }
  }, []);

  useEffect(() => {
    refresh();
    const id = setInterval(refresh, 30_000);
    return () => clearInterval(id);
  }, [refresh]);
  useRefreshOnVisible(refresh);

  return { ...data, refresh };
}

// USD/MXN: poll every 5 min (rate doesn't change second-by-second).
export function useLiveFx() {
  const [data, setData] = useState<FxLiveData>(() => {
    const last = loadMarketLast().fx;
    return {
      usdMxn: last?.usdMxn ?? 0,
      isLive: false,
      source: last ? lastKnownLabel(last.at) : "Sincronizando...",
      loading: true
    };
  });

  const refresh = useCallback(async () => {
    setData(prev => ({ ...prev, loading: true }));
    const fallback = () => {
      const last = loadMarketLast().fx;
      setData(prev => last
        ? { usdMxn: last.usdMxn, isLive: false, source: lastKnownLabel(last.at), loading: false }
        : { ...prev, isLive: false, source: "Sin tipo de cambio disponible", loading: false });
    };
    try {
      const r = await fetch("/api/fx-rate");
      const j = await r.json();
      if (!(typeof j.usdMxn === "number" && j.usdMxn > 0)) return fallback();
      const live = !!j.isLive && !isStaleResponse(r);
      const at = typeof j.timestamp === "string" ? j.timestamp : new Date().toISOString();
      const last = loadMarketLast().fx;
      if (!live && last && !newer(at, last.at)) return fallback();
      saveMarketLast({ fx: { usdMxn: j.usdMxn, at } });
      setData({
        usdMxn: j.usdMxn,
        isLive: live,
        source: live ? (j.source || "desconocido") : lastKnownLabel(at),
        loading: false
      });
    } catch {
      fallback();
    }
  }, []);

  useEffect(() => {
    refresh();
    const id = setInterval(refresh, 5 * 60_000);
    return () => clearInterval(id);
  }, [refresh]);
  useRefreshOnVisible(refresh);

  return { ...data, refresh };
}

// Stocks: poll every 60s during market hours (backend already throttles).
export function useLiveStocks(symbols: string[]) {
  const key = symbols.slice().sort().join(",");
  const [data, setData] = useState<StocksLiveData>({
    prices: [],
    isLive: false,
    source: "Sincronizando...",
    loading: true
  });

  const refresh = useCallback(async () => {
    if (symbols.length === 0) {
      setData({ prices: [], isLive: false, source: "sin símbolos", loading: false });
      return;
    }
    setData(prev => ({ ...prev, loading: true }));
    try {
      const r = await fetch(`/api/stock-prices?symbols=${encodeURIComponent(key)}`);
      const j = await r.json();
      const live = !!j.isLive && !isStaleResponse(r);
      setData({
        prices: j.prices || [],
        isLive: live,
        source: live ? (j.source || "desconocido") : lastKnownLabel(j.timestamp),
        loading: false
      });
    } catch {
      setData(prev => ({ ...prev, loading: false, isLive: false }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  useEffect(() => {
    refresh();
    const id = setInterval(refresh, 60_000);
    return () => clearInterval(id);
  }, [refresh]);
  useRefreshOnVisible(refresh);

  return { ...data, refresh };
}

// Historical BTC prices (daily). Refreshes hourly.
export interface BtcHistoryPoint { date: string; priceMxn: number; }
export function useBtcHistory(days: number) {
  const [series, setSeries] = useState<BtcHistoryPoint[]>([]);
  const [loading, setLoading] = useState(true);
  const [isLive, setIsLive] = useState(false);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const r = await fetch(`/api/btc-history?days=${days}`);
      const j = await r.json();
      setSeries(j.series || []);
      setIsLive(!!j.isLive && !isStaleResponse(r));
    } catch {
      setIsLive(false);
    } finally {
      setLoading(false);
    }
  }, [days]);

  useEffect(() => {
    refresh();
    const id = setInterval(refresh, 60 * 60_000);
    return () => clearInterval(id);
  }, [refresh]);

  return { series, loading, isLive, refresh };
}

// Historical stock prices (daily). Refreshes hourly.
export interface StockHistoryPoint { date: string; priceUsd: number; }
export function useStocksHistory(symbols: string[], days: number) {
  const key = symbols.slice().sort().join(",");
  const [seriesBySymbol, setSeriesBySymbol] = useState<Record<string, StockHistoryPoint[]>>({});
  const [loading, setLoading] = useState(true);
  const [isLive, setIsLive] = useState(false);

  const refresh = useCallback(async () => {
    if (symbols.length === 0) {
      setSeriesBySymbol({});
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const r = await fetch(`/api/stock-history?symbols=${encodeURIComponent(key)}&days=${days}`);
      const j = await r.json();
      setSeriesBySymbol(j.seriesBySymbol || {});
      setIsLive(!!j.isLive && !isStaleResponse(r));
    } catch {
      setIsLive(false);
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, days]);

  useEffect(() => {
    refresh();
    const id = setInterval(refresh, 60 * 60_000);
    return () => clearInterval(id);
  }, [refresh]);

  return { seriesBySymbol, loading, isLive, refresh };
}

// News: poll every 10 min (RSS feeds don't update faster than that).
export function useLiveNews() {
  const [data, setData] = useState<NewsLiveData>({
    news: [],
    isLive: false,
    source: "Sincronizando...",
    loading: true
  });

  const refresh = useCallback(async () => {
    setData(prev => ({ ...prev, loading: true }));
    try {
      const r = await fetch("/api/news");
      const j = await r.json();
      setData({
        news: j.news || [],
        isLive: !!j.isLive && !isStaleResponse(r),
        source: j.source || "desconocido",
        loading: false
      });
    } catch {
      setData(prev => ({ ...prev, loading: false, isLive: false }));
    }
  }, []);

  useEffect(() => {
    refresh();
    const id = setInterval(refresh, 10 * 60_000);
    return () => clearInterval(id);
  }, [refresh]);
  useRefreshOnVisible(refresh);

  return { ...data, refresh };
}
