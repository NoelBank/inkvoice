import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { unlinkSync } from "node:fs";
import type { Hono } from "hono";
import { createApp } from "../app";
import { closeDatabase, getDb, initDatabase } from "../database/connection";
import { runMigrations } from "../database/migrations";
import { seed } from "../database/seed";
import { listMethodsForCustomer } from "../services/customer-payment-method.service";
import { stripeGateway } from "../services/payment-gateways/stripe.gateway";
import { updateSettings } from "../services/settings.service";
import { setStripeClientResolver, setStripeConfiguredChecker } from "../services/stripe.service";
import { resetEnvCache } from "../utils/env";

const TEST_DB = "./data/test-portal-card-setup.db";
const CUSTOMER = "c-card-setup";
const PORTAL = "portal-card-setup-token";
let app: Hono;
let sessionParams: any[] = [];
let createdCustomers = 0;

const fakeStripe = {
  customers: {
    create: async () => {
      createdCustomers++;
      return { id: "cus_new" };
    },
  },
  checkout: {
    sessions: {
      create: async (params: any) => {
        sessionParams.push(params);
        return { url: "https://checkout.stripe.test/setup" };
      },
    },
  },
  setupIntents: {
    retrieve: async () => ({ status: "succeeded", payment_method: "pm_1", customer: "cus_new" }),
  },
  paymentMethods: {
    retrieve: async () => ({
      card: { brand: "visa", last4: "4242", exp_month: 12, exp_year: 2030 },
    }),
  },
};

beforeAll(async () => {
  process.env.DATABASE_PATH = TEST_DB;
  process.env.ADMIN_USER = "admin";
  process.env.ADMIN_PASS = "cardsetuptestpass";
  process.env.JWT_SECRET = "test-secret-key-that-is-at-least-32-chars-long";
  resetEnvCache();
  initDatabase();
  runMigrations();
  await seed();
  app = createApp();
  getDb().run(
    "INSERT INTO customers (id, name, email, portal_enabled) VALUES (?, 'Karte Test', 'k@example.com', 1)",
    [CUSTOMER],
  );
  getDb().run("INSERT INTO portal_tokens (token, customer_id) VALUES (?, ?)", [PORTAL, CUSTOMER]);
  setStripeConfiguredChecker(() => true);
  setStripeClientResolver(async () => fakeStripe as any);
});

beforeEach(() => {
  sessionParams = [];
  createdCustomers = 0;
  updateSettings({ stripe_enabled: "true" });
});

afterAll(() => {
  setStripeClientResolver(null);
  setStripeConfiguredChecker(null);
  closeDatabase();
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      unlinkSync(TEST_DB + suffix);
    } catch {}
  }
});

function startSetup(consent = "Sie ermächtigen Test, diese Karte zu belasten.") {
  return app.request(`/api/v1/public/portal/${PORTAL}/payment-methods/setup`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://invoice.example.com" },
    body: JSON.stringify({ consent_text: consent }),
  });
}

function completeSetup(sessionMetadata: Record<string, string>) {
  const event = {
    type: "checkout.session.completed",
    data: {
      object: {
        id: "cs_setup",
        mode: "setup",
        status: "complete",
        setup_intent: "seti_1",
        metadata: sessionMetadata,
      },
    },
  };
  setStripeClientResolver(
    async () => ({ ...fakeStripe, webhooks: { constructEvent: () => event } }) as any,
  );
  return stripeGateway.handleWebhook({
    rawBody: JSON.stringify(event),
    headers: { "stripe-signature": "t=1,v1=test" },
  });
}

describe("saving a card from the customer portal", () => {
  test("is refused while Stripe is switched off in Settings", async () => {
    updateSettings({ stripe_enabled: "false" });
    const res = await startSetup();
    expect(res.status).toBe(400);
    expect(sessionParams).toHaveLength(0);
  });

  test("is refused without the consent text the customer agreed to", async () => {
    const res = await startSetup("  ");
    expect(res.status).toBe(400);
  });

  test("opens a setup checkout that charges nothing and returns to the portal", async () => {
    const res = await startSetup();
    expect(res.status).toBe(200);
    const params = sessionParams[0];
    expect(params.mode).toBe("setup");
    expect(params.line_items).toBeUndefined();
    expect(params.metadata.customer_id).toBe(CUSTOMER);
    expect(params.success_url).toBe(`https://invoice.example.com/portal/${PORTAL}?card=saved`);
  });

  test("the completed setup saves the card with the consent, without recording a payment", async () => {
    const result = await completeSetup({
      save_card: "1",
      customer_id: CUSTOMER,
      consent_text: "Sie ermächtigen Test, diese Karte zu belasten.",
    });
    expect(result.recorded).toBe(false);
    const [method] = listMethodsForCustomer(CUSTOMER);
    expect(method.last4).toBe("4242");
    expect(method.gateway_customer_id).toBe("cus_new");
    expect(method.consent_text).toContain("ermächtigen");
    expect(method.is_default).toBe(1);
    expect((getDb().query("SELECT COUNT(*) AS n FROM payments").get() as { n: number }).n).toBe(0);
  });

  test("a second card goes onto the same Stripe customer", async () => {
    setStripeClientResolver(async () => fakeStripe as any);
    await startSetup();
    expect(createdCustomers).toBe(0);
    expect(sessionParams[0].customer).toBe("cus_new");
  });
});
