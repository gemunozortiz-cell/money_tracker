/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Shape of the persisted portfolio, its empty/demo presets and the device cache.
 */

import { FinancialInstrument, InstrumentType, BitcoinPurchase, CustomAsset, CustomAssetPurchase, CreditCard, CreditCardExpense, Transaction, UserProfile } from "../types";
import { migratePortfolio } from "./rates";

/**
 * localStorage keys of the on-device copy of the portfolio.
 *  - signed in: one copy PER ACCOUNT ("portfolio_state_v3:<userId>")
 *  - local-only mode (no Supabase): the plain key, which is also where every
 *    account's copy lived before copies were per account (legacy)
 */
export const PORTFOLIO_STORAGE_KEY = "portfolio_state_v3";
/** Last cloud version each account agreed with on this device (see useCloudSync). */
export const SYNC_BASE_STORAGE_KEY = "portfolio_sync_base_v1";
const LIVE_PRICES_KEY = "live_prices_v1";

export const cacheKeyFor = (userId: string | null | undefined) =>
  userId ? `${PORTFOLIO_STORAGE_KEY}:${userId}` : PORTFOLIO_STORAGE_KEY;
export const baseKeyFor = (userId: string) => `${SYNC_BASE_STORAGE_KEY}:${userId}`;

/**
 * One-time move of the shared (pre per-account) device copy to this account.
 * It only moves if the device KNOWS the copy is this account's: the shared
 * sync base records which account it belongs to. Otherwise nothing is moved
 * (the copy may be someone else's); this account's data comes from the cloud.
 */
export function migrateLegacyDeviceCopy(userId: string) {
  try {
    if (localStorage.getItem(cacheKeyFor(userId)) !== null) return;
    const legacyBase = JSON.parse(localStorage.getItem(SYNC_BASE_STORAGE_KEY) || "null");
    if (!legacyBase || legacyBase.userId !== userId) return;
    const legacyCache = localStorage.getItem(PORTFOLIO_STORAGE_KEY);
    if (legacyCache !== null) localStorage.setItem(cacheKeyFor(userId), legacyCache);
    localStorage.setItem(baseKeyFor(userId), JSON.stringify(legacyBase));
    localStorage.removeItem(PORTFOLIO_STORAGE_KEY);
    localStorage.removeItem(SYNC_BASE_STORAGE_KEY);
  } catch (e) {
    console.warn("Could not migrate the device copy:", e);
  }
}

/**
 * Sign-out: remove this account's copy from the device (the cloud keeps everything).
 * Also removes the old shared copy and live prices, so nothing of this account stays behind.
 */
export function clearDeviceCopy(userId: string) {
  for (const key of [cacheKeyFor(userId), baseKeyFor(userId), PORTFOLIO_STORAGE_KEY, SYNC_BASE_STORAGE_KEY, LIVE_PRICES_KEY]) {
    try {
      localStorage.removeItem(key);
    } catch {
      /* ignore */
    }
  }
}

export interface PortfolioState {
  instruments: FinancialInstrument[];
  btcPurchases: BitcoinPurchase[];
  customAssets?: CustomAsset[]; // Made optional/nullable for localStorage backwards compatibility
  customAssetPurchases?: CustomAssetPurchase[];
  creditCards: CreditCard[];
  cardExpenses: CreditCardExpense[];
  transactions: Transaction[];
  currentDateOffsetDays: number; // For "time travel" simulation!
  userProfile?: UserProfile; // onboarding answers (optional)
}

// Empty starting point for brand-new users (and local-only first run).
export const EMPTY_STATE: PortfolioState = {
  instruments: [],
  btcPurchases: [],
  customAssets: [],
  customAssetPurchases: [],
  creditCards: [],
  cardExpenses: [],
  transactions: [],
  currentDateOffsetDays: 0
};

// Demo data — loaded only when the user taps "Cargar ejemplo" / "Reset demo".
const DEMO_STATE_RAW: PortfolioState = {
  instruments: [
    {
      id: "inst-nu-turbo",
      name: "Nu Caja Turbo",
      type: InstrumentType.DAILY_COMPOUND,
      initialBalance: 20226.75,
      currentBalance: 20226.75,
      annualRate: 13.0,
      createdDate: "2026-05-22"
    },
    {
      id: "inst-nu-quinela",
      name: "Nu Quiniela Primates",
      type: InstrumentType.DAILY_COMPOUND,
      initialBalance: 2041.74,
      currentBalance: 2041.74,
      annualRate: 6.5,
      createdDate: "2026-05-22"
    },
    {
      id: "inst-revolut",
      name: "Revolut",
      type: InstrumentType.DAILY_COMPOUND,
      initialBalance: 25561.10,
      currentBalance: 25561.10,
      annualRate: 15.0, // Base display rate. Tiered math handled in calculateAccruedStateOfInstrument.
      createdDate: "2026-05-22"
    }
  ],
  btcPurchases: [
    {
      id: "btc-order-1",
      date: "2026-02-09",
      montoMXN: 1648.34,
      cantidadBTC: 0.00139100,
      purchasePricePerBTC: 1185000
    },
    {
      id: "btc-order-2",
      date: "2026-02-09",
      montoMXN: 1230.74,
      cantidadBTC: 0.00104300,
      purchasePricePerBTC: 1180000
    },
    {
      id: "btc-order-3",
      date: "2026-02-09",
      montoMXN: 1120.00,
      cantidadBTC: 0.00100000,
      purchasePricePerBTC: 1120000
    }
  ],
  creditCards: [
    {
      id: "cc-bbva-azul",
      name: "BBVA Azul",
      creditLimit: 14100,
      cutoffDay: 1,
      paymentDueDay: 21,
      currentBalance: 0
    },
    {
      id: "cc-nu",
      name: "Nu Card",
      creditLimit: 8000,
      cutoffDay: 16,
      paymentDueDay: 26,
      currentBalance: 0
    },
    {
      id: "cc-plata",
      name: "Plata Card",
      creditLimit: 10000,
      cutoffDay: 9,
      paymentDueDay: 9, // cutoffDay is 9th and has 1 month to pay (runs to 9th next month)
      currentBalance: 0
    },
    {
      id: "cc-revolut",
      name: "Revolut básica",
      creditLimit: 15000,
      cutoffDay: 12,
      paymentDueDay: 2, // e.g. 2nd of following month (payment window around 20 days)
      currentBalance: 0
    }
  ],
  cardExpenses: [
    {
      id: "ccex-bbva-1",
      cardId: "cc-bbva-azul",
      concept: "Saldo utilizado BBVA Azul",
      amount: 2071.99,
      date: "2026-05-18"
    },
    {
      id: "ccex-nu-1",
      cardId: "cc-nu",
      concept: "Saldo utilizado Nu Card",
      amount: 802.00,
      date: "2026-05-18"
    },
    {
      id: "ccex-plata-1",
      cardId: "cc-plata",
      concept: "Saldo utilizado Plata Card",
      amount: 11.48,
      date: "2026-05-18"
    },
    {
      id: "ccex-revolut-1",
      cardId: "cc-revolut",
      concept: "Suscripción Claude AI ($20 USD)",
      amount: 346.42,
      date: "2026-05-12"
    }
  ],
  transactions: [],
  customAssets: [
    {
      id: "asset-spy-sp500",
      name: "S&P 500 Index Fund (SPY)",
      symbol: "SPY",
      type: "Índice",
      livePriceMxn: 11180.50,
      livePriceUsd: 554.20
    },
    {
      id: "asset-aapl-apple",
      name: "Apple Inc. Acciones",
      symbol: "AAPL",
      type: "Acción",
      livePriceMxn: 3615.00,
      livePriceUsd: 178.50
    },
    {
      id: "asset-nvda-nvidia",
      name: "NVIDIA Corp. Acciones",
      symbol: "NVDA",
      type: "Acción",
      livePriceMxn: 1912.40,
      livePriceUsd: 94.40
    }
  ],
  customAssetPurchases: [],
  currentDateOffsetDays: 0 // Allows adjusting date dynamically to simulate future compound accumulation!
};

// New users / local-only first run start EMPTY. Demo is opt-in.
// Demo accounts carry their rate schedules like any migrated account (lib/rates).
export const DEMO_STATE: PortfolioState = migratePortfolio(DEMO_STATE_RAW);

export const INITIAL_STATE: PortfolioState = EMPTY_STATE;

/** Reads this account's on-device copy (normalizing old shapes), or the initial state. */
export function loadCachedPortfolioState(userId: string | null | undefined): PortfolioState {
  if (userId === undefined) return INITIAL_STATE; // account not known yet: don't guess whose copy
  try {
    if (userId) migrateLegacyDeviceCopy(userId);
    const stored = localStorage.getItem(cacheKeyFor(userId));
    if (stored) {
      const parsed = JSON.parse(stored);
      // Ensure standard fields look right
      if (parsed.instruments && parsed.creditCards) {
        if (!parsed.customAssets) {
          parsed.customAssets = INITIAL_STATE.customAssets;
        }
        if (parsed.customAssetPurchases) {
          // Force filtering of default demo purchase IDs so they immediately disappear for existing sessions
          parsed.customAssetPurchases = parsed.customAssetPurchases.filter(
            (p: any) => p.id !== "buyinst-spy-1" && p.id !== "buyinst-aapl-1"
          );
        } else {
          parsed.customAssetPurchases = [];
        }
        return migratePortfolio(parsed); // old accounts get their rate schedule
      }
    }
  } catch (e) {
    console.warn("Could not read portfolio state, using defaults:", e);
  }
  return INITIAL_STATE;
}

// ------------------------------------------------------------------ backups
const LIST_FIELDS = [
  "instruments",
  "btcPurchases",
  "customAssets",
  "customAssetPurchases",
  "creditCards",
  "cardExpenses",
  "transactions"
] as const;

/** Counts shown before replacing the portfolio (import, restore). */
export function summarizePortfolio(s: Partial<PortfolioState> | null | undefined) {
  const n = (v: unknown) => (Array.isArray(v) ? v.length : 0);
  return {
    cuentas: n(s?.instruments),
    tarjetas: n(s?.creditCards),
    gastos: n(s?.cardExpenses),
    movimientos: n(s?.transactions),
    inversiones: n(s?.btcPurchases) + n(s?.customAssetPurchases)
  };
}

export function describeSummary(x: ReturnType<typeof summarizePortfolio>): string {
  const part = (v: number, one: string, many: string) => `${v} ${v === 1 ? one : many}`;
  return [
    part(x.cuentas, "cuenta", "cuentas"),
    part(x.tarjetas, "tarjeta", "tarjetas"),
    part(x.gastos, "gasto", "gastos"),
    part(x.movimientos, "movimiento", "movimientos"),
    part(x.inversiones, "compra de inversión", "compras de inversión")
  ].join(" · ");
}

/** True if the portfolio has anything the user entered (not just an empty shell). */
export function hasAnyData(s: Partial<PortfolioState> | null | undefined): boolean {
  return LIST_FIELDS.some(k => Array.isArray(s?.[k]) && (s![k] as unknown[]).length > 0);
}

/**
 * Reads an exported backup (the JSON from "Exportar JSON"). Throws an Error
 * with a message for the user if the file isn't a valid backup.
 */
export function parseBackup(text: string): PortfolioState {
  let raw: any;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("El archivo no es un respaldo: no es un JSON válido.");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("El archivo no es un respaldo de esta app.");
  }
  if (!Array.isArray(raw.instruments) || !Array.isArray(raw.creditCards)) {
    throw new Error("El archivo no es un respaldo de esta app (le faltan las cuentas o las tarjetas).");
  }
  const out: any = { ...EMPTY_STATE };
  for (const k of LIST_FIELDS) {
    if (raw[k] === undefined || raw[k] === null) continue;
    if (!Array.isArray(raw[k])) throw new Error(`El respaldo está dañado: "${k}" no es una lista.`);
    if (raw[k].some((it: any) => !it || typeof it !== "object" || typeof it.id !== "string" || !it.id)) {
      throw new Error(`El respaldo está dañado: hay elementos sin identificador en "${k}".`);
    }
    out[k] = raw[k];
  }
  if (raw.userProfile && typeof raw.userProfile === "object") out.userProfile = raw.userProfile;
  out.currentDateOffsetDays = 0;
  return migratePortfolio(out as PortfolioState);
}
