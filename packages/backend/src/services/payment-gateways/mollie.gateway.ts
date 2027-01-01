import crypto from "node:crypto";
import { getDb } from "../../database/connection";
import { currencyDecimals } from "../../utils/currency";
import { todayIso } from "../../utils/date";
import { getEnv } from "../../utils/env";
import { logger } from "../../utils/logger";
import { logUnrecordedGatewayPayment, recordChargeback, recordPayment } from "../payment.service";
import { invoiceLabel, languageOf } from "./strings";
import type {
  CheckoutContext,
  OffSessionContext,
  OffSessionResult,
  PaymentGateway,
  WebhookRequest,
  WebhookResult,
} from "./types";

// Mollie Payments API v2. The payer picks the method (card, SEPA transfer,
// PayPal, …) on Mollie's hosted page. Mollie's webhook only carries the
// payment id and is not signed, so the payment is always fetched back with
// our API key before anything is recorded.

const API = "https://api.mollie.com/v2";

const MOLLIE_LOCALE: Record<string, string> = {
  de: "de_DE",
  en: "en_US",
  fr: "fr_FR",
  es: "es_ES",
};

export function mollieLocale(locale: string | null | undefined): string | undefined {
  const language = languageOf(locale);
  const region = (locale ?? "").split("-")[1]?.toUpperCase();
  if (language === "de" && (region === "AT" || region === "CH")) return `de_${region}`;
  return MOLLIE_LOCALE[language];
}

/**
 * Only the configured public URL is trusted; the request's origin is up to
 * the caller. Mollie cannot call back to a machine on a private network.
 */
export function webhookUrl(): string | undefined {
  const configured = getEnv().PUBLIC_BASE_URL;
  if (!configured) return undefined;
  const base = new URL(configured);
  if (base.hostname === "localhost" || base.hostname === "127.0.0.1") return undefined;
  return `${base.origin}/api/v1/webhooks/mollie`;
}

const RECORDED_METHOD: Record<string, string> = {
  creditcard: "card",
  banktransfer: "bank_transfer",
  paybybank: "bank_transfer",
  directdebit: "bank_transfer",
};

export function buildPaymentBody(ctx: CheckoutContext) {
  const callback = webhookUrl();
  const locale = mollieLocale(ctx.locale);
  const currency = ctx.currency.toUpperCase();
  return {
    amount: { currency, value: ctx.amount.toFixed(currencyDecimals(currency)) },
    description: invoiceLabel(ctx.locale, ctx.invoiceNumber).slice(0, 255),
    redirectUrl: ctx.successUrl,
    cancelUrl: ctx.cancelUrl,
    ...(callback ? { webhookUrl: callback } : {}),
    ...(locale ? { locale } : {}),
    metadata: { invoice_id: ctx.invoiceId },
  };
}

/** Reads `id=tr_…` from Mollie's form-encoded webhook body. */
export function paymentIdFromWebhook(rawBody: string): string | null {
  const id = new URLSearchParams(rawBody).get("id");
  return id && /^tr_[A-Za-z0-9]+$/.test(id) ? id : null;
}

export class MollieError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function mollieFetch(
  path: string,
  init: RequestInit & { idempotencyKey?: string } = {},
): Promise<any> {
  const { idempotencyKey, ...rest } = init;
  const res = await fetch(`${API}${path}`, {
    ...rest,
    headers: {
      Authorization: `Bearer ${getEnv().MOLLIE_API_KEY}`,
      "Content-Type": "application/json",
      ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
    },
  });
  if (res.status === 204) return {};
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new MollieError(
      res.status,
      `Mollie ${res.status}: ${data.detail ?? data.title ?? "error"}`,
    );
  }
  return data;
}

/** ISO 13616 check: country, check digits and the mod-97 checksum. */
export function normalizeIban(input: string): string | null {
  const iban = input.replace(/\s+/g, "").toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) return null;
  const digits = (iban.slice(4) + iban.slice(0, 4)).replace(/[A-Z]/g, (ch) =>
    String(ch.charCodeAt(0) - 55),
  );
  let remainder = 0;
  for (const digit of digits) remainder = (remainder * 10 + Number(digit)) % 97;
  return remainder === 1 ? iban : null;
}

function existingMollieCustomer(customerId: string): string | null {
  const row = getDb()
    .query(
      `SELECT gateway_customer_id FROM customer_payment_methods
       WHERE customer_id = ? AND gateway = 'mollie' ORDER BY created_at ASC LIMIT 1`,
    )
    .get(customerId) as { gateway_customer_id: string } | null;
  return row?.gateway_customer_id ?? null;
}

/**
 * Registers a SEPA direct debit mandate the customer signed in the portal.
 * Only the last four IBAN characters stay with us; Mollie holds the account.
 */
export async function createDirectDebitMandate(input: {
  customerId: string;
  customerName: string;
  customerEmail: string | null;
  accountHolder: string;
  iban: string;
  consentText: string;
}) {
  const mollieCustomer =
    existingMollieCustomer(input.customerId) ??
    (
      await mollieFetch("/customers", {
        method: "POST",
        body: JSON.stringify({
          name: input.customerName,
          ...(input.customerEmail ? { email: input.customerEmail } : {}),
          metadata: { customer_id: input.customerId },
        }),
      })
    ).id;

  const mandateReference = `INV-${crypto.randomBytes(6).toString("hex").toUpperCase()}`;
  const mandate = await mollieFetch(`/customers/${mollieCustomer}/mandates`, {
    method: "POST",
    body: JSON.stringify({
      method: "directdebit",
      consumerName: input.accountHolder,
      consumerAccount: input.iban,
      signatureDate: todayIso(),
      mandateReference,
    }),
  });

  const { saveMethod } = await import("../customer-payment-method.service");
  return saveMethod({
    customerId: input.customerId,
    gateway: "mollie",
    gatewayCustomerId: mollieCustomer,
    gatewayMethodId: mandate.id,
    brand: "sepa",
    last4: input.iban.slice(-4),
    consentText: `${input.consentText}\n\nKontoinhaber: ${input.accountHolder}, IBAN endet auf ${input.iban.slice(-4)}, Mandatsreferenz: ${mandateReference}`,
  });
}

export async function revokeMandate(mollieCustomerId: string, mandateId: string): Promise<void> {
  try {
    await mollieFetch(`/customers/${mollieCustomerId}/mandates/${mandateId}`, { method: "DELETE" });
  } catch (err) {
    if (err instanceof MollieError && (err.status === 404 || err.status === 410)) return;
    throw err;
  }
}

async function chargeMandate(ctx: OffSessionContext): Promise<OffSessionResult> {
  const invoice = getDb()
    .query("SELECT invoice_number, locale FROM invoices WHERE id = ?")
    .get(ctx.invoiceId) as { invoice_number: string; locale: string | null } | null;
  const currency = ctx.currency.toUpperCase();
  const callback = webhookUrl();
  try {
    const payment = await mollieFetch("/payments", {
      method: "POST",
      idempotencyKey: `autobill:${ctx.invoiceId}:${ctx.attemptNo}`,
      body: JSON.stringify({
        amount: { currency, value: ctx.amount.toFixed(currencyDecimals(currency)) },
        description: invoiceLabel(invoice?.locale, invoice?.invoice_number ?? "").slice(0, 255),
        sequenceType: "recurring",
        customerId: ctx.gatewayCustomerId,
        mandateId: ctx.gatewayMethodId,
        ...(callback ? { webhookUrl: callback } : {}),
        metadata: { invoice_id: ctx.invoiceId, auto_bill: "1" },
      }),
    });
    if (payment.status === "paid") {
      return { status: "succeeded", reference: payment.id, amountCharged: ctx.amount };
    }
    if (payment.status === "pending" || payment.status === "open") {
      return { status: "pending", reference: payment.id };
    }
    return { status: "hard_failed", reference: payment.id, errorCode: payment.status };
  } catch (err) {
    const status = err instanceof MollieError ? err.status : 0;
    return {
      // A 4xx means the mandate or request is wrong and will stay wrong.
      status: status >= 400 && status < 500 ? "hard_failed" : "soft_failed",
      errorCode: status ? `mollie_${status}` : "network_error",
      errorMessage: err instanceof Error ? err.message.slice(0, 500) : undefined,
    };
  }
}

/**
 * A debit that bounced after it was submitted. Marks the pending attempt once,
 * then sends the customer the invoice with its payment link.
 */
async function handleFailedDebit(payment: any, invoiceId: string): Promise<void> {
  const changed = getDb().run(
    `UPDATE auto_bill_attempts SET status = 'hard_failed', error_code = ?
     WHERE gateway_reference = ? AND status = 'pending'`,
    [`mollie_${payment.status}`, payment.id],
  ).changes;
  if (changed === 0) return;
  const invoice = getDb()
    .query("SELECT invoice_number FROM invoices WHERE id = ?")
    .get(invoiceId) as { invoice_number: string } | null;
  const { emailPaymentLinkAndNotify } = await import("../auto-bill.service");
  await emailPaymentLinkAndNotify(
    invoiceId,
    invoice?.invoice_number ?? "",
    `direct debit ${payment.status}`,
  );
}

/**
 * A charged back payment keeps the status "paid" at Mollie; only
 * amountChargedBack shows that the money is gone again.
 */
async function handleChargeback(payment: any, invoiceId: string): Promise<void> {
  const amount = Number.parseFloat(payment.amountChargedBack?.value ?? "0");
  if (!(amount > 0)) return;

  const list = await mollieFetch(`/payments/${payment.id}/chargebacks`);
  const chargeback = list._embedded?.chargebacks?.[0];
  const reason = [chargeback?.reason?.code, chargeback?.reason?.description]
    .filter(Boolean)
    .join(" ");
  const booked = recordChargeback(invoiceId, payment.id, {
    amount,
    payment_date: chargeback?.createdAt ? String(chargeback.createdAt).slice(0, 10) : todayIso(),
    notes: `Charged back via Mollie${reason ? `: ${reason}` : ""}`,
  });
  if (!booked) return;

  getDb().run(
    `UPDATE auto_bill_attempts SET status = 'hard_failed', error_code = 'mollie_charged_back', error_message = ?
     WHERE gateway_reference = ?`,
    [reason || null, payment.id],
  );
  const invoice = getDb()
    .query("SELECT invoice_number FROM invoices WHERE id = ?")
    .get(invoiceId) as { invoice_number: string } | null;
  const { emailPaymentLinkAndNotify } = await import("../auto-bill.service");
  await emailPaymentLinkAndNotify(
    invoiceId,
    invoice?.invoice_number ?? "",
    `payment charged back${reason ? `: ${reason}` : ""}`,
  );
}

function saveCheckout(payment: any, invoiceId: string): void {
  getDb().run(
    `INSERT INTO mollie_checkouts (payment_id, invoice_id, status, method)
     SELECT ?, id, ?, ? FROM invoices WHERE id = ?
     ON CONFLICT(payment_id) DO UPDATE SET status = excluded.status, method = excluded.method`,
    [payment.id, payment.status, payment.method ?? null, invoiceId],
  );
}

/** Books what a payment fetched from Mollie says about its invoice. */
async function applyPayment(payment: any): Promise<WebhookResult> {
  const invoiceId = payment.metadata?.invoice_id;
  if (typeof invoiceId === "string" && payment.metadata?.auto_bill !== "1") {
    saveCheckout(payment, invoiceId);
  }
  if (
    typeof invoiceId === "string" &&
    payment.metadata?.auto_bill === "1" &&
    ["failed", "canceled", "expired"].includes(payment.status)
  ) {
    await handleFailedDebit(payment, invoiceId);
    return { handled: true, recorded: false };
  }
  if (payment.status !== "paid" || typeof invoiceId !== "string") {
    return { handled: true, recorded: false };
  }

  const alreadyRecorded = getDb()
    .query("SELECT 1 FROM payments WHERE invoice_id = ? AND reference = ? LIMIT 1")
    .get(invoiceId, payment.id);
  if (alreadyRecorded) {
    await handleChargeback(payment, invoiceId);
    return { handled: true, recorded: false };
  }

  const amount = Number.parseFloat(payment.amount.value);
  const recorded = recordPayment(invoiceId, {
    amount,
    payment_date: payment.paidAt ? String(payment.paidAt).slice(0, 10) : todayIso(),
    method: RECORDED_METHOD[payment.method] ?? "other",
    reference: payment.id,
    notes: "Paid via Mollie",
  });
  if (!recorded.success) {
    logUnrecordedGatewayPayment({
      invoiceId,
      gateway: "Mollie",
      amount,
      reference: payment.id,
      error: recorded.error,
    });
  }
  await handleChargeback(payment, invoiceId);
  return { handled: true, recorded: recorded.success };
}

/**
 * Mollie sends no webhook while a payment is "open", and a bank transfer can
 * stay open until the money arrives, so unfinished checkouts are fetched again
 * when the customer looks at the invoice.
 */
export async function refreshCheckouts(invoiceId: string): Promise<void> {
  if (!getEnv().MOLLIE_API_KEY) return;
  const unfinished = getDb()
    .query(
      `SELECT payment_id FROM mollie_checkouts
       WHERE invoice_id = ? AND status IN ('open', 'pending')
       ORDER BY created_at DESC LIMIT 5`,
    )
    .all(invoiceId) as { payment_id: string }[];
  await Promise.all(
    unfinished.map(async ({ payment_id }) => {
      try {
        await applyPayment(
          await mollieFetch(`/payments/${payment_id}`, { signal: AbortSignal.timeout(3000) }),
        );
      } catch (err) {
        logger.warn({ err, invoiceId, payment_id }, "Could not refresh the Mollie payment");
      }
    }),
  );
}

/** The customer chose how to pay, but the money has not arrived yet. */
export function checkoutPending(invoiceId: string): boolean {
  return !!getDb()
    .query(
      `SELECT 1 FROM mollie_checkouts
       WHERE invoice_id = ? AND (status = 'pending' OR (status = 'open' AND method = 'banktransfer'))
       LIMIT 1`,
    )
    .get(invoiceId);
}

export const mollieGateway: PaymentGateway = {
  id: "mollie",
  label: "Mollie",
  supportsAutoBill: true,

  isConfigured(): boolean {
    return !!getEnv().MOLLIE_API_KEY;
  },

  async createCheckout(ctx: CheckoutContext): Promise<{ url: string }> {
    const payment = await mollieFetch("/payments", {
      method: "POST",
      body: JSON.stringify(buildPaymentBody(ctx)),
    });
    const url = payment._links?.checkout?.href;
    if (!url) throw new Error("Mollie payment has no checkout link");
    saveCheckout(payment, ctx.invoiceId);
    return { url };
  },

  async handleWebhook({ rawBody }: WebhookRequest): Promise<WebhookResult> {
    const paymentId = paymentIdFromWebhook(rawBody);
    if (!paymentId) return { handled: false, recorded: false };

    const payment = await mollieFetch(`/payments/${paymentId}`);
    return applyPayment(payment);
  },

  chargeOffSession: chargeMandate,
};
