/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Interest rates of savings accounts ("cajas de ahorro"), with a history.
 *
 * Every account carries a `rateSchedule`: a list of periods, each valid FROM a
 * date onward. Changing a rate adds a period starting on a date, so interest
 * already earned before that date keeps the old rate.
 *
 * A period has tiers ("tramos"): the balance up to `upTo` earns `rate`, the
 * next slice earns the next rate, and the last tier (no `upTo`) takes the rest.
 * E.g. Revolut: hasta $25,000 → 15%, hasta $1,000,000 → 7%, resto → 4.5%,
 * ACT/360, minus 0.9% annual withholding (ACT/365).
 *
 * Old portfolios (before this existed) had the rate in `annualRate` /
 * `balanceCap` / `excessRate`, and Revolut's tiers hard-coded by NAME.
 * `migrateInstrument` turns those into a one-period schedule with the very
 * same numbers; nothing else in the app looks at an account's name anymore.
 *
 * IMPORTANT — exact same cents: `dailyInterest` performs the floating-point
 * operations in the same order as the original code did, so migrated accounts
 * produce identical balances to the cent (see rates.test.ts regression tests).
 */

import type { FinancialInstrument, Transaction } from "../types";

export interface RateTier {
  /** Balance up to which this tier applies (MXN). Omitted on the last tier. */
  upTo?: number;
  /** Annual rate, in percent (15 = 15%). */
  rate: number;
}

export interface RatePeriod {
  /** First day (YYYY-MM-DD) this period applies. The earliest period also covers any day before it. */
  from: string;
  tiers: RateTier[];
  /** Day-count basis for the rates: ACT/360 or ACT/365. */
  dayCount: 360 | 365;
  /** Annual withholding tax in percent, charged on the whole balance, ACT/365 (0.9 = 0.9%). */
  withholdingRate?: number;
}

// ---------------------------------------------------------------------------
// Migration from the old fields
// ---------------------------------------------------------------------------

/** Revolut's tiers as they were hard-coded before rates became configurable. */
export const REVOLUT_LEGACY_PERIOD: Omit<RatePeriod, "from"> = {
  tiers: [{ upTo: 25000, rate: 15 }, { upTo: 1000000, rate: 7 }, { rate: 4.5 }],
  dayCount: 360,
  withholdingRate: 0.9
};

const ymd = (s: string | undefined) => (typeof s === "string" ? s.slice(0, 10) : "");

/** The schedule an old (pre-schedule) account implied, with exactly its old numbers. */
export function legacyRateSchedule(inst: FinancialInstrument): RatePeriod[] {
  const from = ymd(inst.createdDate);
  // Only place where a name matters: identifying old Revolut accounts ONCE, to migrate them.
  if (inst.id === "inst-revolut" || String(inst.name || "").toLowerCase().includes("revolut")) {
    return [{ from, ...REVOLUT_LEGACY_PERIOD, tiers: REVOLUT_LEGACY_PERIOD.tiers.map(t => ({ ...t })) }];
  }
  const rate = inst.annualRate || 0;
  if (inst.balanceCap !== undefined && inst.balanceCap > 0) {
    return [{ from, tiers: [{ upTo: inst.balanceCap, rate }, { rate: inst.excessRate || 0 }], dayCount: 365 }];
  }
  return [{ from, tiers: [{ rate }], dayCount: 365 }];
}

function isValidSchedule(s: unknown): s is RatePeriod[] {
  return Array.isArray(s) && s.length > 0 && s.every(p =>
    p && typeof p.from === "string" && Array.isArray(p.tiers) && p.tiers.length > 0 &&
    p.tiers.every((t: any) => t && Number.isFinite(t.rate)) && (p.dayCount === 360 || p.dayCount === 365)
  );
}

/** The account's schedule (old accounts: the one their old fields imply). */
export function rateScheduleOf(inst: FinancialInstrument): RatePeriod[] {
  return isValidSchedule(inst.rateSchedule) ? inst.rateSchedule : legacyRateSchedule(inst);
}

/** Gives an old account its schedule. Already-migrated accounts are returned as-is. */
export function migrateInstrument(inst: FinancialInstrument): FinancialInstrument {
  if (isValidSchedule(inst.rateSchedule)) return inst;
  return { ...inst, rateSchedule: legacyRateSchedule(inst) };
}

/** Migrates every account of a portfolio (same object back if nothing to do). */
export function migratePortfolio<T extends { instruments?: FinancialInstrument[] }>(state: T): T {
  const list = state?.instruments;
  if (!Array.isArray(list) || list.every(i => isValidSchedule(i?.rateSchedule))) return state;
  return { ...state, instruments: list.map(i => (i && typeof i === "object" ? migrateInstrument(i) : i)) };
}

// ---------------------------------------------------------------------------
// Using a schedule
// ---------------------------------------------------------------------------

/** The period that applies on `day` (YYYY-MM-DD). */
export function periodOn(schedule: RatePeriod[], day: string): RatePeriod {
  const sorted = [...schedule].sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
  let current = sorted[0];
  for (const p of sorted) if (p.from <= day) current = p;
  return current;
}

/** Adds (or replaces, same start date) a period; periods stay sorted by date. */
export function withPeriod(schedule: RatePeriod[], period: RatePeriod): RatePeriod[] {
  return [...schedule.filter(p => p.from !== period.from), period].sort((a, b) =>
    a.from < b.from ? -1 : a.from > b.from ? 1 : 0
  );
}

// `x / 100` of a non-integer percent is not the double nearest to the decimal
// (0.9 / 100 !== 0.009). Normalizing keeps "0.9%" equal to the old literal 0.009.
const fraction = (pct: number) => Number((pct / 100).toFixed(12));

/**
 * One day of interest on `balance` under `period`.
 * Operation order mirrors the original formulas exactly (see header):
 *  - ACT/365 tiers:  portion * ((rate / 100) / 365)
 *  - ACT/360 tiers:  (portion * (rate / 100)) / 360
 *  - withholding:    (balance * w) / 365, and the day's interest never goes below 0
 */
export function dailyInterest(balance: number, period: RatePeriod): number {
  let gross = 0;
  let prevCap = 0;
  for (let i = 0; i < period.tiers.length; i++) {
    const tier = period.tiers[i];
    const isLast = i === period.tiers.length - 1 || tier.upTo === undefined;
    const top = isLast ? balance : Math.min(balance, tier.upTo!);
    // First tier is used as-is (the old code didn't clamp it); later slices never go below 0.
    const portion = i === 0 ? top : Math.max(0, top - prevCap);
    gross += period.dayCount === 360
      ? (portion * (tier.rate / 100)) / 360
      : portion * ((tier.rate / 100) / period.dayCount);
    if (isLast) break;
    prevCap = tier.upTo!;
  }
  if (!period.withholdingRate) return gross;
  const net = gross - (balance * fraction(period.withholdingRate)) / 365;
  return net < 0 ? 0 : net;
}

const localYmd = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

function parseLocalDate(s: string): Date {
  const [y, m, d] = s.slice(0, 10).split("-").map(Number);
  return new Date(y, (m || 1) - 1, d || 1);
}

/**
 * Balance and interest of an account on `targetDate`, simulated day by day from
 * its creation: that day's deposits/withdrawals first, then (except on the
 * creation day) the day's interest under the period in force, rounded to cents.
 */
export function accrueInstrument(
  inst: FinancialInstrument,
  transactions: Transaction[],
  targetDate: Date
): { currentBalance: number; totalInterestsEarned: number } {
  const schedule = rateScheduleOf(inst);
  const initDate = parseLocalDate(inst.createdDate);
  initDate.setHours(0, 0, 0, 0);

  const txsByDate: Record<string, Transaction[]> = {};
  [...transactions]
    .filter(tx => tx.instrumentId === inst.id)
    .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime())
    .forEach(t => {
      (txsByDate[t.date] ||= []).push(t);
    });

  let currentBalance = inst.initialBalance;
  let totalInterestsEarned = 0;
  const cursor = new Date(initDate);
  const end = new Date(targetDate);
  end.setHours(0, 0, 0, 0);
  if (cursor > end) return { currentBalance, totalInterestsEarned };

  // Cheap path for the common case of a single period.
  const single = schedule.length === 1 ? schedule[0] : null;

  while (cursor <= end) {
    const day = localYmd(cursor);
    for (const tx of txsByDate[day] || []) {
      if (tx.type === "DEPOSIT") currentBalance += tx.amount;
      else if (tx.type === "WITHDRAWAL") {
        currentBalance -= tx.amount;
        if (currentBalance < 0) currentBalance = 0;
      }
    }
    if (cursor.getTime() !== initDate.getTime()) {
      const interestToday = dailyInterest(currentBalance, single ?? periodOn(schedule, day));
      currentBalance += interestToday;
      totalInterestsEarned += interestToday;
    }
    // Daily capitalization to cents, like real Mexican savings accounts.
    currentBalance = Math.round(currentBalance * 100) / 100;
    cursor.setDate(cursor.getDate() + 1);
  }

  return {
    currentBalance: Math.round(currentBalance * 100) / 100,
    totalInterestsEarned: Math.round(totalInterestsEarned * 100) / 100
  };
}

// ---------------------------------------------------------------------------
// Display helpers
// ---------------------------------------------------------------------------

const pctLabel = (r: number) => `${Number(r.toFixed(4))}%`;
const moneyShort = (n: number) => `$${n.toLocaleString("es-MX", { maximumFractionDigits: 0 })}`;

/** "15% / 7% / 4.5%" or "13%". */
export function rateLabel(period: RatePeriod): string {
  return period.tiers.map(t => pctLabel(t.rate)).join(" / ");
}

/** Human lines describing each tier, e.g. "Hasta $25,000: 15%". */
export function tierLines(period: RatePeriod): string[] {
  if (period.tiers.length === 1) return [`Todo el saldo: ${pctLabel(period.tiers[0].rate)}`];
  let prev = 0;
  return period.tiers.map((t, i) => {
    const isLast = i === period.tiers.length - 1 || t.upTo === undefined;
    const line = isLast
      ? `Más de ${moneyShort(prev)}: ${pctLabel(t.rate)}`
      : prev === 0
      ? `Hasta ${moneyShort(t.upTo!)}: ${pctLabel(t.rate)}`
      : `${moneyShort(prev)} – ${moneyShort(t.upTo!)}: ${pctLabel(t.rate)}`;
    if (!isLast) prev = t.upTo!;
    return line;
  });
}

/** Rate earned by the NEXT peso deposited at `balance` (marginal rate). */
export function marginalRate(period: RatePeriod, balance: number): number {
  for (const t of period.tiers) {
    if (t.upTo === undefined || balance < t.upTo) return t.rate;
  }
  return period.tiers[period.tiers.length - 1].rate;
}

/** Old single-value fields kept in step with a period (read by older app versions and the AI). */
export function legacyFieldsFor(period: RatePeriod): Pick<FinancialInstrument, "annualRate" | "balanceCap" | "excessRate"> {
  const [first, second] = period.tiers;
  if (period.tiers.length === 2 && first.upTo !== undefined) {
    return { annualRate: first.rate, balanceCap: first.upTo, excessRate: second.rate };
  }
  return { annualRate: first.rate, balanceCap: undefined, excessRate: undefined };
}
