import { describe, it, expect } from "vitest";
import { mergeLocalAdditions } from "./mergePortfolio";
import { EMPTY_STATE, type PortfolioState } from "./portfolioState";

const S = (over: Partial<PortfolioState> = {}): PortfolioState => ({ ...EMPTY_STATE, ...over });
const exp = (id: string, amount = 10) => ({ id, cardId: "c1", concept: id, amount, date: "2026-12-01" });
const inst = (id: string, currentBalance = 100) => ({
  id, name: id, type: "DAILY_COMPOUND" as any, initialBalance: 100, currentBalance, annualRate: 10, createdDate: "2026-01-01",
});

describe("mergeLocalAdditions", () => {
  it("sin cambios locales: el resultado es exactamente la nube", () => {
    const base = S({ cardExpenses: [exp("a")] });
    const cloud = S({ cardExpenses: [exp("b"), exp("a")] });
    const r = mergeLocalAdditions(base, base, cloud);
    expect(r.state).toEqual(cloud);
    expect(r.keptLocalAdditions).toBe(0);
    expect(r.droppedLocalEdits).toBe(0);
  });

  it("conserva lo agregado en el dispositivo y lo agregado en la nube", () => {
    const base = S({ cardExpenses: [exp("a")] });
    const local = S({ cardExpenses: [exp("offline"), exp("a")] });
    const cloud = S({ cardExpenses: [exp("otro-dispositivo"), exp("a")] });
    const r = mergeLocalAdditions(base, local, cloud);
    expect(r.state.cardExpenses.map(e => e.id)).toEqual(["offline", "otro-dispositivo", "a"]);
    expect(r.keptLocalAdditions).toBe(1);
  });

  it("respeta dónde agrega la app: gastos al principio, cuentas al final", () => {
    const base = S();
    const local = S({ instruments: [inst("nueva")], transactions: [{ id: "tx-new" } as any] });
    const cloud = S({ instruments: [inst("vieja")], transactions: [{ id: "tx-old" } as any] });
    const r = mergeLocalAdditions(base, local, cloud);
    expect(r.state.instruments.map(i => i.id)).toEqual(["vieja", "nueva"]);
    expect(r.state.transactions.map(t => t.id)).toEqual(["tx-new", "tx-old"]);
  });

  it("si el dispositivo traía algo viejo que la nube ya borró, NO lo revive", () => {
    const base = S({ cardExpenses: [exp("borrado-en-otro-lado")] });
    const local = base;
    const cloud = S({ cardExpenses: [] });
    expect(mergeLocalAdditions(base, local, cloud).state.cardExpenses).toEqual([]);
  });

  it("ediciones o borrados locales de cosas existentes pierden contra la nube y se cuentan", () => {
    const base = S({ instruments: [inst("x", 100)], cardExpenses: [exp("a"), exp("b")] });
    const local = S({ instruments: [inst("x", 999)], cardExpenses: [exp("a")] }); // editó x, borró b
    const cloud = base;
    const r = mergeLocalAdditions(base, local, cloud);
    expect(r.state).toEqual(cloud);
    expect(r.droppedLocalEdits).toBe(2);
  });

  it("una edición local que la nube ya tiene (p. ej. el eco de mi propio guardado) NO cuenta como perdida", () => {
    const base = S({ instruments: [inst("x", 100)], cardExpenses: [exp("a")] });
    const local = S({ instruments: [inst("x", 999)], cardExpenses: [] }); // editó x, borró a
    const cloud = local; // ya se guardó
    expect(mergeLocalAdditions(base, local, cloud).droppedLocalEdits).toBe(0);
  });

  it("no duplica algo que ya llegó a la nube por otro camino", () => {
    const base = S();
    const local = S({ cardExpenses: [exp("mismo")] });
    const cloud = S({ cardExpenses: [exp("mismo")] });
    const r = mergeLocalAdditions(base, local, cloud);
    expect(r.state.cardExpenses).toHaveLength(1);
    expect(r.keptLocalAdditions).toBe(0);
  });

  it("dispositivo vacío (caché borrado) nunca vacía la nube", () => {
    const empty = S();
    const cloud = S({ instruments: [inst("x")], cardExpenses: [exp("a")] });
    expect(mergeLocalAdditions(empty, empty, cloud).state).toEqual(cloud);
  });

  it("conserva las respuestas del onboarding si solo existen en el dispositivo", () => {
    const local = S({ userProfile: { skipped: true } as any });
    expect(mergeLocalAdditions(S(), local, S()).state.userProfile).toEqual({ skipped: true });
  });
});
