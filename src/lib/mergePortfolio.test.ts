import { describe, it, expect } from "vitest";
import { mergeWithCloud } from "./mergePortfolio";
import { EMPTY_STATE, type PortfolioState } from "./portfolioState";

const S = (over: Partial<PortfolioState> = {}): PortfolioState => ({ ...EMPTY_STATE, ...over });
const exp = (id: string, amount = 10) => ({ id, cardId: "c1", concept: id, amount, date: "2026-12-01" });
const inst = (id: string, currentBalance = 100) => ({
  id, name: id, type: "DAILY_COMPOUND" as any, initialBalance: 100, currentBalance, annualRate: 10, createdDate: "2026-01-01",
});

describe("mergeWithCloud (fusión de 3 vías por elemento)", () => {
  it("sin cambios locales: el resultado es exactamente la nube", () => {
    const base = S({ cardExpenses: [exp("a")] });
    const cloud = S({ cardExpenses: [exp("b"), exp("a")] });
    const r = mergeWithCloud(base, base, cloud);
    expect(r.state).toEqual(cloud);
    expect(r.keptLocalAdditions + r.keptLocalEdits + r.droppedLocalEdits).toBe(0);
  });

  it("conserva lo agregado en el dispositivo y lo agregado en la nube", () => {
    const base = S({ cardExpenses: [exp("a")] });
    const local = S({ cardExpenses: [exp("offline"), exp("a")] });
    const cloud = S({ cardExpenses: [exp("otro-dispositivo"), exp("a")] });
    const r = mergeWithCloud(base, local, cloud);
    expect(r.state.cardExpenses.map(e => e.id)).toEqual(["offline", "otro-dispositivo", "a"]);
    expect(r.keptLocalAdditions).toBe(1);
  });

  it("respeta dónde agrega la app: gastos al principio, cuentas al final", () => {
    const local = S({ instruments: [inst("nueva")], transactions: [{ id: "tx-new" } as any] });
    const cloud = S({ instruments: [inst("vieja")], transactions: [{ id: "tx-old" } as any] });
    const r = mergeWithCloud(S(), local, cloud);
    expect(r.state.instruments.map(i => i.id)).toEqual(["vieja", "nueva"]);
    expect(r.state.transactions.map(t => t.id)).toEqual(["tx-new", "tx-old"]);
  });

  it("si el dispositivo traía algo viejo que la nube ya borró, NO lo revive", () => {
    const base = S({ cardExpenses: [exp("borrado-en-otro-lado")] });
    const r = mergeWithCloud(base, base, S({ cardExpenses: [] }));
    expect(r.state.cardExpenses).toEqual([]);
    expect(r.droppedLocalEdits).toBe(0);
  });

  it("ticket 06: si la nube NO cambió, mis ediciones y borrados se conservan (no gana la nube a ciegas)", () => {
    const base = S({ instruments: [inst("x", 100)], cardExpenses: [exp("a"), exp("b")] });
    const local = S({ instruments: [inst("x", 999)], cardExpenses: [exp("a")] }); // editó x, borró b
    const r = mergeWithCloud(base, local, base);
    expect(r.state.instruments[0].currentBalance).toBe(999);
    expect(r.state.cardExpenses.map(e => e.id)).toEqual(["a"]);
    expect(r.keptLocalEdits).toBe(2);
    expect(r.droppedLocalEdits).toBe(0);
  });

  it("cambios en cosas DISTINTAS de cada lado: se aplican los dos, sin conflicto", () => {
    const base = S({ cardExpenses: [exp("a"), exp("b"), exp("c")] });
    const local = S({ cardExpenses: [exp("a", 55), exp("c")] }); // editó a, borró b
    const cloud = S({ cardExpenses: [exp("a"), exp("b"), exp("c", 77)] }); // editó c
    const r = mergeWithCloud(base, local, cloud);
    expect(r.state.cardExpenses).toEqual([exp("a", 55), exp("c", 77)]);
    expect(r.droppedLocalEdits).toBe(0);
  });

  it("conflicto (lo mismo cambiado en ambos lados): gana la nube y se cuenta", () => {
    const base = S({ instruments: [inst("x", 100)] });
    const local = S({ instruments: [inst("x", 200)] });
    const cloud = S({ instruments: [inst("x", 300)] });
    const r = mergeWithCloud(base, local, cloud);
    expect(r.state.instruments[0].currentBalance).toBe(300);
    expect(r.droppedLocalEdits).toBe(1);
  });

  it("conflicto borrado-vs-edición: gana la nube en ambos sentidos", () => {
    const base = S({ cardExpenses: [exp("a"), exp("b")] });
    const local = S({ cardExpenses: [exp("a", 99)] }); // editó a, borró b
    const cloud = S({ cardExpenses: [exp("b", 88)] }); // borró a, editó b
    const r = mergeWithCloud(base, local, cloud);
    expect(r.state.cardExpenses).toEqual([exp("b", 88)]);
    expect(r.droppedLocalEdits).toBe(2);
  });

  it("una edición local que la nube ya tiene (p. ej. el eco de mi propio guardado) NO es conflicto", () => {
    const base = S({ instruments: [inst("x", 100)], cardExpenses: [exp("a")] });
    const local = S({ instruments: [inst("x", 999)], cardExpenses: [] });
    expect(mergeWithCloud(base, local, local).droppedLocalEdits).toBe(0);
  });

  it("no duplica algo que ya llegó a la nube por otro camino", () => {
    const local = S({ cardExpenses: [exp("mismo")] });
    const r = mergeWithCloud(S(), local, S({ cardExpenses: [exp("mismo")] }));
    expect(r.state.cardExpenses).toHaveLength(1);
    expect(r.keptLocalAdditions).toBe(0);
  });

  it("dispositivo vacío (caché borrado) nunca vacía la nube", () => {
    const cloud = S({ instruments: [inst("x")], cardExpenses: [exp("a")] });
    expect(mergeWithCloud(S(), S(), cloud).state).toEqual(cloud);
  });

  it("otros campos (onboarding): se conserva el del dispositivo si solo él lo cambió", () => {
    const local = S({ userProfile: { skipped: true } as any });
    expect(mergeWithCloud(S(), local, S()).state.userProfile).toEqual({ skipped: true });
    const cloud = S({ userProfile: { skipped: false } as any });
    const r = mergeWithCloud(S(), local, cloud);
    expect(r.state.userProfile).toEqual({ skipped: false });
    expect(r.droppedLocalEdits).toBe(1);
  });

  it("no mezcla la máquina del tiempo del dispositivo", () => {
    const r = mergeWithCloud(S(), S({ currentDateOffsetDays: 5 }), S({ currentDateOffsetDays: 0 }));
    expect(r.state.currentDateOffsetDays).toBe(0);
    expect(r.keptLocalEdits + r.droppedLocalEdits).toBe(0);
  });
});
