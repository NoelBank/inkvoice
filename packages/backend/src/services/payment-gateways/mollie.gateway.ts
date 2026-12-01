import { getDb } from "../../database/connection";
import { todayIso } from "../../utils/date";
import { getEnv } from "../../utils/env";
import { logUnrecordedGatewayPayment, recordPayment } from "../payment.service";
import { invoiceLabel, languageOf } from "./strings";
import type { CheckoutContext, PaymentGateway, WebhookRequest, WebhookResult } from "./types";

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
 * The configured public URL wins over the request's origin, which the caller
 * controls. Mollie cannot call back to a machine on a private network.
 */
export function webhookUrlFor(successUrl: string): string | undefined {
  const base = new URL(getEnv().PUBLIC_BASE_URL || successUrl);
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
  const webhookUrl = webhookUrlFor(ctx.successUrl);
  const locale = mollieLocale(ctx.locale);
  return {
    amount: { currency: ctx.currency.toUpperCase(), value: ctx.amount.toFixed(2) },
    description: invoiceLabel(ctx.locale, ctx.invoiceNumber).slice(0, 255),
    redirectUrl: ctx.successUrl,
    cancelUrl: ctx.cancelUrl,
    ...(webhookUrl ? { webhookUrl } : {}),
    ...(locale ? { locale } : {}),
    metadata: { invoice_id: ctx.invoiceId },
  };
}

/** Reads `id=tr_…` from Mollie's form-encoded webhook body. */
export function paymentIdFromWebhook(rawBody: string): string | null {
  const id = new URLSearchParams(rawBody).get("id");
  return id && /^tr_[A-Za-z0-9]+$/.test(id) ? id : null;
}

async function mollieFetch(path: string, init: RequestInit = {}): Promise<any> {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${getEnv().MOLLIE_API_KEY}`,
      "Content-Type": "application/json",
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Mollie ${res.status}: ${data.detail ?? data.title ?? "error"}`);
  return data;
}

export const mollieGateway: PaymentGateway = {
  id: "mollie",
  label: "Mollie",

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
    return { url };
  },

  async handleWebhook({ rawBody }: WebhookRequest): Promise<WebhookResult> {
    const paymentId = paymentIdFromWebhook(rawBody);
    if (!paymentId) return { handled: false, recorded: false };

    const payment = await mollieFetch(`/payments/${paymentId}`);
    const invoiceId = payment.metadata?.invoice_id;
    if (payment.status !== "paid" || typeof invoiceId !== "string") {
      return { handled: true, recorded: false };
    }

    const alreadyRecorded = getDb()
      .query("SELECT 1 FROM payments WHERE invoice_id = ? AND reference = ? LIMIT 1")
      .get(invoiceId, payment.id);
    if (alreadyRecorded) return { handled: true, recorded: false };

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
    return { handled: true, recorded: recorded.success };
  },
};
