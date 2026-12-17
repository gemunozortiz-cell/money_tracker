import { describe, expect, it } from "vitest";
import {
  cardPaymentStatus,
  clampedYmd,
  closedCutoff,
  daysBetween,
  nextCutoff,
  nextPaymentDate,
  paymentForCutoff,
  pendingForStatement
} from "./cardDates";

const card = (cutoffDay: number, paymentDueDay: number) => ({ cutoffDay, paymentDueDay });

describe("reglas confirmadas de corte → pago", () => {
  it("corte 9 / pago 9: tras el corte del 9 de dic se paga el 9 de ene", () => {
    expect(paymentForCutoff("2026-12-09", card(9, 9))).toBe("2027-01-09");
  });
  it("corte 1 / pago 21: mismo mes", () => {
    expect(paymentForCutoff("2026-12-01", card(1, 21))).toBe("2026-12-21");
  });
  it("corte 16 / pago 26: mismo mes", () => {
    expect(paymentForCutoff("2026-12-16", card(16, 26))).toBe("2026-12-26");
  });
  it("corte 30 / pago 20: mes siguiente", () => {
    expect(paymentForCutoff("2026-11-30", card(30, 20))).toBe("2026-12-20");
  });
});

describe("días 29–31 en meses cortos y cambio de año", () => {
  it("se ajustan al último día del mes", () => {
    expect(clampedYmd(2027, 1, 31)).toBe("2027-02-28");
    expect(clampedYmd(2028, 1, 30)).toBe("2028-02-29"); // bisiesto
    expect(clampedYmd(2026, 3, 31)).toBe("2026-04-30");
    expect(clampedYmd(2026, 0, 31)).toBe("2026-01-31");
  });
  it("corte 30 en febrero cae el 28 y su pago sigue siendo el 20 del mes siguiente", () => {
    const c = card(30, 20);
    expect(closedCutoff("2027-03-01", c)).toBe("2027-02-28");
    expect(paymentForCutoff("2027-02-28", c)).toBe("2027-03-20");
  });
  it("pago día 31 en un mes de 30 días", () => {
    expect(paymentForCutoff("2026-04-10", card(10, 31))).toBe("2026-04-30");
  });
  it("cruza de año: corte en diciembre, pago en enero", () => {
    expect(paymentForCutoff("2026-12-30", card(30, 20))).toBe("2027-01-20");
    expect(nextPaymentDate("2026-12-22", card(1, 21))).toBe("2027-01-21");
    expect(closedCutoff("2027-01-05", card(9, 9))).toBe("2026-12-09");
  });
  it("cuenta días a través del cambio de año", () => {
    expect(daysBetween("2026-12-30", "2027-01-02")).toBe(3);
    expect(daysBetween("2027-01-02", "2026-12-30")).toBe(-3);
  });
});

describe("calendario puro", () => {
  it("el día de pago todavía es el próximo pago (Paga hoy)", () => {
    expect(nextPaymentDate("2026-12-09", card(9, 9))).toBe("2026-12-09");
    expect(nextPaymentDate("2026-12-10", card(9, 9))).toBe("2027-01-09");
    expect(nextPaymentDate("2026-12-21", card(1, 21))).toBe("2026-12-21");
  });
  it("el corte cierra al terminar su día", () => {
    expect(closedCutoff("2026-12-09", card(9, 9))).toBe("2026-11-09");
    expect(closedCutoff("2026-12-10", card(9, 9))).toBe("2026-12-09");
    expect(nextCutoff("2026-12-09", card(9, 9))).toBe("2026-12-09");
    expect(nextCutoff("2026-12-10", card(9, 9))).toBe("2027-01-09");
  });
});

describe("estado de pago a partir del saldo", () => {
  const c99 = card(9, 9);

  it("el día de pago con saldo del corte: Paga hoy", () => {
    const s = cardPaymentStatus(c99, 5000, [{ amount: 5000, date: "2026-11-05" }], "2026-12-09");
    expect(s.state).toBe("due");
    expect(s.daysLeft).toBe(0);
    expect(s.dueDate).toBe("2026-12-09");
    expect(s.amountDue).toBe(5000);
  });

  it("un pago parcial no marca el periodo como pagado y muestra lo que falta", () => {
    const charges = [
      { amount: 5000, date: "2026-10-20" },
      { amount: -3000, date: "2026-11-15" }
    ];
    const s = cardPaymentStatus(c99, 2000, charges, "2026-11-20");
    expect(s.state).toBe("due");
    expect(s.dueDate).toBe("2026-12-09");
    expect(s.amountDue).toBe(2000);
  });

  it("pagar todo el corte lo marca pagado aunque haya compras nuevas", () => {
    const charges = [
      { amount: 4000, date: "2026-11-01" }, // entra al corte del 9 nov
      { amount: 1500, date: "2026-11-20" }, // corte siguiente
      { amount: -4000, date: "2026-11-25" }
    ];
    const s = cardPaymentStatus(c99, 1500, charges, "2026-12-05");
    expect(s.state).toBe("paid");
    expect(s.amountDue).toBe(0);
    expect(s.dueDate).toBe("2027-01-09"); // siguiente pago: corte del 9 dic
  });

  it("saldo cero → pagada, con la siguiente fecha de pago", () => {
    const s = cardPaymentStatus(card(1, 21), 0, [], "2026-12-25");
    expect(s.state).toBe("paid");
    expect(s.dueDate).toBe("2027-01-21");
    expect(s.daysLeft).toBe(27);
  });

  it("pasó el día de pago sin pagar → vencida", () => {
    const s = cardPaymentStatus(card(1, 21), 1000, [{ amount: 1000, date: "2026-11-28" }], "2026-12-25");
    expect(s.state).toBe("overdue");
    expect(s.dueDate).toBe("2026-12-21");
    expect(s.daysLeft).toBe(-4);
    expect(s.amountDue).toBe(1000);
  });

  it("un corte anterior sin pagar se marca vencido aunque ya cerró otro", () => {
    const s = cardPaymentStatus(c99, 1000, [{ amount: 1000, date: "2026-11-05" }], "2026-12-10");
    expect(s.state).toBe("overdue");
    expect(s.dueDate).toBe("2026-12-09");
  });

  it("compras a MSI: solo cuenta la mensualidad ya facturada", () => {
    const charges = [{ amount: 3000, date: "2026-11-01", msiMonths: 3 }];
    expect(pendingForStatement("2026-11-09", c99, 3000, charges)).toBe(1000);
    expect(pendingForStatement("2026-12-09", c99, 3000, charges)).toBe(2000);
    expect(pendingForStatement("2027-01-09", c99, 3000, charges)).toBe(3000);
    expect(pendingForStatement("2027-02-09", c99, 3000, charges)).toBe(3000);
  });

  it("'Ya lo pagué' manual marca ese periodo y los anteriores como pagados", () => {
    const charges = [{ amount: 2000, date: "2026-10-20" }];
    const s = cardPaymentStatus({ ...c99, paidDueDate: "2026-12-09" }, 2000, charges, "2026-11-20");
    expect(s.state).toBe("paid");
    expect(s.dueDate).toBe("2027-01-09");
  });

  it("centavos sueltos no dejan el periodo como pendiente", () => {
    const s = cardPaymentStatus(c99, 0.4, [{ amount: 5000, date: "2026-11-01" }], "2026-11-20");
    expect(s.state).toBe("paid");
  });

  it("todas las pantallas reciben la misma fecha que el calendario puro cuando hay saldo", () => {
    for (const [cut, pay] of [[9, 9], [1, 21], [16, 26], [30, 20], [31, 15]]) {
      const cc = card(cut, pay);
      for (const today of ["2026-12-01", "2026-12-09", "2026-12-21", "2027-02-28", "2027-03-01"]) {
        const pending = cardPaymentStatus(cc, 100, [{ amount: 100, date: "2020-01-01" }], today);
        if (pending.state === "due") expect(pending.dueDate).toBe(nextPaymentDate(today, cc));
      }
    }
  });
});
