// @vitest-environment node
import { describe, expect, it } from "vitest";
import { addDays, cardReminders, mexicoYmd, reminderSlot } from "./cardReminders";

const portfolio = (cards: any[], cardExpenses: any[] = []) => ({ creditCards: cards, cardExpenses });
const titles = (state: any, day: string) => cardReminders(state, day).map(n => n.title);

describe("día del recordatorio (hora de México, tolerante al retraso de GitHub)", () => {
  it("el aviso de las 21:00 MX (03:00 UTC) habla del día en México, aunque el cron corra tarde", () => {
    // 21:00 MX del 16 dic = 03:00 UTC del 17 dic. El cron corre a las 06:40 UTC (00:40 MX del 17).
    const late = new Date("2026-12-17T06:40:00Z");
    const slot = reminderSlot(late, 3);
    expect(slot.elapsedHours).toBe(3);
    expect(slot.scheduledAt.toISOString()).toBe("2026-12-17T03:00:00.000Z");
    expect(slot.day).toBe("2026-12-16");
  });
  it("a tiempo da el mismo día", () => {
    const slot = reminderSlot(new Date("2026-12-17T03:05:00Z"), 3);
    expect(slot.elapsedHours).toBe(0);
    expect(slot.day).toBe("2026-12-16");
  });
  it("cruza medianoche UTC al calcular las horas transcurridas", () => {
    expect(reminderSlot(new Date("2026-12-17T01:00:00Z"), 23).elapsedHours).toBe(2);
    expect(reminderSlot(new Date("2026-12-17T02:00:00Z"), 3).elapsedHours).toBe(23);
  });
  it("utilidades de fecha", () => {
    expect(mexicoYmd(new Date("2027-01-01T05:59:00Z"))).toBe("2026-12-31");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2027-03-01", -1)).toBe("2027-02-28");
  });
});

describe("avisos de pago a −3, −1 y el mismo día", () => {
  // corte 30 / pago 20: el corte del 30 nov se paga el 20 dic
  const state = portfolio(
    [{ id: "d", name: "Oro", cutoffDay: 30, paymentDueDay: 20 }],
    [{ id: "e", cardId: "d", amount: 3000, date: "2026-11-25" }]
  );

  it("avisa 3 días antes, 1 día antes y el día de pago con lo que falta", () => {
    expect(titles(state, "2026-12-17")).toEqual(["💳 Oro: pago en 3 días"]);
    expect(titles(state, "2026-12-19")).toEqual(["💳 Oro: pago mañana"]);
    expect(titles(state, "2026-12-20")).toEqual(["💳 Hoy vence Oro"]);
    expect(cardReminders(state, "2026-12-17")[0].body).toContain("$3,000.00");
    expect(cardReminders(state, "2026-12-17")[0].body).toContain("20 dic");
  });
  it("no avisa otros días", () => {
    for (const day of ["2026-12-15", "2026-12-16", "2026-12-18", "2026-12-21"]) {
      expect(titles(state, day)).toEqual([]);
    }
  });
  it("tarjeta pagada no recibe aviso de pago", () => {
    const paid = portfolio(
      [{ id: "d", name: "Oro", cutoffDay: 30, paymentDueDay: 20 }],
      [{ id: "e", cardId: "d", amount: 3000, date: "2026-11-25" }, { id: "p", cardId: "d", amount: -3000, date: "2026-12-05" }]
    );
    expect(titles(paid, "2026-12-17")).toEqual([]);
  });
  it("pago parcial sigue avisando con lo que falta", () => {
    const partial = portfolio(
      [{ id: "d", name: "Oro", cutoffDay: 30, paymentDueDay: 20, manualBalance: 1200 }],
      [{ id: "e", cardId: "d", amount: 3000, date: "2026-11-25" }, { id: "p", cardId: "d", amount: -1800, date: "2026-12-05" }]
    );
    const [n] = cardReminders(partial, "2026-12-19");
    expect(n.title).toBe("💳 Oro: pago mañana");
    expect(n.body).toContain("$1,200.00");
  });
  it("respeta la marca 'Ya lo pagué'", () => {
    const marked = portfolio(
      [{ id: "d", name: "Oro", cutoffDay: 30, paymentDueDay: 20, paidDueDate: "2026-12-20" }],
      [{ id: "e", cardId: "d", amount: 3000, date: "2026-11-25" }]
    );
    expect(titles(marked, "2026-12-19")).toEqual([]);
  });
});

describe("aviso de corte el día anterior", () => {
  it("avisa la víspera del corte", () => {
    const state = portfolio([{ id: "a", name: "Azul", cutoffDay: 9, paymentDueDay: 9 }]);
    expect(titles(state, "2026-12-08")).toEqual(["✂️ Mañana corta Azul"]);
    expect(titles(state, "2026-12-09")).toEqual([]);
  });
  it("día 31 configurado en meses cortos: avisa la víspera del último día real", () => {
    const state = portfolio([{ id: "x", name: "Fin", cutoffDay: 31, paymentDueDay: 20 }]);
    expect(titles(state, "2027-02-27")).toEqual(["✂️ Mañana corta Fin"]); // corte real: 28 feb
    expect(titles(state, "2026-11-29")).toEqual(["✂️ Mañana corta Fin"]); // corte real: 30 nov
    expect(titles(state, "2026-12-30")).toEqual(["✂️ Mañana corta Fin"]); // diciembre sí tiene 31
    expect(titles(state, "2027-02-28")).toEqual([]);
  });
  it("pago día 31 en un mes de 30 días avisa en función del 30", () => {
    const state = portfolio(
      [{ id: "y", name: "Mes", cutoffDay: 10, paymentDueDay: 31 }],
      [{ id: "e", cardId: "y", amount: 500, date: "2026-04-05" }]
    );
    expect(titles(state, "2026-04-27")).toEqual(["💳 Mes: pago en 3 días"]);
    expect(titles(state, "2026-04-30")).toEqual(["💳 Hoy vence Mes"]);
  });
});

describe("datos raros no rompen el envío", () => {
  it("ignora tarjetas sin días válidos y estados vacíos", () => {
    expect(cardReminders(null, "2026-12-17")).toEqual([]);
    expect(cardReminders({ creditCards: [{ id: "z", cutoffDay: 0, paymentDueDay: "x" }] }, "2026-12-17")).toEqual([]);
  });
});
