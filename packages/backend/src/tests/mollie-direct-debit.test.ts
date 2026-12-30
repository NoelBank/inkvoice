import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import { unlinkSync } from "node:fs";
import { createApp } from "../app";
import { closeDatabase, getDb, initDatabase } from "../database/connection";
import { runMigrations } from "../database/migrations";
import { seed } from "../database/seed";
import { attemptAutoBill } from "../services/auto-bill.service";
import { listMethodsForCustomer } from "../services/customer-payment-method.service";
import { createInvoice, finaliseForSending, getInvoice } from "../services/invoice.service";
import { normalizeIban } from "../services/payment-gateways/mollie.gateway";
import { updateSettings } from "../services/settings.service";
import { resetEnvCache } from "../utils/env";

const TEST_DB = "./data/test-mollie-direct-debit.db";
const IBAN = "DE89370400440532013000";
const realFetch = globalThis.fetch;
let app: ReturnType<typeof createApp>;

type MollieCall = { url: string; method: string; body: any; headers: Record<string, string> };

function mollie(handler: (call: MollieCall) => { status?: number; body: unknown }) {
  const calls: MollieCall[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    const call = {
      url: String(url),
      method: init.method ?? "GET",
      body: init.body ? JSON.parse(String(init.body)) : null,
      headers: (init.headers ?? {}) as Record<string, string>,
    };
    calls.push(call);
    const { status = 200, body } = handler(call);
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  return calls;
}

beforeAll(async () => {
  process.env.DATABASE_PATH = TEST_DB;
  process.env.ADMIN_USER = "admin";
  process.env.ADMIN_PASS = "molliedebittestpass";
  process.env.JWT_SECRET = "test-secret-key-that-is-at-least-32-chars-long";
  process.env.MOLLIE_API_KEY = "test_dummy";
  resetEnvCache();
  initDatabase();
  runMigrations();
  await seed();
  app = createApp();
  updateSettings({ mollie_enabled: "true" });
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

function portalCustomer(): { id: string; token: string } {
  const id = crypto.randomBytes(16).toString("hex");
  const token = crypto.randomBytes(16).toString("hex");
  getDb().run("INSERT INTO customers (id, name, portal_enabled) VALUES (?, 'Casa Test', 1)", [id]);
  getDb().run("INSERT INTO portal_tokens (token, customer_id) VALUES (?, ?)", [token, id]);
  return { id, token };
}

function signMandate(token: string, iban = IBAN) {
  return app.request(`/api/v1/public/portal/${token}/payment-methods/sepa`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      account_holder: "Satar Abdoul",
      iban,
      consent_text: "Ich ermächtige Test, Zahlungen per Lastschrift einzuziehen.",
    }),
  });
}

let mandateCount = 0;
const mandateFlow = (call: MollieCall) => {
  if (call.url.endsWith("/customers")) return { body: { id: "cst_1" } };
  if (call.url.endsWith("/mandates")) {
    mandateCount++;
    return { body: { id: mandateCount === 1 ? "mdt_1" : `mdt_${mandateCount}`, status: "valid" } };
  }
  return { status: 404, body: {} };
};

async function customerWithMandate() {
  const customer = portalCustomer();
  mollie(mandateFlow);
  expect((await signMandate(customer.token)).status).toBe(200);
  return customer;
}

function sentInvoice(customerId: string, total = 270): string {
  const invoice = createInvoice({
    customer_id: customerId,
    issue_date: "2026-12-01",
    currency: "EUR",
    items: [{ description: "Betreuung", quantity: 1, unit_price: total, tax_rate: 0 }],
  });
  finaliseForSending(invoice.id);
  return invoice.id;
}

function webhook(id: string) {
  return app.request("/api/v1/webhooks/mollie", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `id=${id}`,
  });
}

describe("IBAN check", () => {
  test("accepts a valid IBAN with spaces and rejects a typo", () => {
    expect(normalizeIban("de89 3704 0044 0532 0130 00")).toBe(IBAN);
    expect(normalizeIban("DE89370400440532013001")).toBeNull();
  });
});

describe("SEPA mandate from the portal", () => {
  test("registers the mandate at Mollie and keeps only the last four IBAN digits", async () => {
    const customer = portalCustomer();
    const calls = mollie(mandateFlow);
    expect((await signMandate(customer.token)).status).toBe(200);

    const mandateCall = calls.find((c) => c.url.endsWith("/customers/cst_1/mandates"))!;
    expect(mandateCall.body.method).toBe("directdebit");
    expect(mandateCall.body.consumerAccount).toBe(IBAN);

    const [method] = listMethodsForCustomer(customer.id);
    expect(method.gateway).toBe("mollie");
    expect(method.gateway_method_id).toBe("mdt_1");
    expect(method.last4).toBe("3000");
    expect(method.consent_text).toContain("Satar Abdoul");
    expect(JSON.stringify(method)).not.toContain(IBAN);
  });

  test("a mistyped IBAN never reaches Mollie", async () => {
    const customer = portalCustomer();
    const calls = mollie(mandateFlow);
    expect((await signMandate(customer.token, "DE89370400440532013001")).status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  test("is refused while Mollie is switched off", async () => {
    updateSettings({ mollie_enabled: "false" });
    try {
      const customer = portalCustomer();
      expect((await signMandate(customer.token)).status).toBe(400);
    } finally {
      updateSettings({ mollie_enabled: "true" });
    }
  });
});

describe("collecting an invoice by direct debit", () => {
  test("a submitted debit is pending: no retry, no payment link, no pay buttons", async () => {
    const customer = await customerWithMandate();
    const invoiceId = sentInvoice(customer.id);
    const calls = mollie(() => ({ status: 201, body: { id: "tr_debit1", status: "pending" } }));

    const outcome = await attemptAutoBill(invoiceId);
    expect(outcome.status).toBe("pending");
    expect(outcome.emailedPaymentLink).toBe(false);
    expect(calls[0].body).toMatchObject({
      sequenceType: "recurring",
      customerId: "cst_1",
      mandateId: listMethodsForCustomer(customer.id)[0].gateway_method_id,
      amount: { currency: "EUR", value: "270.00" },
    });
    expect(calls[0].headers["Idempotency-Key"]).toBe(`autobill:${invoiceId}:1`);

    const attempt = getDb()
      .query("SELECT status, next_retry_at FROM auto_bill_attempts WHERE invoice_id = ?")
      .get(invoiceId) as { status: string; next_retry_at: string | null };
    expect(attempt).toEqual({ status: "pending", next_retry_at: null });

    const shareToken = getInvoice(invoiceId)!.share_token;
    const page = (await (await app.request(`/api/v1/public/invoices/${shareToken}`)).json()) as any;
    expect(page.data.direct_debit_pending).toBe(true);
    expect(page.data.payment_methods).toEqual([]);
    const pay = await app.request(`/api/v1/public/invoices/${shareToken}/pay`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ gateway: "mollie" }),
    });
    expect(pay.status).toBe(400);
  });

  test("the webhook records the debit once it is paid", async () => {
    const customer = await customerWithMandate();
    const invoiceId = sentInvoice(customer.id);
    mollie(() => ({ status: 201, body: { id: "tr_debit2", status: "pending" } }));
    await attemptAutoBill(invoiceId);

    mollie(() => ({
      body: {
        id: "tr_debit2",
        status: "paid",
        method: "directdebit",
        amount: { value: "270.00", currency: "EUR" },
        paidAt: "2026-12-04T10:00:00+00:00",
        metadata: { invoice_id: invoiceId, auto_bill: "1" },
      },
    }));
    expect((await webhook("tr_debit2")).status).toBe(200);
    expect(getInvoice(invoiceId)!.status).toBe("paid");
  });

  test("a bounced debit is reported once and reopens the invoice for payment", async () => {
    const customer = await customerWithMandate();
    const invoiceId = sentInvoice(customer.id);
    mollie(() => ({ status: 201, body: { id: "tr_debit3", status: "pending" } }));
    await attemptAutoBill(invoiceId);

    mollie(() => ({
      body: {
        id: "tr_debit3",
        status: "failed",
        method: "directdebit",
        amount: { value: "270.00", currency: "EUR" },
        metadata: { invoice_id: invoiceId, auto_bill: "1" },
      },
    }));
    await webhook("tr_debit3");
    await webhook("tr_debit3");

    const failures = getDb()
      .query(
        "SELECT COUNT(*) AS n FROM activity_log WHERE action = 'auto_bill_failed' AND resource_id = ?",
      )
      .get(invoiceId) as { n: number };
    expect(failures.n).toBe(1);
    const shareToken = getInvoice(invoiceId)!.share_token;
    const page = (await (await app.request(`/api/v1/public/invoices/${shareToken}`)).json()) as any;
    expect(page.data.direct_debit_pending).toBe(false);
  });

  test("a debit charged back after it was paid reopens the invoice once", async () => {
    const customer = await customerWithMandate();
    const invoiceId = sentInvoice(customer.id);
    mollie(() => ({ status: 201, body: { id: "tr_debit4", status: "pending" } }));
    await attemptAutoBill(invoiceId);

    const paid = {
      id: "tr_debit4",
      status: "paid",
      method: "directdebit",
      amount: { value: "270.00", currency: "EUR" },
      paidAt: "2026-12-04T10:00:00+00:00",
      metadata: { invoice_id: invoiceId, auto_bill: "1" },
    };
    mollie(() => ({ body: paid }));
    await webhook("tr_debit4");
    expect(getInvoice(invoiceId)!.status).toBe("paid");

    mollie((call) =>
      call.url.endsWith("/chargebacks")
        ? {
            body: {
              _embedded: {
                chargebacks: [
                  {
                    createdAt: "2026-12-09T08:00:00+00:00",
                    reason: { code: "AC06", description: "Account blocked" },
                  },
                ],
              },
            },
          }
        : { body: { ...paid, amountChargedBack: { value: "270.00", currency: "EUR" } } },
    );
    expect((await webhook("tr_debit4")).status).toBe(200);
    await webhook("tr_debit4");

    const invoice = getInvoice(invoiceId)!;
    expect(invoice.status).toBe("sent");
    expect(invoice.amount_paid).toBe(0);
    const amounts = getDb()
      .query("SELECT amount FROM payments WHERE invoice_id = ? ORDER BY payment_date")
      .all(invoiceId);
    expect(amounts).toEqual([{ amount: 270 }, { amount: -270 }]);
    const failures = getDb()
      .query(
        "SELECT COUNT(*) AS n FROM activity_log WHERE action = 'auto_bill_failed' AND resource_id = ?",
      )
      .get(invoiceId) as { n: number };
    expect(failures.n).toBe(1);

    const page = (await (
      await app.request(`/api/v1/public/invoices/${invoice.share_token}`)
    ).json()) as any;
    expect(page.data.direct_debit_pending).toBe(false);
  });

  test("removing the method revokes the mandate at Mollie", async () => {
    const customer = await customerWithMandate();
    const [method] = listMethodsForCustomer(customer.id);
    const calls = mollie(() => ({ status: 204, body: {} }));
    const res = await app.request(
      `/api/v1/public/portal/${customer.token}/payment-methods/${method.id}`,
      { method: "DELETE" },
    );
    expect(res.status).toBe(200);
    expect(calls[0]).toMatchObject({ method: "DELETE" });
    expect(calls[0].url).toEndWith(`/customers/cst_1/mandates/${method.gateway_method_id}`);
    expect(listMethodsForCustomer(customer.id)).toHaveLength(0);
  });
});
