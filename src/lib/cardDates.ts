/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * THE rule for credit-card cutoff ("corte") and payment ("pago") dates. Every
 * screen (Inicio, Tarjetas, calendario, alertas) and the push reminders use
 * this module, so the same card always shows the same date everywhere.
 *
 * Rules (confirmed by the owner):
 *  - Payment day AFTER the cutoff day  → payment falls in the SAME month as the
 *    cutoff (corte 1 / pago 21, corte 16 / pago 26).
 *  - Payment day ON or BEFORE the cutoff day → payment falls in the NEXT month
 *    (corte 9 / pago 9: tras el corte del 9 de dic se paga el 9 de ene;
 *    corte 30 / pago 20).
 *  - Days that don't exist in a month (29–31) move to that month's last day.
 *  - A statement closes at the END of its cutoff day: purchases made that day
 *    belong to it, and it counts as "closed" from the next day on.
 *  - The payment day itself still counts as on time ("Paga hoy").
 *
 * Whether a statement is paid is derived from the data, not from a counter:
 *    pending = balance now − charges made after the cutoff
 *              − MSI installments not yet billed at that cutoff
 * (payments made after the cutoff already lowered "balance now"). So a partial
 * payment leaves the period unpaid and shows what's missing ("faltan $X").
 *
 * Dates are plain local calendar days as "YYYY-MM-DD" strings.
 */

export type Ymd = string;

export interface CardSchedule {
  cutoffDay: number;
  paymentDueDay: number;
}

export interface CardCharge {
  amount: number; // > 0 purchase, < 0 payment
  date: Ymd;
  msiMonths?: number;
}

/** Amounts at or below this (MXN) count as fully paid — avoids cent leftovers. */
export const PAID_TOLERANCE = 1;

const pad = (n: number) => String(n).padStart(2, "0");

/** Build a Ymd for (year, month0, day), moving day 29–31 to the month's last day. */
export function clampedYmd(year: number, month0: number, day: number): Ymd {
  const y = year + Math.floor(month0 / 12);
  const m = ((month0 % 12) + 12) % 12;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const d = Math.min(Math.max(1, Math.trunc(day) || 1), last);
  return `${y}-${pad(m + 1)}-${pad(d)}`;
}

function parts(ymd: Ymd): { y: number; m: number; d: number } {
  const [y, m, d] = ymd.split("-").map(Number);
  return { y, m: m - 1, d };
}

/** Whole days from `from` to `to` (negative if `to` is earlier). */
export function daysBetween(from: Ymd, to: Ymd): number {
  const a = parts(from);
  const b = parts(to);
  return Math.round((Date.UTC(b.y, b.m, b.d) - Date.UTC(a.y, a.m, a.d)) / 86_400_000);
}

/** Cutoff date of this card in the given month. */
export function cutoffIn(year: number, month0: number, card: CardSchedule): Ymd {
  return clampedYmd(year, month0, card.cutoffDay);
}

/** Payment due date of the statement that closed on `cutoff`. */
export function paymentForCutoff(cutoff: Ymd, card: CardSchedule): Ymd {
  const { y, m } = parts(cutoff);
  const sameMonth = card.paymentDueDay > card.cutoffDay;
  return clampedYmd(y, sameMonth ? m : m + 1, card.paymentDueDay);
}

/** The `back`-th most recent cutoff strictly before `today` (0 = latest closed). */
export function closedCutoff(today: Ymd, card: CardSchedule, back = 0): Ymd {
  const { y, m } = parts(today);
  const thisMonth = cutoffIn(y, m, card);
  const offset = thisMonth < today ? 0 : 1;
  return cutoffIn(y, m - offset - back, card);
}

/** First cutoff on or after `day` (the cutoff of the statement still open). */
export function nextCutoff(day: Ymd, card: CardSchedule): Ymd {
  const { y, m } = parts(day);
  const thisMonth = cutoffIn(y, m, card);
  return thisMonth >= day ? thisMonth : cutoffIn(y, m + 1, card);
}

/** Earliest payment date on or after `today`, ignoring balances (pure schedule). */
export function nextPaymentDate(today: Ymd, card: CardSchedule): Ymd {
  let cutoff = closedCutoff(today, card, 1);
  for (let i = 0; i < 4; i++) {
    const pay = paymentForCutoff(cutoff, card);
    if (pay >= today) return pay;
    const { y, m } = parts(cutoff);
    cutoff = cutoffIn(y, m + 1, card);
  }
  return paymentForCutoff(cutoff, card);
}

/** How many of this card's cutoffs fall within [from, to] (inclusive). */
function cutoffsBetween(from: Ymd, to: Ymd, card: CardSchedule, cap: number): number {
  let count = 0;
  let c = nextCutoff(from, card);
  while (c <= to && count < cap) {
    count++;
    const { y, m } = parts(c);
    c = cutoffIn(y, m + 1, card);
  }
  return count;
}

/**
 * What's still owed for the statement that closed on `cutoff`, given the card's
 * balance today and its movements.
 */
export function pendingForStatement(
  cutoff: Ymd,
  card: CardSchedule,
  balanceNow: number,
  charges: CardCharge[]
): number {
  let notInStatement = 0;
  for (const ch of charges) {
    if (!(ch.amount > 0) || typeof ch.date !== "string") continue;
    if (ch.date > cutoff) {
      notInStatement += ch.amount; // bought after the cutoff → next statement
      continue;
    }
    const n = Math.trunc(ch.msiMonths ?? 1);
    if (n > 1) {
      const billed = cutoffsBetween(ch.date, cutoff, card, n);
      notInStatement += (ch.amount * (n - billed)) / n; // installments still to come
    }
  }
  const pending = Math.round((balanceNow - notInStatement) * 100) / 100;
  return Math.max(0, pending);
}

export type CardPaymentState = "overdue" | "due" | "paid";

export interface CardPaymentStatus {
  state: CardPaymentState;
  /** Overdue/due: that statement's payment date. Paid: the next payment date. */
  dueDate: Ymd;
  /** Days from today to `dueDate` (negative when overdue, 0 = "Paga hoy"). */
  daysLeft: number;
  /** Overdue/due: what's still missing for that statement. Paid: 0. */
  amountDue: number;
  /** Cutoff of the statement `dueDate` belongs to. */
  statementCutoff: Ymd;
  /** Next cutoff on or after today (the statement currently open). */
  nextCutoff: Ymd;
}

/**
 * Payment status of a card today. `paidDueDate` is the user's manual
 * "Ya lo pagué" mark: every statement due on or before it counts as paid.
 */
export function cardPaymentStatus(
  card: CardSchedule & { paidDueDate?: string },
  balanceNow: number,
  charges: CardCharge[],
  today: Ymd
): CardPaymentStatus {
  const upcomingCutoff = nextCutoff(today, card);
  const pendingFor = (cutoff: Ymd) => {
    const due = paymentForCutoff(cutoff, card);
    if (card.paidDueDate && card.paidDueDate >= due) return 0;
    return pendingForStatement(cutoff, card, balanceNow, charges);
  };

  // Oldest first: an unpaid older statement is overdue even if a newer one closed.
  for (const back of [1, 0]) {
    const cutoff = closedCutoff(today, card, back);
    const due = paymentForCutoff(cutoff, card);
    const pending = pendingFor(cutoff);
    if (pending <= PAID_TOLERANCE) continue;
    if (due < today || back === 0) {
      return {
        state: due < today ? "overdue" : "due",
        dueDate: due,
        daysLeft: daysBetween(today, due),
        amountDue: pending,
        statementCutoff: cutoff,
        nextCutoff: upcomingCutoff
      };
    }
  }

  // Everything closed is paid → the next payment is the open statement's.
  const dueDate = paymentForCutoff(upcomingCutoff, card);
  return {
    state: "paid",
    dueDate,
    daysLeft: daysBetween(today, dueDate),
    amountDue: 0,
    statementCutoff: upcomingCutoff,
    nextCutoff: upcomingCutoff
  };
}

/** "9 ene" style label for a Ymd. */
export function shortDateLabel(ymd: Ymd): string {
  const { y, m, d } = parts(ymd);
  return new Date(y, m, d).toLocaleDateString("es-MX", { day: "numeric", month: "short" });
}
