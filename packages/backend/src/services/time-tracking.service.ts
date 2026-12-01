import { getDb } from "../database/connection";
import { todayIso } from "../utils/date";
import { getBaseCurrency } from "./exchange-rate.service";
import { createInvoice, deleteInvoice, getInvoice } from "./invoice.service";
import { getSetting } from "./settings.service";

export const BILLING_INCREMENT_MINUTES = 15;

export interface TimeBillingTerms {
  customer_id: string;
  hourly_rate: number;
  included_minutes_per_month: number;
  /** First month (YYYY-MM) that earns included minutes. */
  included_from: string | null;
}

export interface TimeEntry {
  id: string;
  customer_id: string;
  work_date: string;
  minutes: number;
  description: string;
  created_at: string;
}

export interface TimeSettlement {
  customer_id: string;
  month: string;
  worked_minutes: number;
  credit_used_minutes: number;
  billed_minutes: number;
  invoice_id: string | null;
  created_at: string;
}

export interface MonthBalance {
  month: string;
  worked_minutes: number;
  credit_before_minutes: number;
  credit_used_minutes: number;
  credit_after_minutes: number;
  overage_minutes: number;
  billed_minutes: number;
  amount: number;
}

type Result<T> = { success: true; data: T } | { success: false; error: string };

const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

export function isMonth(value: string): boolean {
  return MONTH_PATTERN.test(value);
}

function monthOf(date: string): string {
  return date.slice(0, 7);
}

function monthsOfYearUpTo(month: string): string[] {
  const [year, last] = month.split("-");
  return Array.from(
    { length: Number(last) },
    (_, i) => `${year}-${String(i + 1).padStart(2, "0")}`,
  );
}

function lastDayOfMonth(month: string): string {
  const [year, m] = month.split("-").map(Number);
  return new Date(Date.UTC(year, m, 0)).toISOString().slice(0, 10);
}

function dueDateFromTerms(issueDate: string, terms: string | null): string | null {
  const net = terms?.trim().match(/^net\s+(\d+)$/i);
  if (!net) return null;
  const due = new Date(`${issueDate}T00:00:00Z`);
  due.setUTCDate(due.getUTCDate() + Number(net[1]));
  return due.toISOString().slice(0, 10);
}

export function roundUpToIncrement(minutes: number): number {
  return Math.ceil(minutes / BILLING_INCREMENT_MINUTES) * BILLING_INCREMENT_MINUTES;
}

/**
 * Included minutes accrue every month from `included_from` and roll over
 * until December 31. Work in a month draws on that credit first; only the
 * rest is billed, rounded up once per month.
 */
export function calculateMonthBalance(
  terms: Pick<TimeBillingTerms, "hourly_rate" | "included_minutes_per_month" | "included_from">,
  workedMinutesByMonth: Record<string, number>,
  month: string,
): MonthBalance {
  let credit = 0;
  let balance: MonthBalance | null = null;

  for (const current of monthsOfYearUpTo(month)) {
    if (terms.included_from && current >= terms.included_from) {
      credit += terms.included_minutes_per_month;
    }
    const worked = workedMinutesByMonth[current] ?? 0;
    const used = Math.min(worked, credit);
    const overage = worked - used;
    const billed = roundUpToIncrement(overage);
    balance = {
      month: current,
      worked_minutes: worked,
      credit_before_minutes: credit,
      credit_used_minutes: used,
      credit_after_minutes: credit - used,
      overage_minutes: overage,
      billed_minutes: billed,
      amount: Math.round((billed / 60) * terms.hourly_rate * 100) / 100,
    };
    credit -= used;
  }

  return balance!;
}

// --- Terms ----------------------------------------------------------------

export function getTerms(customerId: string): TimeBillingTerms | null {
  return getDb()
    .query(
      "SELECT customer_id, hourly_rate, included_minutes_per_month, included_from FROM time_billing_terms WHERE customer_id = ?",
    )
    .get(customerId) as TimeBillingTerms | null;
}

export function saveTerms(
  customerId: string,
  data: Omit<TimeBillingTerms, "customer_id">,
): TimeBillingTerms {
  getDb().run(
    `INSERT INTO time_billing_terms (customer_id, hourly_rate, included_minutes_per_month, included_from)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(customer_id) DO UPDATE SET
       hourly_rate = excluded.hourly_rate,
       included_minutes_per_month = excluded.included_minutes_per_month,
       included_from = excluded.included_from,
       updated_at = datetime('now')`,
    [customerId, data.hourly_rate, data.included_minutes_per_month, data.included_from],
  );
  return getTerms(customerId)!;
}

// --- Entries --------------------------------------------------------------

export function listEntries(customerId: string, month: string): TimeEntry[] {
  return getDb()
    .query(
      "SELECT * FROM time_entries WHERE customer_id = ? AND substr(work_date, 1, 7) = ? ORDER BY work_date, created_at",
    )
    .all(customerId, month) as TimeEntry[];
}

function getEntry(id: string): TimeEntry | null {
  return getDb().query("SELECT * FROM time_entries WHERE id = ?").get(id) as TimeEntry | null;
}

function latestSettledMonth(customerId: string): string | null {
  const row = getDb()
    .query("SELECT MAX(month) as month FROM time_settlements WHERE customer_id = ?")
    .get(customerId) as { month: string | null };
  return row.month;
}

function isMonthOpen(customerId: string, month: string): boolean {
  const settled = latestSettledMonth(customerId);
  return !settled || month > settled;
}

const SETTLED_ERROR = "This month is already settled";

export function createEntry(
  customerId: string,
  data: { work_date: string; minutes: number; description: string },
): Result<TimeEntry> {
  if (!isMonthOpen(customerId, monthOf(data.work_date))) {
    return { success: false, error: SETTLED_ERROR };
  }
  const row = getDb()
    .query(
      `INSERT INTO time_entries (customer_id, work_date, minutes, description)
       VALUES (?, ?, ?, ?) RETURNING *`,
    )
    .get(customerId, data.work_date, data.minutes, data.description) as TimeEntry;
  return { success: true, data: row };
}

export function updateEntry(
  customerId: string,
  id: string,
  data: { work_date: string; minutes: number; description: string },
): Result<TimeEntry> {
  const existing = getEntry(id);
  if (!existing || existing.customer_id !== customerId) {
    return { success: false, error: "Not found" };
  }
  if (
    !isMonthOpen(customerId, monthOf(existing.work_date)) ||
    !isMonthOpen(customerId, monthOf(data.work_date))
  ) {
    return { success: false, error: SETTLED_ERROR };
  }
  getDb().run("UPDATE time_entries SET work_date = ?, minutes = ?, description = ? WHERE id = ?", [
    data.work_date,
    data.minutes,
    data.description,
    id,
  ]);
  return { success: true, data: getEntry(id)! };
}

export function deleteEntry(customerId: string, id: string): Result<null> {
  const existing = getEntry(id);
  if (!existing || existing.customer_id !== customerId) {
    return { success: false, error: "Not found" };
  }
  if (!isMonthOpen(customerId, monthOf(existing.work_date))) {
    return { success: false, error: SETTLED_ERROR };
  }
  getDb().run("DELETE FROM time_entries WHERE id = ?", [id]);
  return { success: true, data: null };
}

// --- Balance and settlement -----------------------------------------------

function workedMinutesByMonth(customerId: string, year: string): Record<string, number> {
  const rows = getDb()
    .query(
      `SELECT substr(work_date, 1, 7) as month, SUM(minutes) as minutes FROM time_entries
       WHERE customer_id = ? AND substr(work_date, 1, 4) = ? GROUP BY month`,
    )
    .all(customerId, year) as { month: string; minutes: number }[];
  return Object.fromEntries(rows.map((r) => [r.month, r.minutes]));
}

const NO_TERMS: Omit<TimeBillingTerms, "customer_id"> = {
  hourly_rate: 0,
  included_minutes_per_month: 0,
  included_from: null,
};

export function getMonthOverview(
  customerId: string,
  month: string,
): {
  terms: TimeBillingTerms | null;
  entries: TimeEntry[];
  balance: MonthBalance;
  settlement: TimeSettlement | null;
  open: boolean;
} {
  const terms = getTerms(customerId);
  const settlement = getDb()
    .query("SELECT * FROM time_settlements WHERE customer_id = ? AND month = ?")
    .get(customerId, month) as TimeSettlement | null;
  return {
    terms,
    entries: listEntries(customerId, month),
    balance: calculateMonthBalance(
      terms ?? NO_TERMS,
      workedMinutesByMonth(customerId, month.slice(0, 4)),
      month,
    ),
    settlement,
    open: isMonthOpen(customerId, month),
  };
}

function formatMinutes(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${h}:${String(m).padStart(2, "0")} h`;
}

function formatGermanDate(date: string): string {
  const [y, m, d] = date.split("-");
  return `${d}.${m}.${y}`;
}

function monthLabel(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return new Intl.DateTimeFormat("de-DE", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(Date.UTC(y, m - 1, 1)));
}

export function buildTimeStatement(entries: TimeEntry[], balance: MonthBalance): string {
  const lines = [
    `Aufstellung der Zeiten, ${monthLabel(balance.month)}`,
    "",
    ...entries.map(
      (e) => `${formatGermanDate(e.work_date)}  ${formatMinutes(e.minutes)}  ${e.description}`,
    ),
    "",
    `Summe: ${formatMinutes(balance.worked_minutes)}`,
    `Davon aus Zeitguthaben: ${formatMinutes(balance.credit_used_minutes)}`,
    `Verbleibend: ${formatMinutes(balance.overage_minutes)}, aufgerundet auf 15 Minuten: ${formatMinutes(balance.billed_minutes)}`,
    `Restliches Zeitguthaben: ${formatMinutes(balance.credit_after_minutes)}`,
  ];
  return lines.join("\n");
}

/**
 * Closes a past month. Work beyond the credit becomes a draft invoice with
 * the time statement in its notes; a month fully covered by credit is closed
 * without an invoice. Entries of a closed month can no longer change, since
 * every later month's credit depends on them.
 */
export function settleMonth(
  customerId: string,
  month: string,
  today: string = todayIso(),
): Result<TimeSettlement> {
  if (month >= monthOf(today)) return { success: false, error: "Only past months can be settled" };
  if (!isMonthOpen(customerId, month)) return { success: false, error: SETTLED_ERROR };

  const earlierOpen = getDb()
    .query(
      `SELECT 1 FROM time_entries WHERE customer_id = ? AND substr(work_date, 1, 7) < ?
       AND substr(work_date, 1, 7) > COALESCE((SELECT MAX(month) FROM time_settlements WHERE customer_id = ?), '')
       LIMIT 1`,
    )
    .get(customerId, month, customerId);
  if (earlierOpen) return { success: false, error: "Settle earlier months first" };

  const { terms, entries, balance } = getMonthOverview(customerId, month);
  if (balance.billed_minutes > 0 && (!terms || terms.hourly_rate <= 0)) {
    return { success: false, error: "Set an hourly rate first" };
  }

  const db = getDb();
  const settlement = db.transaction(() => {
    let invoiceId: string | null = null;
    if (balance.billed_minutes > 0 && terms) {
      const paymentTerms = getSetting("default_payment_terms");
      const invoice = createInvoice({
        customer_id: customerId,
        issue_date: today,
        due_date: dueDateFromTerms(today, paymentTerms),
        payment_terms: paymentTerms,
        service_period_start: `${month}-01`,
        service_period_end: lastDayOfMonth(month),
        currency: getBaseCurrency(),
        notes: buildTimeStatement(entries, balance),
        items: [
          {
            description: `Leistungen nach Aufwand, ${monthLabel(month)}`,
            quantity: balance.billed_minutes / 60,
            unit_price: terms.hourly_rate,
            unit: "hour",
          },
        ],
      });
      invoiceId = invoice.id;
    }
    db.run(
      `INSERT INTO time_settlements (customer_id, month, worked_minutes, credit_used_minutes, billed_minutes, invoice_id)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        customerId,
        month,
        balance.worked_minutes,
        balance.credit_used_minutes,
        balance.billed_minutes,
        invoiceId,
      ],
    );
    return db
      .query("SELECT * FROM time_settlements WHERE customer_id = ? AND month = ?")
      .get(customerId, month) as TimeSettlement;
  })();

  return { success: true, data: settlement };
}

/** Reopens the latest closed month, as long as its invoice is still a draft. */
export function reopenMonth(customerId: string, month: string): Result<null> {
  if (latestSettledMonth(customerId) !== month) {
    return { success: false, error: "Only the latest settled month can be reopened" };
  }
  const settlement = getDb()
    .query("SELECT invoice_id FROM time_settlements WHERE customer_id = ? AND month = ?")
    .get(customerId, month) as { invoice_id: string | null };
  if (settlement.invoice_id) {
    const invoice = getInvoice(settlement.invoice_id);
    if (invoice && invoice.status !== "draft") {
      return { success: false, error: "The invoice for this month is no longer a draft" };
    }
    if (invoice) deleteInvoice(invoice.id);
  }
  getDb().run("DELETE FROM time_settlements WHERE customer_id = ? AND month = ?", [
    customerId,
    month,
  ]);
  return { success: true, data: null };
}
