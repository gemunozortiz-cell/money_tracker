import { describe, expect, it } from "vitest";
import { InstrumentType, type FinancialInstrument, type Transaction } from "../types";
import { legacyAccrue } from "./legacyAccrual.testutil";
import {
  accrueInstrument,
  dailyInterest,
  legacyFieldsFor,
  marginalRate,
  migrateInstrument,
  migratePortfolio,
  periodOn,
  rateLabel,
  REVOLUT_LEGACY_PERIOD,
  tierLines,
  withPeriod,
  type RatePeriod
} from "./rates";

const inst = (over: Partial<FinancialInstrument>): FinancialInstrument => ({
  id: "i1",
  name: "Cuenta",
  type: InstrumentType.DAILY_COMPOUND,
  initialBalance: 10000,
  currentBalance: 0,
  annualRate: 10,
  createdDate: "2026-01-01",
  ...over
});

const d = (s: string) => {
  const [y, m, dd] = s.split("-").map(Number);
  return new Date(y, m - 1, dd, 15, 30); // mid-day, like the app's simulated date
};

// Deterministic pseudo-random numbers (same cases every run).
function rng(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };
}

describe("migración: mismos centavos que el cálculo anterior", () => {
  it("Revolut se migra a sus tramos 15/7/4.5, ACT/360, retención 0.9%", () => {
    const m = migrateInstrument(inst({ id: "inst-revolut", name: "Revolut" }));
    expect(m.rateSchedule).toEqual([{ from: "2026-01-01", ...REVOLUT_LEGACY_PERIOD }]);
    // also matched by name, as before
    expect(migrateInstrument(inst({ id: "x", name: "Mi REVOLUT" })).rateSchedule![0].dayCount).toBe(360);
  });

  it("caja con límite (Nu Turbo) y tasa única se migran con sus mismos números", () => {
    expect(migrateInstrument(inst({ annualRate: 13, balanceCap: 25000, excessRate: 0 })).rateSchedule).toEqual([
      { from: "2026-01-01", tiers: [{ upTo: 25000, rate: 13 }, { rate: 0 }], dayCount: 365 }
    ]);
    expect(migrateInstrument(inst({ annualRate: 9.5 })).rateSchedule).toEqual([
      { from: "2026-01-01", tiers: [{ rate: 9.5 }], dayCount: 365 }
    ]);
  });

  it("migrar dos veces no cambia nada y un portafolio ya migrado se devuelve igual", () => {
    const once = migrateInstrument(inst({ name: "Revolut" }));
    expect(migrateInstrument(once)).toBe(once);
    const p = { instruments: [once] };
    expect(migratePortfolio(p)).toBe(p);
  });

  it("después de migrar, renombrar la cuenta no cambia su cálculo", () => {
    const m = migrateInstrument(inst({ id: "a", name: "Revolut", initialBalance: 50000 }));
    const renamed = { ...m, name: "Ahorro principal" };
    expect(accrueInstrument(renamed, [], d("2026-06-30"))).toEqual(accrueInstrument(m, [], d("2026-06-30")));
    expect(accrueInstrument(renamed, [], d("2026-06-30"))).toEqual(legacyAccrue(inst({ id: "a", name: "Revolut", initialBalance: 50000 }), [], d("2026-06-30")));
  });

  it("aleatorio: saldos e intereses idénticos al centavo, hoy y en fechas pasadas/futuras", () => {
    const rand = rng(20261217);
    const pick = <T,>(xs: T[]) => xs[Math.floor(rand() * xs.length)];
    let compared = 0;
    for (let n = 0; n < 160; n++) {
      const kind = n % 4;
      const base = inst({
        id: kind === 0 ? "inst-revolut" : `i${n}`,
        name: kind === 0 ? "Revolut" : pick(["Nu", "Mercado Pago", "Cetes", "Efectivo"]),
        initialBalance: pick([0, 1000, 24999.99, 25000, 25000.01, 36500, 999999.99, 1000000, 1200000.5, Math.round(rand() * 2_000_000) / 100]),
        annualRate: pick([0, 7, 9.5, 10, 13, 14.75, 15]),
        createdDate: pick(["2025-11-03", "2026-01-01", "2026-02-28", "2026-03-15"]),
        ...(kind === 2 ? { balanceCap: pick([10000, 25000, 50000]), excessRate: pick([0, 5, 6.5]) } : {})
      });
      const txs: Transaction[] = [];
      for (let k = 0; k < 12; k++) {
        const day = `2026-${String(1 + Math.floor(rand() * 11)).padStart(2, "0")}-${String(1 + Math.floor(rand() * 28)).padStart(2, "0")}`;
        txs.push({
          id: `t${n}-${k}`,
          instrumentId: base.id,
          type: rand() < 0.65 ? "DEPOSIT" : "WITHDRAWAL",
          amount: pick([100, 500.5, 1234.56, 25000, 30000, 0.01, Math.round(rand() * 5_000_000) / 100]),
          date: day
        });
      }
      const migrated = migrateInstrument(base);
      for (const target of ["2025-12-31", "2026-03-01", "2026-07-15", "2026-12-17", "2027-02-28"]) {
        expect(accrueInstrument(migrated, txs, d(target)), `${base.name} ${target}`).toEqual(legacyAccrue(base, txs, d(target)));
        compared++;
      }
    }
    expect(compared).toBe(800);
  });
});

describe("tasas con vigencia", () => {
  const p10: RatePeriod = { from: "2026-01-01", tiers: [{ rate: 10 }], dayCount: 365 };
  const p20: RatePeriod = { from: "2026-07-01", tiers: [{ rate: 20 }], dayCount: 365 };

  it("cada día usa el periodo vigente; antes del primero aplica el primero", () => {
    const s = [p20, p10];
    expect(periodOn(s, "2025-12-31")).toBe(p10);
    expect(periodOn(s, "2026-06-30")).toBe(p10);
    expect(periodOn(s, "2026-07-01")).toBe(p20);
  });

  it("cambiar la tasa no reescribe los intereses de antes de la fecha", () => {
    const a = inst({ rateSchedule: [p10] });
    const b = inst({ rateSchedule: withPeriod([p10], p20) });
    expect(accrueInstrument(b, [], d("2026-06-30"))).toEqual(accrueInstrument(a, [], d("2026-06-30")));
    const after = accrueInstrument(b, [], d("2026-07-31")).currentBalance;
    expect(after).toBeGreaterThan(accrueInstrument(a, [], d("2026-07-31")).currentBalance);
  });

  it("guardar otra tasa con la misma fecha reemplaza ese periodo", () => {
    const s = withPeriod(withPeriod([p10], p20), { ...p20, tiers: [{ rate: 12 }] });
    expect(s.map(p => [p.from, p.tiers[0].rate])).toEqual([["2026-01-01", 10], ["2026-07-01", 12]]);
  });
});

describe("cálculo diario y textos", () => {
  const revolut: RatePeriod = { from: "2026-01-01", ...REVOLUT_LEGACY_PERIOD };

  it("tramos y retención", () => {
    // 25,000 al 15% ACT/360 menos 0.9% ACT/365
    expect(dailyInterest(25000, revolut)).toBeCloseTo(25000 * 0.15 / 360 - 25000 * 0.009 / 365, 10);
    expect(dailyInterest(0, revolut)).toBe(0);
  });

  it("etiquetas y tasa marginal", () => {
    expect(rateLabel(revolut)).toBe("15% / 7% / 4.5%");
    expect(tierLines(revolut)).toEqual(["Hasta $25,000: 15%", "$25,000 – $1,000,000: 7%", "Más de $1,000,000: 4.5%"]);
    expect(marginalRate(revolut, 1000)).toBe(15);
    expect(marginalRate(revolut, 25000)).toBe(7);
    expect(marginalRate(revolut, 2_000_000)).toBe(4.5);
  });

  it("los campos viejos siguen el periodo actual", () => {
    expect(legacyFieldsFor({ from: "x", tiers: [{ upTo: 25000, rate: 13 }, { rate: 0 }], dayCount: 365 })).toEqual({ annualRate: 13, balanceCap: 25000, excessRate: 0 });
    expect(legacyFieldsFor(revolut)).toEqual({ annualRate: 15, balanceCap: undefined, excessRate: undefined });
  });
});
