/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import express from "express";
import path from "path";
import { createServer as createViteServer } from "vite";
import dotenv from "dotenv";
import { GoogleGenAI } from "@google/genai";
import webpush from "web-push";
import { createClient } from "@supabase/supabase-js";
import { createGuard, createIpLimiter, DAILY_LIMIT_MESSAGE, secretMatches } from "./server/guard";
import { cardReminders, reminderSlot } from "./src/lib/cardReminders";

dotenv.config();

// ============================================================
// Web Push (VAPID) setup. Keys generated once via `npx web-push generate-vapid-keys`
// and stored in env. If missing, push features are disabled gracefully.
// ============================================================
const VAPID_PUBLIC = process.env.VAPID_PUBLIC_KEY || "";
const VAPID_PRIVATE = process.env.VAPID_PRIVATE_KEY || "";
// Contact the push services may use about this server (VAPID "subject").
// Set VAPID_SUBJECT in Render, e.g. "mailto:you@example.com" or an https URL.
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || "https://money-tracker-2eil.onrender.com";
const PUSH_ENABLED = !!(VAPID_PUBLIC && VAPID_PRIVATE);
if (PUSH_ENABLED) {
  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC, VAPID_PRIVATE);
}

// Server-side Supabase client (service role) to read push subscriptions for the cron.
const SUPABASE_URL = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL || "";
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
const adminSupabase = (SUPABASE_URL && SUPABASE_SERVICE_KEY)
  ? createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY)
  : null;

// Secret that protects the cron endpoint from public abuse.
const CRON_SECRET = process.env.CRON_SECRET || "";

// ============================================================
// Sessions + daily Gemini limit (see server/guard.ts)
// Gemini and push endpoints require the user's Supabase session. The user is
// always taken from the verified token, never from the request body.
// ============================================================
const SUPABASE_ANON_KEY = process.env.VITE_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY || "";
const authClient = SUPABASE_URL && (SUPABASE_SERVICE_KEY || SUPABASE_ANON_KEY)
  ? createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY || SUPABASE_ANON_KEY, {
      auth: { persistSession: false, autoRefreshToken: false }
    })
  : null;
if (!authClient) {
  console.warn("[auth] Supabase no configurado en el servidor: Gemini y push quedan SIN exigir sesión (solo para desarrollo local).");
}
const envInt = (name: string, fallback: number) => {
  const n = parseInt(process.env[name] || "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
const guard = createGuard({
  authClient,
  adminClient: adminSupabase,
  dailyLimit: envInt("GEMINI_DAILY_LIMIT", 30),
  ownerLimit: envInt("GEMINI_DAILY_LIMIT_OWNER", 200),
  ownerEmails: (process.env.GEMINI_OWNER_EMAILS || "").split(",")
});
const requireUser = guard.requireUser;

/** Counts one Gemini call; answers 429 and returns false when today's limit is used up. */
async function takeGeminiQuota(res: express.Response): Promise<boolean> {
  const q = await guard.consumeQuota(res.locals.user ?? null);
  if (q.allowed) return true;
  res.status(429).json({ error: DAILY_LIMIT_MESSAGE, errorKind: "daily-limit", used: q.used, limit: q.limit });
  return false;
}

// Most expenses a single batch categorisation may carry (the app sends up to 20).
const MAX_BATCH_ITEMS = 50;

// ============================================================
// In-memory TTL cache shared by upstream-API endpoints.
// Protects against rate limits (CoinGecko 30/min, Yahoo, RSS hosts)
// and keeps mobile responses fast and battery-friendly.
// ============================================================
type CacheEntry = { value: any; expiresAt: number };
const cache = new Map<string, CacheEntry>();

function cacheGet(key: string): any | null {
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    cache.delete(key);
    return null;
  }
  return entry.value;
}
// Keys include user-supplied symbols, so the cache must stay bounded.
const MAX_CACHE_ENTRIES = 500;
function cacheSweep() {
  const now = Date.now();
  for (const [k, e] of cache) if (now > e.expiresAt) cache.delete(k);
}
function cacheSet(key: string, value: any, ttlMs: number) {
  cache.delete(key); // re-insert at the end (Map keeps insertion order)
  cache.set(key, { value, expiresAt: Date.now() + ttlMs });
  if (cache.size > MAX_CACHE_ENTRIES) {
    cacheSweep();
    // Still too big: drop the oldest entries.
    for (const k of cache.keys()) {
      if (cache.size <= MAX_CACHE_ENTRIES) break;
      cache.delete(k);
    }
  }
}

async function fetchWithTimeout(url: string, timeoutMs = 6000, init?: RequestInit) {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(id);
  }
}

// Per-IP rate limit for Gemini endpoints (tokens cost real money). Burst
// protection only; the real cap is the daily per-account quota.
const ipLimiter = createIpLimiter();
function geminiRateLimited(ip: string, maxPerMinute = 25): boolean {
  return ipLimiter.limited(ip, maxPerMinute);
}

// ============================================================
// Gemini client (lazy)
// ============================================================
let aiClient: any = null;
function getGeminiClient() {
  if (!aiClient) {
    const key = process.env.GEMINI_API_KEY;
    if (!key || key === "MY_GEMINI_API_KEY") {
      throw new Error("GEMINI_API_KEY is missing. AI advisor is currently in helper demonstration mode.");
    }
    aiClient = new GoogleGenAI({
      apiKey: key,
      httpOptions: { headers: { 'User-Agent': 'control-de-portafolio' } }
    });
  }
  return aiClient;
}

// Humanize the onboarding profile into a prompt block so Gemini tailors advice.
function describeUserProfile(p: any): string {
  if (!p || (!p.completedAt && !p.goal)) return "";
  const goalMap: Record<string, string> = {
    "ahorrar": "Ahorrar más", "salir-deudas": "Salir de deudas",
    "invertir": "Invertir y crecer su dinero", "organizar": "Organizar gastos", "todo": "Objetivo integral"
  };
  const riskMap: Record<string, string> = {
    "conservador": "Conservador (evita perder)", "moderado": "Moderado", "agresivo": "Agresivo (busca altos rendimientos)"
  };
  const horizonMap: Record<string, string> = {
    "corto": "Corto plazo (<1 año)", "mediano": "Mediano plazo (1-5 años)", "largo": "Largo plazo (5+ años)"
  };
  const lines: string[] = [];
  if (p.goal) {
    const goals = String(p.goal).split(",").map((g: string) => goalMap[g.trim()] || g.trim()).join(", ");
    lines.push(`  - Objetivos: ${goals}`);
  }
  if (p.ageRange) lines.push(`  - Edad: ${p.ageRange} años`);
  if (p.occupation) lines.push(`  - Ocupación: ${p.occupation}`);
  if (p.incomeRange) lines.push(`  - Ingreso mensual aprox: $${p.incomeRange} MXN`);
  if (p.currentSavingsRate) lines.push(`  - Ahorro actual: ${p.currentSavingsRate}% del ingreso`);
  if (p.potentialSavingsRate) lines.push(`  - Ahorro potencial realista: ${p.potentialSavingsRate}%`);
  if (p.riskTolerance) lines.push(`  - Tolerancia al riesgo: ${riskMap[p.riskTolerance] || p.riskTolerance}`);
  if (p.horizon) lines.push(`  - Horizonte de metas: ${horizonMap[p.horizon] || p.horizon}`);
  if (lines.length === 0) return "";
  return `\n\nPERFIL DEL USUARIO (personaliza tus consejos a esto):\n${lines.join("\n")}`;
}

// Two model ladders, because the two jobs want opposite things.
//
// REASONING — financial advice and market analysis. Quality matters more than
// latency, so we lead with the newest thinking model and let it reason. Freshly
// launched models return 503 "high demand" often, hence the ladder below it.
//
// FAST — expense categorisation. It's a trivial "pick one id" classification
// that runs on every expense, so latency and the shared free-tier quota matter
// more than reasoning power. Thinking is switched off for it (see callGemini).
const GEMINI_MODELS_REASONING = ["gemini-3.7-flash", "gemini-3.5-flash", "gemini-2.5-flash"];
const GEMINI_MODELS_FAST = ["gemini-2.5-flash", "gemini-3.5-flash"];

// Cap the reasoning. Measured on gemini-3.5-flash with the same prompt:
// unbounded = 54.7s, 2048 = 3.1s, 0 = 1.6s — and the capped answer was the most
// specific of the three. Unbounded thinking is both the slowest and no better.
const REASONING_THINKING_BUDGET = 2048;

// Tries each model in the ladder once (fast path — a 503 on the newest model
// shouldn't add seconds of retry delay before falling back). Only if the whole
// ladder is overloaded do we pause and run through it a second time.
// Non-retryable errors bubble up immediately so the client shows a precise message.
async function callGeminiResilient(opts: {
  contents: string;
  systemInstruction: string;
  models?: string[];
  /** 0 disables thinking. Defaults to REASONING_THINKING_BUDGET — never unbounded. */
  thinkingBudget?: number;
}): Promise<{ text: string; modelUsed: string }> {
  const ai = getGeminiClient();
  const models = opts.models ?? GEMINI_MODELS_REASONING;
  const thinkingBudget = opts.thinkingBudget ?? REASONING_THINKING_BUDGET;
  const errors: string[] = [];

  for (let pass = 0; pass < 2; pass++) {
    if (pass > 0) await new Promise(r => setTimeout(r, 1500));
    for (const model of models) {
      try {
        const response = await ai.models.generateContent({
          model,
          contents: opts.contents,
          config: {
            systemInstruction: opts.systemInstruction,
            thinkingConfig: { thinkingBudget }
          }
        });
        // A model can return empty text if it spent its whole budget thinking —
        // treat that like a miss so the ladder keeps going instead of showing blank.
        if (response.text && response.text.trim()) {
          return { text: response.text, modelUsed: model };
        }
        errors.push(`${model}/pass${pass + 1}: respuesta vacía`);
      } catch (err: any) {
        const msg = err?.message || String(err);
        const isRetryable = /503|429|UNAVAILABLE|overloaded|high demand|RESOURCE_EXHAUSTED/i.test(msg);
        errors.push(`${model}/pass${pass + 1}: ${msg.slice(0, 200)}`);
        if (!isRetryable) throw err;
      }
    }
  }
  const e = new Error(`Gemini saturado en todos los modelos. Detalles: ${errors.join(" | ")}`);
  (e as any).isOverloaded = true;
  throw e;
}

async function startServer() {
  const app = express();
  const PORT = Number(process.env.PORT) || 3000;

  // Render puts one proxy in front of us: trust it so req.ip is the real client
  // IP (from X-Forwarded-For) instead of the proxy's.
  app.set("trust proxy", 1);
  app.use(express.json({ limit: "256kb" }));

  // Keep the in-memory maps (IP hits, verified tokens, fallback counters) small.
  setInterval(() => {
    ipLimiter.sweep();
    guard.sweep();
    cacheSweep();
  }, 5 * 60_000).unref();

  // ============================================================
  // /api/btc-price — real CoinGecko, honest isLive flag
  // ============================================================
  app.get("/api/btc-price", async (_req, res) => {
    const cached = cacheGet("btc-price");
    if (cached) return res.json(cached);

    const remember = (payload: any) => {
      cacheSet("btc-price", payload, 30_000);
      cacheSet("btc-price-last", payload, 7 * 24 * 60 * 60_000);
      return res.json(payload);
    };
    let lastError = "upstream-failed";
    try {
      const response = await fetchWithTimeout(
        "https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=mxn,usd",
        5000
      );
      if (!response.ok) throw new Error(`CoinGecko ${response.status}`);
      const data: any = await response.json();
      if (!(data?.bitcoin?.mxn > 0)) throw new Error("Invalid CoinGecko response");
      return remember({
        price: data.bitcoin.mxn,
        priceUsd: data.bitcoin.usd,
        source: "coingecko",
        isLive: true,
        timestamp: new Date().toISOString()
      });
    } catch (error: any) {
      lastError = error?.message || lastError;
    }
    // Backup source: Yahoo (BTC-USD × USD/MXN).
    try {
      const [meta, fx] = await Promise.all([fetchYahooMeta("BTC-USD", 5000), getFx()]);
      const usd = meta?.regularMarketPrice;
      if (usd > 0 && fx?.usdMxn > 0) {
        return remember({
          price: Math.round(usd * fx.usdMxn * 100) / 100,
          priceUsd: usd,
          source: "yahoo",
          isLive: true,
          timestamp: new Date().toISOString()
        });
      }
    } catch (error: any) {
      lastError = error?.message || lastError;
    }
    const last = cacheGet("btc-price-last");
    if (last) return res.json({ ...last, source: "cache-stale", isLive: false });
    // No price at all: say so. Never invent one (the app keeps its own last known).
    return res.json({
      price: null,
      priceUsd: null,
      source: "unavailable",
      isLive: false,
      error: lastError,
      timestamp: new Date().toISOString()
    });
  });

  // ============================================================
  // USD/MXN — exchangerate.host, er-api, Yahoo as backups. No key.
  // Shared by /api/fx-rate and the stock endpoints (MXN conversion).
  // Returns the live rate, the last known one (isLive: false), or null.
  // ============================================================
  async function getFx(): Promise<{ usdMxn: number; source: string; isLive: boolean; timestamp: string } | null> {
    const cached = cacheGet("fx-rate");
    if (cached) return cached;

    const sources: Array<{ name: string; get: () => Promise<any> }> = [
      { name: "exchangerate.host", get: async () => {
        const r = await fetchWithTimeout("https://api.exchangerate.host/latest?base=USD&symbols=MXN", 5000);
        return r.ok ? (await r.json() as any)?.rates?.MXN : null;
      } },
      { name: "open-er-api", get: async () => {
        const r = await fetchWithTimeout("https://open.er-api.com/v6/latest/USD", 5000);
        return r.ok ? (await r.json() as any)?.rates?.MXN : null;
      } },
      { name: "yahoo", get: async () => (await fetchYahooMeta("MXN=X", 5000))?.regularMarketPrice },
    ];
    for (const src of sources) {
      try {
        const val = await src.get();
        if (typeof val === "number" && val > 5 && val < 100) {
          const payload = {
            usdMxn: Math.round(val * 10000) / 10000,
            source: src.name,
            isLive: true,
            timestamp: new Date().toISOString()
          };
          cacheSet("fx-rate", payload, 5 * 60_000);
          cacheSet("fx-rate-last", payload, 7 * 24 * 60 * 60_000);
          return payload;
        }
      } catch { /* try next */ }
    }
    const last = cacheGet("fx-rate-last");
    return last ? { ...last, source: "cache-stale", isLive: false } : null;
  }

  // /api/fx-rate — real USD/MXN, or the last known one flagged as not live.
  app.get("/api/fx-rate", async (_req, res) => {
    const fx = await getFx();
    if (fx) return res.json(fx);
    return res.json({ usdMxn: null, source: "unavailable", isLive: false, timestamp: new Date().toISOString() });
  });

  // ============================================================
  // /api/stock-prices?symbols=SPY,AAPL,NVDA — Yahoo Finance unofficial.
  // Returns USD and MXN (converted via cached FX).
  // ============================================================
  app.get("/api/stock-prices", async (req, res) => {
    const symbolsRaw = String(req.query.symbols || "SPY,AAPL,NVDA").toUpperCase();
    const symbols = symbolsRaw.split(",").map(s => s.trim()).filter(Boolean).slice(0, 12);
    const cacheKey = `stocks:${symbols.join(",")}`;
    const cached = cacheGet(cacheKey);
    if (cached) return res.json(cached);

    // Real USD/MXN only; without one, USD prices go out without an MXN value
    // (the app then keeps its last known MXN price instead of a made-up one).
    const fx = await getFx();
    const usdMxn: number | null = fx?.usdMxn ?? null;
    const fxLive = fx?.isLive ?? false;

    try {
      // Use the chart endpoint per symbol (still works without auth, unlike /v7/finance/quote).
      const settled = await Promise.allSettled(symbols.map(s => fetchYahooMeta(s)));
      const prices = settled.flatMap((r) => {
        if (r.status !== "fulfilled") return [];
        const meta = r.value;
        const priceUsd: number | null = meta.regularMarketPrice ?? null;
        if (priceUsd == null) return [];
        const previousClose: number | null = meta.previousClose ?? meta.chartPreviousClose ?? null;
        const changePercent = (previousClose != null && previousClose > 0)
          ? ((priceUsd - previousClose) / previousClose) * 100
          : null;
        const isMxnQuoted = String(meta.currency || "").toUpperCase() === "MXN";
        return [{
          symbol: meta.symbol,
          name: meta.longName || meta.shortName || meta.symbol,
          priceUsd: isMxnQuoted ? (usdMxn ? Math.round((priceUsd / usdMxn) * 100) / 100 : null) : priceUsd,
          priceMxn: isMxnQuoted ? priceUsd : (usdMxn ? Math.round(priceUsd * usdMxn * 100) / 100 : null),
          changePercent,
          currency: meta.currency || "USD",
          marketState: meta.marketState || "UNKNOWN"
        }];
      });

      if (prices.length === 0) throw new Error("No prices returned from upstream");

      const payload = {
        prices,
        usdMxn,
        fxIsLive: fxLive,
        source: "yahoo-chart",
        isLive: true,
        timestamp: new Date().toISOString()
      };
      const anyOpen = prices.some(p => p.marketState === "REGULAR");
      cacheSet(cacheKey, payload, anyOpen ? 60_000 : 5 * 60_000);
      cacheSet(`${cacheKey}:last`, payload, 24 * 60 * 60_000);
      return res.json(payload);
    } catch (error: any) {
      const last = cacheGet(`${cacheKey}:last`);
      if (last) return res.json({ ...last, source: "cache-stale", isLive: false });
      return res.json({
        prices: [],
        usdMxn,
        fxIsLive: fxLive,
        source: "fallback",
        isLive: false,
        error: error?.message,
        timestamp: new Date().toISOString()
      });
    }
  });

  // ============================================================
  // /api/btc-history?days=30 — daily BTC/MXN history from CoinGecko
  // ============================================================
  app.get("/api/btc-history", async (req, res) => {
    const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 365);
    const cacheKey = `btc-history:${days}`;
    const cached = cacheGet(cacheKey);
    if (cached) return res.json(cached);

    try {
      const url = `https://api.coingecko.com/api/v3/coins/bitcoin/market_chart?vs_currency=mxn&days=${days}&interval=daily`;
      const r = await fetchWithTimeout(url, 8000);
      if (!r.ok) throw new Error(`CoinGecko ${r.status}`);
      const data: any = await r.json();
      const points: { date: string; priceMxn: number }[] = (data?.prices || []).map((p: [number, number]) => ({
        date: new Date(p[0]).toISOString().split("T")[0],
        priceMxn: Math.round(p[1])
      }));
      const payload = { series: points, source: "coingecko", isLive: true, timestamp: new Date().toISOString() };
      cacheSet(cacheKey, payload, 60 * 60_000); // 1 hour
      cacheSet(`${cacheKey}:last`, payload, 24 * 60 * 60_000);
      return res.json(payload);
    } catch (error: any) {
      const last = cacheGet(`${cacheKey}:last`);
      if (last) return res.json({ ...last, source: "cache-stale", isLive: false });
      return res.json({ series: [], source: "fallback", isLive: false, error: error?.message });
    }
  });

  // ============================================================
  // Yahoo chart endpoint helper. /v8/finance/chart still works without
  // the crumb/cookie dance that broke /v7/finance/quote in 2024.
  // ============================================================
  const QUOTE_TYPE_MAP: Record<string, string> = {
    EQUITY: "Acción",
    ETF: "Índice",
    MUTUALFUND: "Fondo",
    CRYPTOCURRENCY: "Cripto",
    INDEX: "Índice",
    CURRENCY: "Divisa",
    FUTURE: "Futuro",
    OPTION: "Opción",
  };

  async function fetchYahooMeta(symbol: string, timeoutMs = 5500) {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=5d&interval=1d`;
    const r = await fetchWithTimeout(url, timeoutMs, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        "Accept": "application/json",
        "Accept-Language": "en-US,en;q=0.9",
      }
    });
    if (!r.ok) throw new Error(`Yahoo chart ${r.status}`);
    const data: any = await r.json();
    if (data?.chart?.error) {
      throw new Error(data.chart.error.description || data.chart.error.code || "Yahoo error");
    }
    const result = data?.chart?.result?.[0];
    if (!result?.meta) throw new Error("No meta in response");
    return result.meta;
  }

  // /api/stock-lookup?symbol=SPY — autocomplete metadata for one ticker.
  app.get("/api/stock-lookup", async (req, res) => {
    const symbol = String(req.query.symbol || "").toUpperCase().trim();
    if (!symbol || symbol.length > 20) {
      return res.status(400).json({ error: "Missing or invalid symbol" });
    }
    const cacheKey = `stock-lookup:${symbol}`;
    const cached = cacheGet(cacheKey);
    if (cached) return res.json(cached);

    const fx = await getFx();
    const usdMxn: number | null = fx?.usdMxn ?? null;
    const fxIsLive = fx?.isLive ?? false;

    try {
      const meta = await fetchYahooMeta(symbol);
      const priceUsd: number | null = meta.regularMarketPrice ?? null;
      const previousClose: number | null = meta.previousClose ?? meta.chartPreviousClose ?? null;
      const changePercent = (priceUsd != null && previousClose != null && previousClose > 0)
        ? ((priceUsd - previousClose) / previousClose) * 100
        : null;
      // MXN-quoted symbols (e.g. WALMEX.MX) already report in MXN; don't double-convert
      const isMxnQuoted = String(meta.currency || "").toUpperCase() === "MXN";

      const payload = {
        found: true,
        symbol: meta.symbol || symbol,
        name: meta.longName || meta.shortName || symbol,
        type: QUOTE_TYPE_MAP[meta.instrumentType] || "Otro",
        priceUsd: isMxnQuoted ? (priceUsd != null && usdMxn ? Math.round((priceUsd / usdMxn) * 100) / 100 : null) : priceUsd,
        priceMxn: isMxnQuoted ? priceUsd : (priceUsd != null && usdMxn ? Math.round(priceUsd * usdMxn * 100) / 100 : null),
        exchange: meta.fullExchangeName || meta.exchangeName || null,
        currency: meta.currency || "USD",
        changePercent,
        marketState: meta.marketState || null,
        fxIsLive,
      };
      cacheSet(cacheKey, payload, 5 * 60_000);
      return res.json(payload);
    } catch (error: any) {
      return res.json({ found: false, symbol, error: error?.message });
    }
  });

  // ============================================================
  // /api/stock-history?symbols=SPY,AAPL&days=30 — Yahoo chart endpoint
  // ============================================================
  app.get("/api/stock-history", async (req, res) => {
    const symbolsRaw = String(req.query.symbols || "").toUpperCase();
    const symbols = symbolsRaw.split(",").map(s => s.trim()).filter(Boolean).slice(0, 8);
    const days = Math.min(Math.max(Number(req.query.days) || 30, 7), 365);
    const cacheKey = `stock-history:${symbols.join(",")}:${days}`;
    const cached = cacheGet(cacheKey);
    if (cached) return res.json(cached);

    const range = days <= 7 ? "5d" : days <= 30 ? "1mo" : days <= 90 ? "3mo" : days <= 180 ? "6mo" : "1y";

    try {
      const results = await Promise.allSettled(
        symbols.map(async (sym) => {
          const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=${range}&interval=1d`;
          const r = await fetchWithTimeout(url, 7000, {
            headers: { "User-Agent": "Mozilla/5.0 (control-de-portafolio)" }
          });
          if (!r.ok) throw new Error(`Yahoo ${sym} ${r.status}`);
          const data: any = await r.json();
          const result = data?.chart?.result?.[0];
          const timestamps: number[] = result?.timestamp || [];
          const closes: number[] = result?.indicators?.quote?.[0]?.close || [];
          const points = timestamps.map((ts, idx) => ({
            date: new Date(ts * 1000).toISOString().split("T")[0],
            priceUsd: closes[idx]
          })).filter(p => p.priceUsd != null);
          return { symbol: sym, series: points };
        })
      );

      const seriesBySymbol: Record<string, any[]> = {};
      results.forEach((r) => {
        if (r.status === "fulfilled") seriesBySymbol[r.value.symbol] = r.value.series;
      });

      const payload = { seriesBySymbol, source: "yahoo", isLive: true, timestamp: new Date().toISOString() };
      cacheSet(cacheKey, payload, 60 * 60_000);
      cacheSet(`${cacheKey}:last`, payload, 24 * 60 * 60_000);
      return res.json(payload);
    } catch (error: any) {
      const last = cacheGet(`${cacheKey}:last`);
      if (last) return res.json({ ...last, source: "cache-stale", isLive: false });
      return res.json({ seriesBySymbol: {}, source: "fallback", isLive: false, error: error?.message });
    }
  });

  // ============================================================
  // /api/news — RSS aggregation, financial focus, no API key
  // ============================================================
  const RSS_FEEDS = [
    { url: "https://www.coindesk.com/arc/outboundfeeds/rss/", source: "CoinDesk", category: "Cripto" },
    { url: "https://www.investing.com/rss/news_25.rss", source: "Investing.com", category: "Mercados" },
    { url: "https://www.investing.com/rss/news_1.rss", source: "Investing.com", category: "Macroeconomía" },
    { url: "https://feeds.bloomberg.com/markets/news.rss", source: "Bloomberg", category: "Mercados" },
    { url: "https://www.eleconomista.com.mx/rss/finanzas-personales.xml", source: "El Economista", category: "México" },
    { url: "https://www.eleconomista.com.mx/rss/mercados.xml", source: "El Economista", category: "México" },
  ];

  function decodeXmlEntities(s: string): string {
    return s
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&apos;/g, "'")
      .replace(/<[^>]+>/g, "")
      .trim();
  }

  function parseRssItems(xml: string, source: string, category: string): any[] {
    const items: any[] = [];
    const itemRegex = /<item[\s\S]*?<\/item>/gi;
    const matches = xml.match(itemRegex) || [];
    for (const item of matches.slice(0, 8)) {
      const title = item.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || "";
      const link = item.match(/<link[^>]*>([\s\S]*?)<\/link>/i)?.[1] || "";
      const desc = item.match(/<description[^>]*>([\s\S]*?)<\/description>/i)?.[1] || "";
      const pubDate = item.match(/<pubDate[^>]*>([\s\S]*?)<\/pubDate>/i)?.[1] || "";
      const cleanTitle = decodeXmlEntities(title);
      if (!cleanTitle) continue;
      items.push({
        id: `${source}-${cleanTitle.slice(0, 40)}`,
        title: cleanTitle,
        summary: decodeXmlEntities(desc).slice(0, 280),
        link: decodeXmlEntities(link),
        date: pubDate ? new Date(pubDate.trim()).toISOString() : new Date().toISOString(),
        source,
        category,
      });
    }
    return items;
  }

  app.get("/api/news", async (_req, res) => {
    const cached = cacheGet("news");
    if (cached) return res.json(cached);

    const results = await Promise.allSettled(
      RSS_FEEDS.map(async feed => {
        const r = await fetchWithTimeout(feed.url, 6000, {
          headers: { "User-Agent": "Mozilla/5.0 (control-de-portafolio)" }
        });
        if (!r.ok) throw new Error(`${feed.source} ${r.status}`);
        const xml = await r.text();
        return parseRssItems(xml, feed.source, feed.category);
      })
    );

    const all = results.flatMap(r => r.status === "fulfilled" ? r.value : []);
    const seen = new Set<string>();
    const deduped = all.filter(n => {
      const k = n.title.toLowerCase().slice(0, 50);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    deduped.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
    const top = deduped.slice(0, 24);

    if (top.length === 0) {
      const last = cacheGet("news-last");
      if (last) return res.json({ ...last, source: "cache-stale", isLive: false });
      return res.json({ news: [], isLive: false, source: "fallback", timestamp: new Date().toISOString() });
    }

    const payload = { news: top, isLive: true, source: "rss", timestamp: new Date().toISOString() };
    cacheSet("news", payload, 10 * 60_000);
    cacheSet("news-last", payload, 24 * 60 * 60_000);
    return res.json(payload);
  });

  // ============================================================
  // /api/financial-advisor — Gemini personalized
  // ============================================================
  app.post("/api/financial-advisor", requireUser, async (req, res) => {
    const ip = req.ip || "unknown";
    if (geminiRateLimited(ip)) {
      return res.status(429).json({ error: "Demasiadas solicitudes. Intenta en un minuto.", errorKind: "ratelimit" });
    }

    try {
      const { portfolioData } = req.body;
      if (!portfolioData) return res.status(400).json({ error: "Missing portfolioData" });
      if (!(await takeGeminiQuota(res))) return;

      const ai = getGeminiClient();

      const customAssetsStr = (portfolioData.computedCustomAssets || []).map((asset: any) => {
        return `  * ${asset.name} (${asset.symbol}): Tipo: ${asset.type} | Unidades: ${asset.totalUnits} | Invertido: $${asset.totalInvestedMxn.toLocaleString('es-MX')} MXN | Valuación: $${asset.currentValuationMxn.toLocaleString('es-MX')} MXN | Ganancia: $${asset.profitMxn.toLocaleString('es-MX')} (${asset.profitPercent.toFixed(2)}%)`;
      }).join("\n");

      const prompt = `Analiza mi portafolio financiero en México y dame consejos concisos.

DATOS:
- Instrumentos de capitalización diaria:
${portfolioData.instruments.map((inst: any) => `  * ${inst.name}: $${inst.currentBalance.toLocaleString('es-MX')} MXN @ ${inst.annualRate}% anual`).join("\n")}

- Renta variable (acciones, ETFs):
${customAssetsStr || "  * Sin posiciones aparte de Bitcoin."}

- Bitcoin:
  * Total: ${portfolioData.totalBtc} BTC
  * Invertido: $${portfolioData.totalBtcInvestedMxn.toLocaleString('es-MX')} MXN
  * Valor actual: $${portfolioData.currentBtcValueMxn.toLocaleString('es-MX')} MXN
  * Rendimiento: $${portfolioData.btcPerformanceMxn.toLocaleString('es-MX')} (${portfolioData.btcPerformancePercent.toFixed(2)}%)

- Tarjetas de crédito:
${portfolioData.creditCards.map((cc: any) => `  * ${cc.name}: Saldo $${cc.currentBalance.toLocaleString('es-MX')} | Límite $${cc.creditLimit.toLocaleString('es-MX')} | Corte día ${cc.cutoffDay} | Pago día ${cc.paymentDueDay}`).join("\n")}

Como asesor financiero experto en México:
1. Evalúa salud de deuda (saldo TDC vs liquidez, riesgo de intereses según fechas).
2. Analiza diversificación (renta fija vs renta variable vs cripto).
3. Recomendaciones por nivel de riesgo (Bajo / Medio / Alto) citando tasas reales (CETES, Banxico, S&P 500 CAGR ~10%, volatilidad BTC).
4. Si tengo un perfil definido abajo, AJUSTA tus consejos a mi objetivo, edad, ingreso, capacidad de ahorro y tolerancia al riesgo. Sé específico y empático con mi situación.
5. Español de México, Markdown con viñetas, máximo 600 palabras.${describeUserProfile(portfolioData.userProfile)}`;

      const { text, modelUsed } = await callGeminiResilient({
        contents: prompt,
        systemInstruction: "Eres un asesor financiero personal experto en México: CETES/SOFIPOs de capitalización diaria, tarjetas de crédito (totalero, evitar pago mínimo), S&P 500, acciones tech y Bitcoin. Español de México, Markdown organizado.",
      });

      return res.json({ advice: text, model: modelUsed });
    } catch (err: any) {
      const message = err?.message || "";
      const isKeyMissing = message.includes("GEMINI_API_KEY");
      const isOverloaded = !!err?.isOverloaded;
      return res.json({
        advice: buildLocalFallbackAdvice(),
        isFallback: true,
        errorKind: isKeyMissing ? "no-key" : isOverloaded ? "overloaded" : "other",
        debugError: isKeyMissing
          ? "GEMINI_API_KEY no configurada en .env"
          : isOverloaded
          ? "Los servidores de Gemini están saturados. Vuelve a intentar en unos segundos."
          : message
      });
    }
  });

  // ============================================================
  // /api/market-opportunities — Gemini market commentary with REAL news
  // ============================================================
  app.post("/api/market-opportunities", requireUser, async (req, res) => {
    const ip = req.ip || "unknown";
    if (geminiRateLimited(ip)) {
      return res.status(429).json({ error: "Demasiadas solicitudes. Intenta en un minuto.", errorKind: "ratelimit" });
    }

    try {
      const { portfolioData, usdMxn, currentDateOffsetDays } = req.body;
      if (!portfolioData) return res.status(400).json({ error: "Missing portfolioData" });
      if (!(await takeGeminiQuota(res))) return;

      const ai = getGeminiClient();

      const customAssetsText = (portfolioData.computedCustomAssets || []).map((asset: any) => {
        return `  * ${asset.name} (${asset.symbol}): ${asset.totalUnits} u | Inv $${asset.totalInvestedMxn.toLocaleString('es-MX')} | Val $${asset.currentValuationMxn.toLocaleString('es-MX')} | ${asset.profitPercent.toFixed(1)}%`;
      }).join("\n");

      const newsCached = cacheGet("news");
      const newsLines = (newsCached?.news || []).slice(0, 8)
        .map((n: any) => `  - [${n.source}] ${n.title}`).join("\n") || "  (sin feed disponible)";

      const prompt = `Como analista financiero, evalúa mi portafolio considerando noticias reales actuales.

CONTEXTO MACRO HOY:
- USD/MXN: $${usdMxn} MXN/USD
- Días simulados: +${currentDateOffsetDays || 0}

NOTICIAS REALES DE HOY:
${newsLines}

MI PORTAFOLIO:
- Capital tasa diaria: $${(portfolioData.totalTasaDiariaMxn || 0).toLocaleString('es-MX')} MXN
- Bitcoin: ${portfolioData.totalBtc || 0} BTC | $${(portfolioData.currentBtcValueMxn || 0).toLocaleString('es-MX')} MXN
- Renta variable:
${customAssetsText || "  * Sin posiciones."}

Por favor:
1. Conecta noticias específicas con mi portafolio (¿qué cambia para mí?).
2. Impacto del tipo de cambio en activos en dólares.
3. 3 recomendaciones accionables hoy, ajustadas a mi perfil si está definido abajo.
4. Markdown, español de México, máximo 500 palabras.${describeUserProfile(portfolioData.userProfile)}`;

      const { text, modelUsed } = await callGeminiResilient({
        contents: prompt,
        systemInstruction: "Analista financiero senior en México estilo Bloomberg/El Economista. USD/MXN, S&P 500, tech, Bitcoin. Markdown profesional, español de México.",
      });

      return res.json({ report: text, model: modelUsed });
    } catch (err: any) {
      const message = err?.message || "Failed generating market report";
      const isKeyMissing = message.includes("GEMINI_API_KEY");
      const isOverloaded = !!err?.isOverloaded;
      return res.status(500).json({
        error: message,
        errorKind: isKeyMissing ? "no-key" : isOverloaded ? "overloaded" : "other"
      });
    }
  });

  // ============================================================
  // /api/categorize-expense — single or batch classification
  // Body single: { concept: string, amount?: number }
  // Body batch:  { items: [{ id: string, concept: string, amount?: number }] }
  // Returns: { category: string } or { results: { [id]: string } }
  // ============================================================
  const CATEGORY_IDS = [
    "restaurantes","supermercado","comida-bebida","servicios","suscripciones",
    "transporte","gasolina","entretenimiento","fiesta","ropa",
    "belleza","salud","hogar","educacion","otro"
  ];
  const CATEGORY_GUIDE = `
- restaurantes: comer fuera sentado, restaurantes, pizzerías, taquerías, sushi, comida formal con mesero
- supermercado: despensa, super (Walmart, HEB, Soriana, Costco, Chedraui, Bodega Aurrera)
- comida-bebida: café, snacks, OXXO, 7-Eleven, Starbucks, comida rápida, McDonald's, antojitos, food truck
- servicios: luz, agua, internet, gas, teléfono, celular, renta, predial, mantenimiento
- suscripciones: Netflix, Spotify, Claude, ChatGPT, Apple, Adobe, software, plataformas digitales
- transporte: Uber, DiDi, taxi, metro, autobús, vuelos, estacionamiento, Cabify (NO gasolina)
- gasolina: gasolina, gasolinera, Pemex, Shell, BP, peajes, casetas
- entretenimiento: cine, conciertos, libros, videojuegos, eventos, museos, teatro, parques
- fiesta: antro, antros, disco, discoteca, club, bar, bares, cervezas, alcohol, table service, cantina, vida nocturna, after, rave, sauna disco (en México "sauna" como sufijo refiere a antro/club nocturno gay), reuniones con alcohol
- ropa: ropa, zapatos, tenis, bolsas, accesorios de moda, Zara, H&M
- belleza: peluquería, salón de belleza, manicure, pedicure, skincare, perfumería, Sephora, spa (relajante, no nocturno)
- salud: medicinas, farmacia, doctor, dentista, gimnasio, vitaminas, consultas médicas
- hogar: muebles, electrodomésticos, decoración, ferretería, Home Depot, IKEA
- educacion: cursos, libros académicos, colegiaturas, plataformas educativas, Coursera
- otro: cualquier cosa que no encaje claramente arriba

IMPORTANTE: Si el concepto incluye antro, disco, sauna disco, club nocturno, bar o cantina → SIEMPRE "fiesta", aunque mencione spa o sauna.`;

  function sanitizeCategory(raw: string): string {
    const clean = (raw || "").toLowerCase().trim().replace(/[^a-z\-]/g, "").trim();
    return CATEGORY_IDS.includes(clean) ? clean : "otro";
  }

  app.post("/api/categorize-expense", requireUser, async (req, res) => {
    const ip = req.ip || "unknown";
    if (geminiRateLimited(ip, 30)) {
      return res.status(429).json({ error: "Demasiadas solicitudes.", errorKind: "ratelimit" });
    }

    const { concept, items } = req.body || {};

    // BATCH MODE — the whole batch counts as ONE call against the daily limit.
    if (Array.isArray(items) && items.length > 0) {
      if (items.length > MAX_BATCH_ITEMS) {
        return res.status(400).json({ error: `Máximo ${MAX_BATCH_ITEMS} gastos por lote.` });
      }
      if (items.some((it: any) => !it || typeof it.id !== "string" || it.id.length > 100)) {
        return res.status(400).json({ error: "Lote inválido." });
      }
      if (!(await takeGeminiQuota(res))) return;
      try {
        const lines = items.map((it: any, i: number) => `${i + 1}. "${String(it.concept || "").slice(0, 120)}"`).join("\n");
        const prompt = `Categoriza estos gastos. Responde SOLO con una línea por gasto en el formato "N: id-categoria".

CATEGORÍAS VÁLIDAS:${CATEGORY_GUIDE}

GASTOS:
${lines}

Responde ÚNICAMENTE las líneas "N: id", sin comentar. Si dudas, usa "otro".`;
        const { text } = await callGeminiResilient({
          contents: prompt,
          systemInstruction: "Clasificador de gastos de tarjeta en México. Responde solo con ids exactos de categorías, sin texto extra.",
          models: GEMINI_MODELS_FAST,
          thinkingBudget: 0
        });
        const results: Record<string, string> = {};
        const lineRegex = /^(\d+)\s*[:.\-]\s*([a-z\-]+)/gim;
        let m: RegExpExecArray | null;
        while ((m = lineRegex.exec(text)) != null) {
          const idx = Number(m[1]) - 1;
          if (idx >= 0 && idx < items.length) {
            results[items[idx].id] = sanitizeCategory(m[2]);
          }
        }
        // Fill any missing with "otro"
        items.forEach((it: any) => { if (!results[it.id]) results[it.id] = "otro"; });
        return res.json({ results });
      } catch (err: any) {
        const fallback: Record<string, string> = {};
        items.forEach((it: any) => { fallback[it.id] = "otro"; });
        return res.json({ results: fallback, isFallback: true, error: err?.message });
      }
    }

    // SINGLE MODE
    if (!concept || typeof concept !== "string") {
      return res.status(400).json({ error: "Missing concept" });
    }
    if (!(await takeGeminiQuota(res))) return;

    try {
      const prompt = `Categoriza este gasto en UNA SOLA palabra-id de la lista.

CATEGORÍAS VÁLIDAS:${CATEGORY_GUIDE}

GASTO: "${concept.slice(0, 160)}"

Responde SOLO el id (ej. "restaurantes"), sin explicar. Si dudas, usa "otro".`;
      const { text } = await callGeminiResilient({
        contents: prompt,
        systemInstruction: "Clasificador de gastos de tarjeta en México. Responde solo con un id exacto, sin texto extra.",
        models: GEMINI_MODELS_FAST,
        thinkingBudget: 0
      });
      return res.json({ category: sanitizeCategory(text) });
    } catch (err: any) {
      return res.json({ category: "otro", isFallback: true, error: err?.message });
    }
  });

  // ============================================================
  // PUSH NOTIFICATIONS
  // ============================================================

  // Expose the public VAPID key so the client can subscribe.
  app.get("/api/push/vapid-public-key", (_req, res) => {
    res.json({ key: VAPID_PUBLIC, enabled: PUSH_ENABLED });
  });

  // Save / update a push subscription for the SIGNED-IN user (from the token).
  // Body: { subscription, reminderHourUtc }  (a userId in the body is ignored)
  app.post("/api/push/subscribe", requireUser, async (req, res) => {
    if (!PUSH_ENABLED || !adminSupabase) {
      return res.status(503).json({ error: "Push no configurado en el servidor." });
    }
    const userId = res.locals.user?.id;
    if (!userId) return res.status(401).json({ error: "Inicia sesión para activar notificaciones.", errorKind: "auth" });
    try {
      const { subscription, reminderHourUtc } = req.body || {};
      const endpoint = subscription?.endpoint;
      if (typeof endpoint !== "string" || !/^https:\/\//.test(endpoint) || endpoint.length > 1000) {
        return res.status(400).json({ error: "Falta subscription." });
      }
      const hour = Number.isInteger(reminderHourUtc) && reminderHourUtc >= 0 && reminderHourUtc <= 23 ? reminderHourUtc : 3;
      // A push endpoint belongs to one browser: if another account had it on this
      // same device, it now goes to the account that just turned notifications on.
      const { error } = await adminSupabase.from("push_subscriptions").upsert({
        endpoint,
        user_id: userId,
        subscription,
        reminder_hour_utc: hour, // default 3am UTC ≈ 9pm MX
        updated_at: new Date().toISOString()
      }, { onConflict: "endpoint" });
      if (error) throw error;
      return res.json({ ok: true });
    } catch (e: any) {
      return res.status(500).json({ error: e?.message || "Error al guardar suscripción" });
    }
  });

  // Remove one of the signed-in user's subscriptions (notifications off).
  app.post("/api/push/unsubscribe", requireUser, async (req, res) => {
    if (!adminSupabase) return res.status(503).json({ error: "No configurado" });
    const userId = res.locals.user?.id;
    if (!userId) return res.status(401).json({ error: "Inicia sesión.", errorKind: "auth" });
    try {
      const { endpoint } = req.body || {};
      if (!endpoint) return res.status(400).json({ error: "Falta endpoint" });
      await adminSupabase.from("push_subscriptions").delete().eq("endpoint", endpoint).eq("user_id", userId);
      return res.json({ ok: true });
    } catch (e: any) {
      return res.status(500).json({ error: e?.message });
    }
  });

  // Send a test push to one of the signed-in user's OWN saved subscriptions.
  // (Not an open relay: the subscription is read from the database, never from the body.)
  app.post("/api/push/test", requireUser, async (req, res) => {
    if (!PUSH_ENABLED || !adminSupabase) return res.status(503).json({ error: "Push no configurado" });
    const userId = res.locals.user?.id;
    if (!userId) return res.status(401).json({ error: "Inicia sesión.", errorKind: "auth" });
    try {
      const endpoint = req.body?.endpoint ?? req.body?.subscription?.endpoint;
      if (!endpoint) return res.status(400).json({ error: "Falta endpoint" });
      const { data: row } = await adminSupabase
        .from("push_subscriptions").select("subscription").eq("endpoint", endpoint).eq("user_id", userId).maybeSingle();
      if (!row?.subscription) return res.status(404).json({ error: "Esa suscripción no es tuya o no existe." });
      await webpush.sendNotification(row.subscription, JSON.stringify({
        title: "Control de Portafolio",
        body: "✅ Notificaciones activadas. Te recordaremos registrar tus gastos.",
        url: "/"
      }));
      return res.json({ ok: true });
    } catch (e: any) {
      return res.status(500).json({ error: e?.message || "Error enviando push de prueba" });
    }
  });

  // CRON endpoint: called by GitHub Actions a few times around the reminder hour.
  //
  // We deliberately do NOT require `reminder_hour_utc === currentUtcHour`.
  // Scheduled GitHub Actions runs are routinely delayed 1–2 hours (the queue for
  // `minute 0` crons is enormous), so an exact-hour match silently sent nothing.
  // Instead we fire for anyone whose reminder hour is within the last
  // REMINDER_WINDOW_HOURS, and use a once-per-day guard so the extra runs in
  // that window can't double-notify.
  //
  // Query params (all optional, secret still required):
  //   hour=N   pretend it's UTC hour N — for testing
  //   force=1  skip the "already sent today" guard — for testing
  //   day=YYYY-MM-DD  check cards as if it were that Mexico day — for testing
  app.post("/api/push/send-reminders", async (req, res) => {
    if (!PUSH_ENABLED || !adminSupabase) return res.status(503).json({ error: "Push no configurado" });
    // The secret travels ONLY in a header (a ?secret= in the URL ends up in logs)
    // and is compared in constant time.
    if (!secretMatches(req.headers["x-cron-secret"], CRON_SECRET)) {
      return res.status(401).json({ error: "No autorizado" });
    }
    try {
      const REMINDER_WINDOW_HOURS = 3;
      const now = new Date();
      const hourOverride = req.query.hour != null ? parseInt(String(req.query.hour), 10) : NaN;
      const currentUtcHour = Number.isInteger(hourOverride) ? hourOverride : now.getUTCHours();
      const force = req.query.force === "1";
      // day=YYYY-MM-DD: pretend the reminder is for that Mexico day — for testing.
      const dayOverride = typeof req.query.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(req.query.day)
        ? req.query.day
        : null;

      const { data, error } = await adminSupabase
        .from("push_subscriptions")
        .select("endpoint, subscription, reminder_hour_utc, user_id, updated_at");
      if (error) throw error;

      const subs = (data || []).flatMap((row: any) => {
        // The slot this run belongs to: hours since this user's reminder time
        // (wraps across midnight), its start, and the Mexico day it talks about.
        const slot = reminderSlot(now, row.reminder_hour_utc ?? 3, currentUtcHour);
        if (slot.elapsedHours > REMINDER_WINDOW_HOURS) return [];
        // Once per slot (= once per day): `updated_at` is bumped after each
        // successful send, so later runs inside the same window skip it.
        const last = row.updated_at ? new Date(row.updated_at).getTime() : NaN;
        if (!force && last >= slot.scheduledAt.getTime()) return [];
        return [{ ...row, day: dayOverride ?? slot.day }];
      });

      // Pull the portfolios of the users due right now so we can check their card dates.
      const userIds = [...new Set(subs.map((s: any) => s.user_id).filter(Boolean))];
      const portfoliosByUser: Record<string, any> = {};
      if (userIds.length > 0) {
        const { data: ports } = await adminSupabase
          .from("portfolios")
          .select("user_id, state")
          .in("user_id", userIds);
        (ports || []).forEach((p: any) => { portfoliosByUser[p.user_id] = p.state; });
      }

      let sent = 0;
      const deadEndpoints: string[] = [];
      const notifiedEndpoints: string[] = [];
      await Promise.all(subs.map(async (row: any) => {
        // Every due user gets the daily "log your expenses" nudge...
        const notifications: { title: string; body: string; url: string }[] = [{
          title: "📝 Control de Portafolio",
          body: "¿Ya registraste tus gastos e ingresos de hoy? Tócame para actualizar tu portafolio.",
          url: "/"
        }];

        // ...plus card reminders: payment 3 days / 1 day before and on the day
        // (only while something is owed), and cutoff the day before.
        // Same date rule as the app screens (src/lib/cardDates).
        try {
          notifications.push(...cardReminders(portfoliosByUser[row.user_id], row.day));
        } catch (err) {
          console.error("cardReminders failed for a user:", err);
        }

        for (const n of notifications) {
          try {
            await webpush.sendNotification(row.subscription, JSON.stringify(n));
            sent++;
            if (!notifiedEndpoints.includes(row.endpoint)) notifiedEndpoints.push(row.endpoint);
          } catch (err: any) {
            // 404/410 = subscription expired; clean it up and stop sending to it.
            if (err?.statusCode === 404 || err?.statusCode === 410) {
              if (!deadEndpoints.includes(row.endpoint)) deadEndpoints.push(row.endpoint);
            }
            break;
          }
        }
      }));

      if (deadEndpoints.length > 0) {
        await adminSupabase.from("push_subscriptions").delete().in("endpoint", deadEndpoints);
      }
      // Stamp the successful sends so later runs inside the same window skip them.
      if (notifiedEndpoints.length > 0) {
        await adminSupabase
          .from("push_subscriptions")
          .update({ updated_at: new Date().toISOString() })
          .in("endpoint", notifiedEndpoints);
      }
      const days = [...new Set(subs.map((s: any) => s.day))];
      return res.json({ ok: true, hour: currentUtcHour, days, candidates: subs.length, sent, cleaned: deadEndpoints.length });
    } catch (e: any) {
      return res.status(500).json({ error: e?.message || "Error enviando recordatorios" });
    }
  });

  // ============================================================
  // Static / Vite
  // ============================================================
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (_req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server starting on http://localhost:${PORT}`);
  });
}

function buildLocalFallbackAdvice(): string {
  return `### 💡 Recomendaciones por nivel de riesgo (modo local — sin API key de Gemini)

Para activar el asesor IA real, agrega tu \`GEMINI_API_KEY\` en \`.env\` (gratis en aistudio.google.com/apikey).

- **🟢 Bajo / Conservador (renta fija mexicana)**
  - Mantén tu liquidez en Nu Caja Turbo (13%) y Revolut (15% hasta 25k MXN).
  - Datos: Banxico, CETES Directo. Tasas nominales >11% vs. inflación ~4.5% (INEGI).
  - Acción: nunca pagues mínimos de TDC. CATs ~70%+ según CONDUSEF — ser totalero rinde garantizado.

- **🟡 Medio / Moderado (renta variable diversificada)**
  - Compras programadas (DCA) en S&P 500 (SPY, IVVPESO) para horizontes 3-5 años.
  - Datos: S&P Dow Jones Indices — CAGR histórico ~10% nominal, ~7% real.
  - Acción: aporta mensualmente, ignora la volatilidad diaria.

- **🔴 Alto / Agresivo (Bitcoin + tech)**
  - Solo con capital de riesgo que no necesites en 5+ años.
  - Datos: Bitcoin con drawdowns 50-80% (Bloomberg Galaxy Crypto Index, Glassnode).
  - Acción: jamás te apalanques en cripto, mantén tu fondo de emergencia intacto.`;
}

startServer().catch((err) => {
  console.error("Critical server failure:", err);
});
