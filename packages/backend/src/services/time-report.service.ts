import crypto from "node:crypto";
import { getDb } from "../database/connection";
import { getEnv } from "../utils/env";
import { isEmailConfigured, sendEmail } from "./email.service";
import { timeReportEmail } from "./email-templates";
import { getSetting } from "./settings.service";
import { getMonthBalance, getTerms, listEntries, type MonthBalance } from "./time-tracking.service";

export interface TimeReportLink {
  token: string;
  customer_id: string;
  month: string;
  sent_at: string | null;
  sent_to: string | null;
}

export interface PublicTimeReport {
  customer_name: string;
  month: string;
  included_minutes_per_month: number;
  entries: { work_date: string; minutes: number; description: string }[];
  balance: MonthBalance;
}

type Result<T> = { success: true; data: T } | { success: false; error: string; status: 400 | 404 };

export function publicOrigin(requestOrigin?: string, fallback?: string): string {
  return requestOrigin || getEnv().PUBLIC_BASE_URL || fallback || "";
}

export function reportUrl(origin: string, token: string): string {
  return `${origin.replace(/\/$/, "")}/public/time/${token}`;
}

export function getReportLink(customerId: string, month: string): TimeReportLink | null {
  return getDb()
    .query("SELECT * FROM time_reports WHERE customer_id = ? AND month = ?")
    .get(customerId, month) as TimeReportLink | null;
}

export function getOrCreateReportLink(customerId: string, month: string): Result<TimeReportLink> {
  if (!getTerms(customerId)) {
    return { success: false, error: "No time tracking terms for this customer", status: 404 };
  }
  const existing = getReportLink(customerId, month);
  if (existing) return { success: true, data: existing };
  const token = crypto.randomBytes(24).toString("base64url");
  getDb().run("INSERT INTO time_reports (token, customer_id, month) VALUES (?, ?, ?)", [
    token,
    customerId,
    month,
  ]);
  return { success: true, data: getReportLink(customerId, month)! };
}

export function getPublicReport(token: string): PublicTimeReport | null {
  const link = getDb()
    .query(
      `SELECT r.customer_id, r.month, c.name AS customer_name FROM time_reports r
       JOIN customers c ON c.id = r.customer_id WHERE r.token = ?`,
    )
    .get(token) as { customer_id: string; month: string; customer_name: string } | null;
  if (!link) return null;
  const terms = getTerms(link.customer_id);
  return {
    customer_name: link.customer_name,
    month: link.month,
    included_minutes_per_month: terms?.included_minutes_per_month ?? 0,
    entries: listEntries(link.customer_id, link.month).map((e) => ({
      work_date: e.work_date,
      minutes: e.minutes,
      description: e.description,
    })),
    balance: getMonthBalance(link.customer_id, link.month),
  };
}

export async function sendReport(
  customerId: string,
  month: string,
  opts: { origin: string; to?: string; message?: string },
): Promise<Result<TimeReportLink>> {
  if (!(await isEmailConfigured())) {
    return { success: false, error: "Email is not configured", status: 400 };
  }
  const customer = getDb()
    .query("SELECT name, email FROM customers WHERE id = ?")
    .get(customerId) as { name: string; email: string | null } | null;
  if (!customer) return { success: false, error: "Customer not found", status: 404 };
  const to = (opts.to || customer.email || "").trim();
  if (!to) return { success: false, error: "The customer has no email address", status: 400 };
  if (!opts.origin) return { success: false, error: "PUBLIC_BASE_URL is not set", status: 400 };

  const link = getOrCreateReportLink(customerId, month);
  if (!link.success) return link;

  const mail = timeReportEmail({
    company_name: getSetting("company_name") || "",
    customer_name: customer.name,
    month,
    url: reportUrl(opts.origin, link.data.token),
    balance: getMonthBalance(customerId, month),
    custom_message: opts.message,
  });
  const sent = await sendEmail({ to, ...mail });
  if (!sent.success) return { success: false, error: sent.error, status: 400 };

  getDb().run("UPDATE time_reports SET sent_at = datetime('now'), sent_to = ? WHERE token = ?", [
    to,
    link.data.token,
  ]);
  return { success: true, data: getReportLink(customerId, month)! };
}
