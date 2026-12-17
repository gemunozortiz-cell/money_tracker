/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Which push reminders a user gets on a given evening. Pure functions, used by
 * the server's cron endpoint and covered by tests.
 *
 *  - Payment: 3 days before, 1 day before, and on the day itself — only while
 *    that statement still has something to pay (same rule as the app screens,
 *    lib/cardDates: a partial payment still reminds, a paid card doesn't).
 *  - Cutoff: the day before ("mañana corta"), so purchases can be timed.
 *  - Days 29–31 follow the month's real last day (lib/cardDates clamps them).
 *
 * "Day" is the Mexico-City calendar day of the scheduled reminder (e.g. the
 * 21:00 slot), NOT the moment the cron actually runs: GitHub Actions often runs
 * 1–2 h late, which can already be past midnight in Mexico.
 */

import { cardPaymentStatus, nextCutoff, shortDateLabel, type CardCharge, type Ymd } from "./cardDates";

export interface PushMessage {
  title: string;
  body: string;
  url: string;
}

/** Days before the payment date on which a reminder goes out. */
export const PAYMENT_REMINDER_DAYS = [3, 1, 0] as const;

const TZ = "America/Mexico_City";

/** Mexico-City calendar day ("YYYY-MM-DD") of an instant. */
export function mexicoYmd(d: Date): Ymd {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(d);
}

/** `day` plus `n` calendar days. */
export function addDays(day: Ymd, n: number): Ymd {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/**
 * The reminder slot a cron run belongs to.
 * `elapsedHours`: hours since the user's reminder hour (0–23, wraps midnight).
 * `scheduledAt`: the slot's start (top of the reminder hour, UTC).
 * `day`: Mexico-City day of the slot — the day whose dates the reminder talks about.
 */
export function reminderSlot(now: Date, reminderHourUtc: number, currentUtcHour = now.getUTCHours()) {
  const elapsedHours = (((currentUtcHour - reminderHourUtc) % 24) + 24) % 24;
  const topOfHour = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), currentUtcHour);
  const scheduledAt = new Date(topOfHour - elapsedHours * 3_600_000);
  return { elapsedHours, scheduledAt, day: mexicoYmd(scheduledAt) };
}

const money = (n: number) => `$${n.toLocaleString("es-MX", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Card reminders for one user's saved portfolio on Mexico-City day `day`. */
export function cardReminders(state: any, day: Ymd): PushMessage[] {
  const cards: any[] = Array.isArray(state?.creditCards) ? state.creditCards : [];
  const expenses: any[] = Array.isArray(state?.cardExpenses) ? state.cardExpenses : [];
  const tomorrow = addDays(day, 1);
  const out: PushMessage[] = [];

  for (const cc of cards) {
    const cutoffDay = Number(cc?.cutoffDay);
    const paymentDueDay = Number(cc?.paymentDueDay);
    if (!(cutoffDay >= 1 && cutoffDay <= 31 && paymentDueDay >= 1 && paymentDueDay <= 31)) continue;
    const card = { cutoffDay, paymentDueDay, paidDueDate: typeof cc.paidDueDate === "string" ? cc.paidDueDate : undefined };
    const name = String(cc.name || "tu tarjeta");

    const charges: CardCharge[] = expenses
      .filter(ex => ex?.cardId === cc.id && Number.isFinite(Number(ex.amount)) && typeof ex.date === "string")
      .map(ex => ({ amount: Number(ex.amount), date: ex.date, msiMonths: ex.msiMonths }));
    const balance = typeof cc.manualBalance === "number" && Number.isFinite(cc.manualBalance)
      ? cc.manualBalance
      : charges.reduce((acc, ch) => acc + ch.amount, 0);

    const status = cardPaymentStatus(card, Math.round(balance * 100) / 100, charges, day);
    if (status.state === "due" && (PAYMENT_REMINDER_DAYS as readonly number[]).includes(status.daysLeft)) {
      const owed = money(status.amountDue);
      const date = shortDateLabel(status.dueDate);
      const when = status.daysLeft === 0 ? "hoy" : status.daysLeft === 1 ? "mañana" : `en ${status.daysLeft} días`;
      out.push({
        title: status.daysLeft === 0 ? `💳 Hoy vence ${name}` : `💳 ${name}: pago ${when}`,
        body: `Faltan ${owed} para el pago del ${date}. Págalo completo para no generar intereses.`,
        url: "/"
      });
    }

    if (nextCutoff(tomorrow, card) === tomorrow) {
      out.push({
        title: `✂️ Mañana corta ${name}`,
        body: `Saldo actual ${money(Math.max(0, balance))}. Lo que compres desde pasado mañana entra al siguiente periodo.`,
        url: "/"
      });
    }
  }
  return out;
}
