/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CardPaymentStatus } from "./lib/cardDates";
import type { RatePeriod } from "./lib/rates";

export enum InstrumentType {
  DAILY_COMPOUND = "DAILY_COMPOUND",
  BITCOIN = "BITCOIN",
  OTHER = "OTHER"
}

export interface Transaction {
  id: string;
  instrumentId: string;
  type: "DEPOSIT" | "WITHDRAWAL";
  amount: number;
  date: string; // ISO String or YYYY-MM-DD
  concept?: string; // Optional for deposits, required for withdrawals
}

export interface FinancialInstrument {
  id: string;
  name: string;
  type: InstrumentType;
  initialBalance: number;
  currentBalance: number; // Dynamically updated or manual helper
  annualRate?: number; // Preferential annual rate (applies up to balanceCap, or to all if no cap)
  createdDate: string; // ISO String or YYYY-MM-DD
  isCash?: boolean; // True for physical cash / wallet accounts (no interest)
  // Tiered rate: balance up to balanceCap earns annualRate; the excess earns excessRate.
  // Example Nu Caja Turbo: balanceCap = 25000, annualRate = 13, excessRate = 0.
  balanceCap?: number;
  excessRate?: number;
  /** Rate history (lib/rates). When present it is the ONLY source for interest;
   *  annualRate/balanceCap/excessRate are kept in step for display and older versions. */
  rateSchedule?: RatePeriod[];
}

export interface BitcoinPurchase {
  id: string;
  date: string; // YYYY-MM-DD
  montoMXN: number; // Amount spent in MXN
  cantidadBTC: number; // Amount of BTC obtained
  purchasePricePerBTC: number; // MXN per BTC at purchase time
}

export interface CustomAsset {
  id: string;
  name: string; // e.g. "S&P 500", "Apple Inc"
  symbol: string; // e.g. "SP500", "AAPL"
  type: string; // e.g. "Índice", "Acción", "Fondo"
  livePriceMxn: number; // Current simulated price per unit in MXN
  livePriceUsd: number; // Current simulated price per unit in USD
}

export interface CustomAssetPurchase {
  id: string;
  assetId: string;
  date: string; // YYYY-MM-DD
  montoMXN: number; // Cash spent in MXN
  cantidadUnits: number; // Shares/Units obtained
  purchasePricePerUnit: number; // Price per unit at purchase time
}

export interface CreditCard {
  id: string;
  name: string; // e.g., "BBVA Platinum", "RappiCard"
  creditLimit: number;
  cutoffDay: number; // Day of the month (e.g., 5)
  paymentDueDay: number; // Day of the month (e.g., 25)
  currentBalance: number; // Dynamically computed from expenses
  manualBalance?: number; // Optional manual override of the balance
  /** "Ya lo pagué" mark: statements due on or before this YYYY-MM-DD count as paid. */
  paidDueDate?: string;
  /** Legacy (pre-v11): a manual month counter that pushed dates forward. No longer used
   *  for any date; kept only so old saved data round-trips untouched. */
  nextPeriodOffsetMonths?: number;
}

/** A card with the values the app derives from it (balance + payment status). */
export type ComputedCreditCard = CreditCard & { payment: CardPaymentStatus };

export interface UserProfile {
  goal?: string;                  // objetivo principal
  ageRange?: string;              // rango de edad
  occupation?: string;            // ocupación
  incomeRange?: string;           // ingreso mensual aprox
  currentSavingsRate?: string;    // % que ahorra hoy
  potentialSavingsRate?: string;  // % que podría ahorrar
  riskTolerance?: string;         // tolerancia al riesgo
  horizon?: string;               // horizonte de metas
  completedAt?: string;           // ISO; su presencia indica onboarding completado
  skipped?: boolean;              // true si el usuario lo saltó
}

export interface CreditCardExpense {
  id: string;
  cardId: string;
  concept: string;
  amount: number;
  date: string; // YYYY-MM-DD
  category?: string; // id from EXPENSE_CATEGORIES (auto-filled by AI, can be overridden manually)
  msiMonths?: number; // Meses sin intereses: nº de mensualidades (>1). Ausente o 1 = compra de contado.
}
