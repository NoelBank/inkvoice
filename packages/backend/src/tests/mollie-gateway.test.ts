import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import { unlinkSync } from "node:fs";
import { createApp } from "../app";
import { closeDatabase, getDb, initDatabase } from "../database/connection";
import { runMigrations } from "../database/migrations";
import { seed } from "../database/seed";
import { createInvoice, finaliseForSending, getInvoice } from "../services/invoice.service";
import { buildPaymentBody } from "../services/payment-gateways/mollie.gateway";
import { updateSettings } from "../services/settings.service";
import { resetEnvCache } from "../utils/env";

const TEST_DB = "./data/test-mollie.db";
const realFetch = globalThis.fetch;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  process.env.DATABASE_PATH = TEST_DB;
  process.env.ADMIN_USER = "admin";
  process.env.ADMIN_PASS = "molliegatewaytestpass";
  process.env.JWT_SECRET = "test-secret-key-that-is-at-least-32-chars-long";
  process.env.MOLLIE_API_KEY = "test_dummy";
  resetEnvCache();
  initDatabase();
  runMigrations();
  await seed();
  app = createApp();
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

afterAll(() => {
  delete process.env.MOLLIE_API_KEY;
  resetEnvCache();
  closeDatabase();
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      unlinkSync(TEST_DB + suffix);
    } catch {}
  }
});

function sentInvoice(total: number): string {
  const customerId = crypto.randomBytes(16).toString("hex");
  getDb().run("INSERT INTO customers (id, name) VALUES (?, ?)", [customerId, "Casa Test"]);
  const invoice = createInvoice({
    customer_id: customerId,
    issue_date: "2026-12-01",
    currency: "EUR",
    items: [{ description: "Betreuung", quantity: 1, unit_price: total, tax_rate: 0 }],
  });
  finaliseForSending(invoice.id);
  return invoice.id;
}

function mollieReturns(payment: Record<string, unknown>) {
  const calls: string[] = [];
  globalThis.fetch = (async (url: string) => {
    calls.push(String(url));
    return new Response(JSON.stringify(payment), { status: 200 });
  }) as typeof fetch;
  return calls;
}

function webhook(id: string) {
  return app.request("/api/v1/webhooks/mollie", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `id=${id}`,
  });
}

function paymentsOf(invoiceId: string) {
  return getDb()
    .query("SELECT amount, method, reference FROM payments WHERE invoice_id = ?")
    .all(invoiceId);
}

describe("Mollie webhook", () => {
  test("a paid payment, fetched back from Mollie, marks the invoice paid once", async () => {
    const invoiceId = sentInvoice(59);
    const calls = mollieReturns({
      id: "tr_paid1",
      status: "paid",
      method: "banktransfer",
      paidAt: "2026-12-03T10:00:00+00:00",
      amount: { value: "59.00", currency: "EUR" },
      metadata: { invoice_id: invoiceId },
    });

    expect((await webhook("tr_paid1")).status).toBe(200);
    expect((await webhook("tr_paid1")).status).toBe(200);

    expect(calls[0]).toBe("https://api.mollie.com/v2/payments/tr_paid1");
    expect(getInvoice(invoiceId)!.status).toBe("paid");
    expect(paymentsOf(invoiceId)).toEqual([
      { amount: 59, method: "bank_transfer", reference: "tr_paid1" },
    ]);
  });

  test("a payment that is not paid records nothing", async () => {
    const invoiceId = sentInvoice(59);
    mollieReturns({
      id: "tr_open1",
      status: "open",
      amount: { value: "59.00", currency: "EUR" },
      metadata: { invoice_id: invoiceId },
    });

    expect((await webhook("tr_open1")).status).toBe(200);
    expect(paymentsOf(invoiceId)).toEqual([]);
  });

  test("a body without a payment id never reaches Mollie", async () => {
    const calls = mollieReturns({});
    expect((await webhook("../../customers")).status).toBe(200);
    expect(calls).toEqual([]);
  });
});

describe("a bank transfer chosen on Mollie's page", () => {
  async function publicInvoice(shareToken: string) {
    const res = await app.request(`/api/v1/public/invoices/${shareToken}`);
    return ((await res.json()) as any).data;
  }

  async function checkout(reference: string) {
    updateSettings({ mollie_enabled: "true" });
    const invoiceId = sentInvoice(59);
    const shareToken = getInvoice(invoiceId)!.share_token!;
    const payment = (status: string, method: string | null = "banktransfer") => ({
      id: reference,
      status,
      method,
      paidAt: "2026-12-03T10:00:00+00:00",
      amount: { value: "59.00", currency: "EUR" },
      metadata: { invoice_id: invoiceId },
      _links: { checkout: { href: "https://mollie.example/pay" } },
    });
    mollieReturns(payment("open", null));
    const res = await app.request(`/api/v1/public/invoices/${shareToken}/pay`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ gateway: "mollie" }),
    });
    expect(res.status).toBe(200);
    return { invoiceId, shareToken, payment };
  }

  test("shows as pending until the money arrives", async () => {
    const { invoiceId, shareToken, payment } = await checkout("tr_transfer1");
    expect((await publicInvoice(shareToken)).payment_pending).toBe(false);

    mollieReturns(payment("pending"));
    await webhook("tr_transfer1");
    expect((await publicInvoice(shareToken)).payment_pending).toBe(true);
    expect(getInvoice(invoiceId)!.status).toBe("sent");

    mollieReturns(payment("paid"));
    await webhook("tr_transfer1");
    const page = await publicInvoice(shareToken);
    expect(page.payment_pending).toBe(false);
    expect(page.invoice.status).toBe("paid");
  });

  test("is picked up on the next visit when Mollie sends no webhook", async () => {
    const { invoiceId, shareToken, payment } = await checkout("tr_transfer2");

    mollieReturns(payment("open"));
    expect((await publicInvoice(shareToken)).payment_pending).toBe(true);

    mollieReturns(payment("paid"));
    expect((await publicInvoice(shareToken)).invoice.status).toBe("paid");
    expect(paymentsOf(invoiceId)).toHaveLength(1);
  });

  test("an expired transfer no longer counts as pending", async () => {
    const { shareToken, payment } = await checkout("tr_transfer3");
    mollieReturns(payment("pending"));
    await webhook("tr_transfer3");
    mollieReturns(payment("expired"));
    await webhook("tr_transfer3");
    expect((await publicInvoice(shareToken)).payment_pending).toBe(false);
  });

  test("the invoice still opens when Mollie cannot be reached", async () => {
    const { shareToken, payment } = await checkout("tr_transfer4");
    mollieReturns(payment("pending"));
    await webhook("tr_transfer4");
    globalThis.fetch = (async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    expect((await publicInvoice(shareToken)).payment_pending).toBe(true);
  });
});

describe("Mollie checkout", () => {
  const originalBaseUrl = process.env.PUBLIC_BASE_URL;
  function setBaseUrl(value: string | undefined) {
    if (value === undefined) delete process.env.PUBLIC_BASE_URL;
    else process.env.PUBLIC_BASE_URL = value;
    resetEnvCache();
  }
  afterEach(() => setBaseUrl(originalBaseUrl));

  test("the webhook URL comes only from PUBLIC_BASE_URL, never from the caller", () => {
    const ctx = {
      invoiceId: "inv1",
      invoiceNumber: "RG-1",
      shareToken: "tok",
      amount: 59,
      currency: "EUR",
      customerEmail: null,
      customerName: null,
      businessName: null,
      locale: "de-DE",
      successUrl: "https://attacker.example/public/invoice/tok?payment=done",
      cancelUrl: "https://attacker.example/public/invoice/tok",
    };
    setBaseUrl(undefined);
    expect(buildPaymentBody(ctx)).not.toHaveProperty("webhookUrl");

    setBaseUrl("https://invoices.example");
    expect(buildPaymentBody(ctx).webhookUrl).toBe(
      "https://invoices.example/api/v1/webhooks/mollie",
    );
  });

  test("the payment carries the invoice, the amount and a public webhook", () => {
    setBaseUrl("https://inkvoice.example");
    const body = buildPaymentBody({
      invoiceId: "inv1",
      invoiceNumber: "RG-2026-0001",
      shareToken: "tok",
      amount: 59,
      currency: "eur",
      customerEmail: null,
      customerName: null,
      businessName: null,
      locale: "de-DE",
      successUrl: "https://inkvoice.example/public/invoice/tok?payment=done",
      cancelUrl: "https://inkvoice.example/public/invoice/tok",
    });
    expect(body).toMatchObject({
      amount: { currency: "EUR", value: "59.00" },
      description: "Rechnung RG-2026-0001",
      webhookUrl: "https://inkvoice.example/api/v1/webhooks/mollie",
      locale: "de_DE",
      metadata: { invoice_id: "inv1" },
    });
  });
});
