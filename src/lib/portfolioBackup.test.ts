import { describe, it, expect } from "vitest";
import { parseBackup, hasAnyData, summarizePortfolio, describeSummary, EMPTY_STATE, DEMO_STATE } from "./portfolioState";

describe("parseBackup (ticket 08)", () => {
  it("acepta un respaldo exportado y completa lo que falte", () => {
    const b = parseBackup(JSON.stringify({ instruments: [{ id: "i1", name: "x" }], creditCards: [], currentDateOffsetDays: 40 }));
    expect(b.instruments).toHaveLength(1);
    expect(b.cardExpenses).toEqual([]);
    expect(b.customAssets).toEqual([]);
    expect(b.currentDateOffsetDays).toBe(0); // the time machine is per device
  });
  it("acepta el ejemplo completo tal cual", () => {
    expect(parseBackup(JSON.stringify(DEMO_STATE)).instruments).toEqual(DEMO_STATE.instruments);
  });
  it.each([
    ["no es JSON", "hola", /no es un JSON/],
    ["es una lista", "[]", /no es un respaldo/],
    ["le faltan cuentas/tarjetas", JSON.stringify({ foo: 1 }), /faltan/],
    ["una lista que no es lista", JSON.stringify({ instruments: [], creditCards: [], cardExpenses: {} }), /no es una lista/],
    ["elementos sin id", JSON.stringify({ instruments: [{ name: "x" }], creditCards: [] }), /sin identificador/],
  ])("rechaza con mensaje claro: %s", (_n, text, msg) => {
    expect(() => parseBackup(text)).toThrow(msg);
  });
  it("hasAnyData y el resumen", () => {
    expect(hasAnyData(EMPTY_STATE)).toBe(false);
    expect(hasAnyData(DEMO_STATE)).toBe(true);
    expect(describeSummary(summarizePortfolio({ instruments: [{}] as any, creditCards: [] as any }))).toBe(
      "1 cuenta · 0 tarjetas · 0 gastos · 0 movimientos · 0 compras de inversión"
    );
  });
});
