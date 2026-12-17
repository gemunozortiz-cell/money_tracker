/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { FinancialInstrument, InstrumentType, BitcoinPurchase, CustomAsset, CustomAssetPurchase, CreditCard, CreditCardExpense, Transaction, UserProfile, type ComputedCreditCard } from "../types";
import { cardPaymentStatus } from "../lib/cardDates";
import { EMPTY_STATE, DEMO_STATE, loadCachedPortfolioState, type PortfolioState } from "../lib/portfolioState";
import { useCloudSync } from "./useCloudSync";
import { applyLivePrices, loadLivePrices, mergeLivePrices, saveLivePrices, type LivePrices } from "../lib/livePrices";
import { todayLocalYmd, toLocalYmd } from "../lib/dates";

export type { SyncStatus, PortfolioVersion } from "./useCloudSync";
export type { PortfolioState } from "../lib/portfolioState";

// Parse YYYY-MM-DD as LOCAL midnight. Avoids the trap where `new Date("2026-05-22")`
// is parsed as UTC and shifts back one day in negative-offset zones (e.g. Mexico).
function parseLocalDate(yyyymmdd: string): Date {
  const [y, m, d] = yyyymmdd.split("-").map(Number);
  return new Date(y, (m || 1) - 1, d || 1);
}

/**
 * @param userId account id; `null` = local-only mode (no accounts);
 *               `undefined` = account not known yet (nothing is read or written).
 */
export function usePortfolioState(userId: string | null | undefined) {
  // `persisted` is what gets saved and synced. `state` is what the app sees:
  // the same portfolio priced with live (device-only) market prices.
  const [persisted, setState] = useState<PortfolioState>(() => loadCachedPortfolioState(userId));
  // Each account has its own device copy: if the account changes, switch copies
  // right away (never show or upload one account's data under another).
  const [copyOwner, setCopyOwner] = useState(userId);
  if (copyOwner !== userId) {
    setCopyOwner(userId);
    setState(loadCachedPortfolioState(userId));
  }
  const [livePrices, setLivePrices] = useState<LivePrices>(loadLivePrices);
  const state = useMemo(() => applyLivePrices(persisted, livePrices), [persisted, livePrices]);

  // === Supabase sync (see useCloudSync) — live prices never reach it ===
  const {
    syncStatus,
    lastSyncedAt,
    hasPendingChanges,
    syncNow,
    syncNotice,
    dismissSyncNotice,
    replacePortfolio,
    restoreVersion,
    listVersions
  } = useCloudSync(userId, persisted, setState);

  // Keep the last known prices on this device so the app opens with them.
  useEffect(() => {
    saveLivePrices(livePrices);
  }, [livePrices]);

  // Whole-portfolio replacements. Signed in, each one first saves a copy of the
  // current version to the cloud history (undo from "Restaurar versión").
  // Load the demo dataset (opt-in, for exploring the app). Keeps the user's profile.
  const resetToDemo = () => replacePortfolio({ ...DEMO_STATE, userProfile: persisted.userProfile }, "ejemplo");

  const clearAllData = () => replacePortfolio({ ...EMPTY_STATE, userProfile: persisted.userProfile }, "limpiar");

  /** Replace everything with a validated backup (see parseBackup). */
  const importBackup = (backup: PortfolioState) =>
    replacePortfolio({ ...backup, userProfile: backup.userProfile ?? persisted.userProfile }, "importar");

  // Modify Simulated Time Offset
  const setTimeOffset = (days: number) => {
    setState(prev => ({
      ...prev,
      currentDateOffsetDays: days
    }));
  };

  // INSTRUMENTS ACTIONS
  const addInstrument = (name: string, rate: number, initialBalance: number, balanceCap?: number, excessRate?: number) => {
    const newInst: FinancialInstrument = {
      id: `inst-${Date.now()}`,
      name,
      type: InstrumentType.DAILY_COMPOUND,
      initialBalance,
      currentBalance: initialBalance,
      annualRate: rate,
      createdDate: todayLocalYmd(),
      ...(balanceCap !== undefined ? { balanceCap } : {}),
      ...(excessRate !== undefined ? { excessRate } : {})
    };
    setState(prev => ({
      ...prev,
      instruments: [...prev.instruments, newInst]
    }));
  };

  // Edit name, rate, balanceCap and excessRate of an existing instrument.
  // Passing balanceCap as null clears the tiered config.
  const updateInstrumentDetails = (
    id: string,
    fields: { name?: string; annualRate?: number; balanceCap?: number | null; excessRate?: number | null }
  ) => {
    setState(prev => ({
      ...prev,
      instruments: prev.instruments.map(inst => {
        if (inst.id !== id) return inst;
        const next: FinancialInstrument = { ...inst };
        if (fields.name !== undefined) next.name = fields.name;
        if (fields.annualRate !== undefined) next.annualRate = fields.annualRate;
        if (fields.balanceCap === null) { delete next.balanceCap; delete next.excessRate; }
        else if (fields.balanceCap !== undefined) next.balanceCap = fields.balanceCap;
        if (fields.excessRate === null) delete next.excessRate;
        else if (fields.excessRate !== undefined) next.excessRate = fields.excessRate;
        return next;
      })
    }));
  };

  // Onboarding profile
  const setUserProfile = (profile: UserProfile) => {
    setState(prev => ({ ...prev, userProfile: profile }));
  };

  // Cash / wallet account: an instrument with 0% rate and isCash flag.
  // Reuses the whole deposit/withdrawal/history machinery.
  const addCashAccount = (name: string, initialBalance: number) => {
    const newInst: FinancialInstrument = {
      id: `cash-${Date.now()}`,
      name,
      type: InstrumentType.OTHER,
      initialBalance,
      currentBalance: initialBalance,
      annualRate: 0,
      createdDate: todayLocalYmd(),
      isCash: true
    };
    setState(prev => ({
      ...prev,
      instruments: [...prev.instruments, newInst]
    }));
  };

  const deleteInstrument = (id: string) => {
    setState(prev => ({
      ...prev,
      instruments: prev.instruments.filter(inst => inst.id !== id),
      transactions: prev.transactions.filter(tx => tx.instrumentId !== id)
    }));
  };

  const addTransaction = (instrumentId: string, type: "DEPOSIT" | "WITHDRAWAL", amount: number, concept?: string, customDate?: string) => {
    const tx: Transaction = {
      id: `tx-${Date.now()}`,
      instrumentId,
      type,
      amount,
      date: customDate || todayLocalYmd(),
      concept: type === "WITHDRAWAL" ? (concept || "Retiro general") : concept
    };
    setState(prev => ({
      ...prev,
      transactions: [tx, ...prev.transactions]
    }));
  };

  // BITCOIN ACTIONS
  const addBitcoinPurchase = (date: string, montoMXN: number, cantidadBTC: number) => {
    const price = Math.round(montoMXN / cantidadBTC);
    const newBuy: BitcoinPurchase = {
      id: `btc-${Date.now()}`,
      date,
      montoMXN,
      cantidadBTC,
      purchasePricePerBTC: price
    };
    setState(prev => ({
      ...prev,
      btcPurchases: [newBuy, ...prev.btcPurchases]
    }));
  };

  const deleteBitcoinPurchase = (id: string) => {
    setState(prev => ({
      ...prev,
      btcPurchases: prev.btcPurchases.filter(p => p.id !== id)
    }));
  };

  // CREDIT CARDS ACTIONS
  const addCreditCard = (name: string, creditLimit: number, cutoffDay: number, paymentDueDay: number) => {
    const card: CreditCard = {
      id: `cc-${Date.now()}`,
      name,
      creditLimit,
      cutoffDay,
      paymentDueDay,
      currentBalance: 0
    };
    setState(prev => ({
      ...prev,
      creditCards: [...prev.creditCards, card]
    }));
  };

  const deleteCreditCard = (id: string) => {
    setState(prev => ({
      ...prev,
      creditCards: prev.creditCards.filter(cc => cc.id !== id),
      cardExpenses: prev.cardExpenses.filter(ex => ex.cardId !== id)
    }));
  };

  // Returns the new expense id so the caller can fire async AI categorization
  // and route the response back into setCardExpenseCategory.
  const addCardExpense = (cardId: string, concept: string, amount: number, date: string, category?: string, msiMonths?: number): string => {
    const id = `ccex-${Date.now()}`;
    const expense: CreditCardExpense = {
      id,
      cardId,
      concept,
      amount,
      date,
      category,
      ...(msiMonths && msiMonths > 1 ? { msiMonths } : {})
    };
    setState(prev => {
      // If the card has a manual balance override, the auto-sum of expenses is
      // bypassed — so a new charge would NOT show in the balance. Increment the
      // manual balance by the charge amount so the new cargo is reflected.
      const creditCards = prev.creditCards.map(cc =>
        cc.id === cardId && cc.manualBalance !== undefined
          ? { ...cc, manualBalance: Math.round((cc.manualBalance + amount) * 100) / 100 }
          : cc
      );
      return {
        ...prev,
        creditCards,
        cardExpenses: [expense, ...prev.cardExpenses]
      };
    });
    return id;
  };

  const deleteCardExpense = (id: string) => {
    setState(prev => {
      const removed = prev.cardExpenses.find(ex => ex.id === id);
      // Keep manual balance in sync when deleting a charge from a manual-balance card
      const creditCards = removed
        ? prev.creditCards.map(cc =>
            cc.id === removed.cardId && cc.manualBalance !== undefined
              ? { ...cc, manualBalance: Math.max(0, Math.round((cc.manualBalance - removed.amount) * 100) / 100) }
              : cc
          )
        : prev.creditCards;
      return {
        ...prev,
        creditCards,
        cardExpenses: prev.cardExpenses.filter(ex => ex.id !== id)
      };
    });
  };

  // Manual override OR async write from /api/categorize-expense
  const setCardExpenseCategory = (id: string, category: string) => {
    setState(prev => ({
      ...prev,
      cardExpenses: prev.cardExpenses.map(ex => ex.id === id ? { ...ex, category } : ex)
    }));
  };

  // Bulk-update categories returned from the batch endpoint
  const applyCategoryBatch = (results: Record<string, string>) => {
    setState(prev => ({
      ...prev,
      cardExpenses: prev.cardExpenses.map(ex =>
        results[ex.id] ? { ...ex, category: results[ex.id] } : ex
      )
    }));
  };

  const payCreditCard = (cardId: string, amountPaid: number) => {
    setState(prev => {
      const card = prev.creditCards.find(cc => cc.id === cardId);
      if (!card) return prev;

      // Find current active balance
      const expenses = prev.cardExpenses.filter(ex => ex.cardId === cardId);
      const prevBalance = card.manualBalance !== undefined ? card.manualBalance : expenses.reduce((acc, ex) => acc + ex.amount, 0);
      const remainingBalance = Math.max(0, prevBalance - amountPaid);

      return {
        ...prev,
        creditCards: prev.creditCards.map(cc => {
          if (cc.id === cardId) {
            // No date bookkeeping here: whether the period is paid is derived
            // from the balance (lib/cardDates), so a partial payment stays "faltan $X".
            return {
              ...cc,
              manualBalance: remainingBalance
            };
          }
          return cc;
        }),
        // Add a payment entry to transaction history (negative expanse reduces balance dynamically if they remove manualBalance)
        cardExpenses: [
          {
            id: `ccex-pay-${Date.now()}`,
            cardId,
            concept: `Pago Registrado (${new Date().toLocaleDateString("es-MX", { day: "numeric", month: "short" })})`,
            amount: -amountPaid,
            date: todayLocalYmd()
          },
          ...prev.cardExpenses
        ]
      };
    });
  };

  const updateCreditCardBalance = (cardId: string, customBalance: number) => {
    setState(prev => ({
      ...prev,
      creditCards: prev.creditCards.map(cc => {
        if (cc.id === cardId) {
          return {
            ...cc,
            manualBalance: customBalance
          };
        }
        return cc;
      })
    }));
  };

  // "Ya lo pagué": mark every statement due on or before `dueDate` as paid
  // (for payments made outside the app). `null` removes the mark.
  const setCardPaidDueDate = (cardId: string, dueDate: string | null) => {
    setState(prev => ({
      ...prev,
      creditCards: prev.creditCards.map(cc => {
        if (cc.id !== cardId) return cc;
        const { paidDueDate: _old, ...rest } = cc;
        return dueDate ? { ...rest, paidDueDate: dueDate } : rest;
      })
    }));
  };

  // Edit cutoff/payment days, limit and name of an existing card (fix mistakes after creation)
  const updateCreditCardDetails = (
    cardId: string,
    fields: Partial<Pick<CreditCard, "name" | "creditLimit" | "cutoffDay" | "paymentDueDay">>
  ) => {
    setState(prev => ({
      ...prev,
      creditCards: prev.creditCards.map(cc => (cc.id === cardId ? { ...cc, ...fields } : cc))
    }));
  };

  // CUSTOM ASSETS ACTIONS
  const addCustomAsset = (name: string, symbol: string, type: string, initialPriceMxn: number, initialPriceUsd: number) => {
    const asset: CustomAsset = {
      id: `asset-${Date.now()}`,
      name,
      symbol: symbol.toUpperCase(),
      type,
      livePriceMxn: initialPriceMxn,
      livePriceUsd: initialPriceUsd
    };
    setState(prev => ({
      ...prev,
      customAssets: [...(prev.customAssets || []), asset]
    }));
  };

  const deleteCustomAsset = (id: string) => {
    setState(prev => ({
      ...prev,
      customAssets: (prev.customAssets || []).filter(a => a.id !== id),
      customAssetPurchases: (prev.customAssetPurchases || []).filter(p => p.assetId !== id)
    }));
  };

  const addCustomAssetPurchase = (assetId: string, date: string, montoMXN: number, cantidadUnits: number) => {
    const asset = state.customAssets?.find(a => a.id === assetId);
    if (!asset) return;
    const purchasePrice = cantidadUnits > 0 ? Math.round((montoMXN / cantidadUnits) * 100) / 100 : 0;
    const newPurchase: CustomAssetPurchase = {
      id: `buy-${Date.now()}`,
      assetId,
      date,
      montoMXN,
      cantidadUnits,
      purchasePricePerUnit: purchasePrice
    };
    setState(prev => ({
      ...prev,
      customAssetPurchases: [newPurchase, ...(prev.customAssetPurchases || [])]
    }));
  };

  const deleteCustomAssetPurchase = (id: string) => {
    setState(prev => ({
      ...prev,
      customAssetPurchases: (prev.customAssetPurchases || []).filter(p => p.id !== id)
    }));
  };

  // Live market prices: device-only, never written into the synced portfolio (ticket 04).
  const updateCustomAssetPrices = useCallback((pricesMap: LivePrices) => {
    setLivePrices(prev => mergeLivePrices(prev, pricesMap));
  }, []);

  // HELPERS FOR DYNAMICS & CAPITALIZATION
  // Calculates exactly what has been earned for compound interest daily
  // Takes into account historical deposits and withdrawals made at their respective dates
  const getSimulatedDate = (): Date => {
    const d = new Date();
    d.setDate(d.getDate() + state.currentDateOffsetDays);
    return d;
  };

  const calculateAccruedStateOfInstrument = (inst: FinancialInstrument, targetDate: Date) => {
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
  };

  // Compile calculations to show current portfolio values
  const getComputedBalances = (simulatedTargetDate: Date) => {
    // 1. Daily compound instruments
    const computedInstruments = state.instruments.map(inst => {
      const { currentBalance, totalInterestsEarned } = calculateAccruedStateOfInstrument(inst, simulatedTargetDate);
      return {
        ...inst,
        currentBalance,
        totalInterestsEarned
      };
    });

    const totalTasaDiariaMxn = computedInstruments.reduce((acc, inst) => acc + inst.currentBalance, 0);
    const totalInteresesGanadosMxn = computedInstruments.reduce((acc, inst) => acc + inst.totalInterestsEarned, 0);

    // 2. Bitcoin purchase summary
    const totalBtc = state.btcPurchases.reduce((acc, buy) => acc + buy.cantidadBTC, 0);
    const totalBtcInvestedMxn = state.btcPurchases.reduce((acc, buy) => acc + buy.montoMXN, 0);

    // 2.5. Custom Variable Assets summary
    const computedCustomAssets = (state.customAssets || []).map(asset => {
      const purchases = (state.customAssetPurchases || []).filter(p => p.assetId === asset.id);
      const totalUnits = purchases.reduce((acc, p) => acc + p.cantidadUnits, 0);
      const totalInvestedMxn = purchases.reduce((acc, p) => acc + p.montoMXN, 0);
      const currentValuationMxn = totalUnits * asset.livePriceMxn;
      const currentValuationUsd = totalUnits * asset.livePriceUsd;
      const profitMxn = currentValuationMxn - totalInvestedMxn;
      const profitPercent = totalInvestedMxn > 0 ? (profitMxn / totalInvestedMxn) * 100 : 0;
      return {
        ...asset,
        purchases,
        totalUnits,
        totalInvestedMxn,
        currentValuationMxn,
        currentValuationUsd,
        profitMxn,
        profitPercent
      };
    });

    const totalCustomAssetsValuationMxn = computedCustomAssets.reduce((acc, asset) => acc + asset.currentValuationMxn, 0);
    const totalCustomAssetsInvestedMxn = computedCustomAssets.reduce((acc, asset) => acc + asset.totalInvestedMxn, 0);

    // 3. Credit cards totals
    const todayYmd = toLocalYmd(simulatedTargetDate);
    const computedCreditCards: ComputedCreditCard[] = state.creditCards.map(cc => {
      // Filter expenses corresponding to this card
      const expenses = state.cardExpenses.filter(ex => ex.cardId === cc.id);
      const usedBalance = cc.manualBalance !== undefined ? cc.manualBalance : expenses.reduce((acc, ex) => acc + ex.amount, 0);
      const currentBalance = Math.round(usedBalance * 100) / 100;
      return {
        ...cc,
        currentBalance,
        // The ONE payment status every screen shows (see lib/cardDates).
        payment: cardPaymentStatus(cc, currentBalance, expenses, todayYmd)
      };
    });

    const totalDeudaTdcMxn = computedCreditCards.reduce((acc, cc) => acc + cc.currentBalance, 0);

    return {
      computedInstruments,
      totalTasaDiariaMxn,
      totalInteresesGanadosMxn,
      totalBtc,
      totalBtcInvestedMxn,
      computedCustomAssets,
      totalCustomAssetsValuationMxn,
      totalCustomAssetsInvestedMxn,
      computedCreditCards,
      totalDeudaTdcMxn
    };
  };

  // Historical net worth series — used by the portfolio chart.
  // btcHistory: array of { date: YYYY-MM-DD, priceMxn }. Use null/empty for "use current price for all days".
  // stockHistory: { [symbol]: [{ date, priceUsd }] }. Same fallback.
  // currentBtcMxn / usdMxn / currentStockMxn used as fallback when no historical price for a given day.
  const getHistoricalNetWorth = (
    daysBack: number,
    btcHistory: { date: string; priceMxn: number }[] | null,
    stockHistory: Record<string, { date: string; priceUsd: number }[]> | null,
    currentBtcMxn: number,
    currentUsdMxn: number
  ) => {
    const series: { date: string; netWorth: number; liquidity: number; investments: number; debt: number }[] = [];
    const today = getSimulatedDate();
    today.setHours(0, 0, 0, 0);

    // Index btc history by date for O(1) lookup, fill gaps via last-known
    const btcByDate: Record<string, number> = {};
    if (btcHistory && btcHistory.length > 0) {
      btcHistory.forEach(p => { btcByDate[p.date] = p.priceMxn; });
    }
    const stocksByDate: Record<string, Record<string, number>> = {}; // symbol -> date -> priceUsd
    if (stockHistory) {
      Object.entries(stockHistory).forEach(([sym, points]) => {
        stocksByDate[sym] = {};
        points.forEach(p => { stocksByDate[sym][p.date] = p.priceUsd; });
      });
    }

    const lookupBtc = (dStr: string): number => {
      if (btcByDate[dStr] != null) return btcByDate[dStr];
      // Fall back to last known historical price before this date
      if (btcHistory && btcHistory.length > 0) {
        for (let i = btcHistory.length - 1; i >= 0; i--) {
          if (btcHistory[i].date <= dStr) return btcHistory[i].priceMxn;
        }
        return btcHistory[0].priceMxn;
      }
      return currentBtcMxn;
    };

    const lookupStockUsd = (sym: string, dStr: string): number | null => {
      const tbl = stocksByDate[sym];
      if (tbl && tbl[dStr] != null) return tbl[dStr];
      if (stockHistory?.[sym]?.length) {
        const arr = stockHistory[sym];
        for (let i = arr.length - 1; i >= 0; i--) {
          if (arr[i].date <= dStr) return arr[i].priceUsd;
        }
        return arr[0].priceUsd;
      }
      return null;
    };

    for (let i = daysBack; i >= 0; i--) {
      const day = new Date(today);
      day.setDate(today.getDate() - i);
      day.setHours(0, 0, 0, 0);
      // Local YYYY-MM-DD (toISOString would shift to UTC, desfasando la serie un día en MX)
      const dStr = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;

      // 1) Liquidity: sum of instrument balances accrued to this day
      let liquidity = 0;
      state.instruments.forEach(inst => {
        const created = parseLocalDate(inst.createdDate);
        created.setHours(0, 0, 0, 0);
        if (created > day) return; // not yet created
        const { currentBalance } = calculateAccruedStateOfInstrument(inst, day);
        liquidity += currentBalance;
      });

      // 2) BTC valuation: total BTC purchased on/before this day × historical BTC price that day
      const btcOnDay = state.btcPurchases
        .filter(p => p.date <= dStr)
        .reduce((acc, p) => acc + p.cantidadBTC, 0);
      const btcValue = btcOnDay * lookupBtc(dStr);

      // 3) Custom assets valuation: per-symbol units on/before that day × historical USD price * USD/MXN
      let customValue = 0;
      (state.customAssets || []).forEach(asset => {
        const units = (state.customAssetPurchases || [])
          .filter(p => p.assetId === asset.id && p.date <= dStr)
          .reduce((acc, p) => acc + p.cantidadUnits, 0);
        if (units === 0) return;
        const priceUsd = lookupStockUsd(asset.symbol, dStr);
        if (priceUsd != null) {
          customValue += units * priceUsd * currentUsdMxn;
        } else {
          // No historical price for this symbol — use current MXN price as approximation
          customValue += units * asset.livePriceMxn;
        }
      });

      // 4) Debt: cumulative card expenses up to this day (positive amounts only count as debt;
      //    payments are stored as negative amounts so net works correctly).
      const debt = Math.max(0, state.cardExpenses
        .filter(ex => ex.date <= dStr)
        .reduce((acc, ex) => acc + ex.amount, 0));

      const investments = btcValue + customValue;
      const netWorth = liquidity + investments - debt;
      series.push({ date: dStr, netWorth, liquidity, investments, debt });
    }

    return series;
  };

  return {
    state,
    getSimulatedDate,
    getComputedBalances,
    getHistoricalNetWorth,
    setTimeOffset,
    resetToDemo,
    clearAllData,
    importBackup,
    restoreVersion,
    listVersions,
    addInstrument,
    addCashAccount,
    updateInstrumentDetails,
    setUserProfile,
    deleteInstrument,
    addTransaction,
    addBitcoinPurchase,
    deleteBitcoinPurchase,
    addCustomAsset,
    deleteCustomAsset,
    addCustomAssetPurchase,
    deleteCustomAssetPurchase,
    updateCustomAssetPrices,
    addCreditCard,
    deleteCreditCard,
    addCardExpense,
    deleteCardExpense,
    setCardExpenseCategory,
    applyCategoryBatch,
    payCreditCard,
    updateCreditCardBalance,
    setCardPaidDueDate,
    updateCreditCardDetails,
    // Sync info
    syncStatus,
    lastSyncedAt,
    hasPendingChanges,
    syncNow,
    syncNotice,
    dismissSyncNotice
  };
}
