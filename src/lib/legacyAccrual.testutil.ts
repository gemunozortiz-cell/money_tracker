/**
 * VERBATIM copy of the interest calculation as it was before configurable rates
 * (usePortfolioState.calculateAccruedStateOfInstrument at commit 878b5db), used
 * ONLY by tests to prove the new engine gives the same cents. Do not "fix" it.
 */
import type { FinancialInstrument, Transaction } from "../types";

function parseLocalDate(yyyymmdd: string): Date {
  const [y, m, d] = yyyymmdd.split("-").map(Number);
  return new Date(y, (m || 1) - 1, d || 1);
}

export function legacyAccrue(inst: FinancialInstrument, transactions: Transaction[], targetDate: Date) {
  const state = { transactions };
    const initDate = parseLocalDate(inst.createdDate);
    initDate.setHours(0, 0, 0, 0); // Align initDate to midnight
    const rate = inst.annualRate || 0;
    const dailyRate = (rate / 100) / 365;

    // Filter transactions chronologically for this instrument
    const instTxs = [...state.transactions]
      .filter(tx => tx.instrumentId === inst.id)
      .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());

    // We start modeling day-by-day from the creation date up to the targetDate
    let currentBalance = inst.initialBalance;
    let totalInterestsEarned = 0;
    
    // Day tracker
    const cursor = new Date(initDate);
    // Align time to midnight
    cursor.setHours(0, 0, 0, 0);
    const end = new Date(targetDate);
    end.setHours(0, 0, 0, 0);

    if (cursor > end) {
      return { currentBalance, totalInterestsEarned };
    }

    // Map txs by date for faster lookup [YYYY-MM-DD]: Array of txs
    const txsByDate: { [key: string]: Transaction[] } = {};
    instTxs.forEach(t => {
      const dStr = t.date; // YYYY-MM-DD
      if (!txsByDate[dStr]) txsByDate[dStr] = [];
      txsByDate[dStr].push(t);
    });

    // Simulate each day sequentially
    while (cursor <= end) {
      // Format as LOCAL YYYY-MM-DD (NOT toISOString, which shifts to UTC and
      // misaligns transaction matching by one day in negative-offset zones).
      const cursorStr = `${cursor.getFullYear()}-${String(cursor.getMonth() + 1).padStart(2, "0")}-${String(cursor.getDate()).padStart(2, "0")}`;

      // 1. Process any transactions made ON this day (before daily compounding handles at end of day)
      const daysTxs = txsByDate[cursorStr] || [];
      daysTxs.forEach(tx => {
        if (tx.type === "DEPOSIT") {
          currentBalance += tx.amount;
        } else if (tx.type === "WITHDRAWAL") {
          currentBalance -= tx.amount;
          if (currentBalance < 0) currentBalance = 0; // Safeguard
        }
      });

      // 2. Compute compound interest for today
      let interestToday = 0;
      const isInitialDay = cursor.getTime() === initDate.getTime();

      if (!isInitialDay) {
        if (inst.id === "inst-revolut" || inst.name.toLowerCase().includes("revolut")) {
          // Revolut Tiered Rates:
          // Hasta $25,000 -> 15.00% Anual (ACT/360)
          // $25,000 a $1,000,000 -> 7.00% Anual (ACT/360)
          // Excedente superior a $1,000,000 -> 4.50% Anual (ACT/360)
          const tier1Limit = 25000;
          const tier2Limit = 1000000;
          const rate1 = 15;
          const rate2 = 7;
          const rate3 = 4.5;

          let grossInterestDaily = 0;
          if (currentBalance <= tier1Limit) {
            grossInterestDaily = (currentBalance * (rate1 / 100)) / 360;
          } else if (currentBalance <= tier2Limit) {
            grossInterestDaily = ((tier1Limit * (rate1 / 100)) / 360) +
                                 (((currentBalance - tier1Limit) * (rate2 / 100)) / 360);
          } else {
            grossInterestDaily = ((tier1Limit * (rate1 / 100)) / 360) +
                                 (((tier2Limit - tier1Limit) * (rate2 / 100)) / 360) +
                                 (((currentBalance - tier2Limit) * (rate3 / 100)) / 360);
          }

          // 0.90% annual withholding tax (Retención fiscal mexicano) on balance (ACT/365)
          const dailyWithholding = (currentBalance * 0.009) / 365;

          interestToday = grossInterestDaily - dailyWithholding;
          if (interestToday < 0) interestToday = 0;
        } else if (inst.balanceCap !== undefined && inst.balanceCap > 0) {
          // Tiered: up to cap earns annualRate, excess earns excessRate.
          const capped = Math.min(currentBalance, inst.balanceCap);
          const excess = Math.max(0, currentBalance - inst.balanceCap);
          const excessR = (inst.excessRate || 0) / 100 / 365;
          interestToday = capped * dailyRate + excess * excessR;
        } else {
          interestToday = currentBalance * dailyRate;
        }
        currentBalance += interestToday;
        totalInterestsEarned += interestToday;
      }

      // Round to cents at the end of each day, mirroring how real Mexican
      // savings accounts (Nu, Revolut, SOFIPOs) capitalize daily. This makes
      // the result deterministic and avoids float drift across renders.
      currentBalance = Math.round(currentBalance * 100) / 100;

      // Advance 1 day
      cursor.setDate(cursor.getDate() + 1);
    }

    // Total interest = final balance minus initial principal minus net deposits,
    // recomputed cleanly to avoid separate float accumulation drift.
    totalInterestsEarned = Math.round(totalInterestsEarned * 100) / 100;

    return {
      currentBalance: Math.round(currentBalance * 100) / 100,
      totalInterestsEarned: Math.round(totalInterestsEarned * 100) / 100
    };
}
