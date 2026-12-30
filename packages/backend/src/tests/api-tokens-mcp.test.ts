import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlinkSync } from "node:fs";
import type { Hono } from "hono";
import { createApp } from "../app";
import { closeDatabase, getDb, initDatabase } from "../database/connection";
import { runMigrations } from "../database/migrations";
import { seed } from "../database/seed";
import { updateSettings } from "../services/settings.service";
import { resetEnvCache } from "../utils/env";

const TEST_DB = "./data/test-api-tokens-mcp.db";
let app: Hono;
let session: string;

beforeAll(async () => {
  process.env.DATABASE_PATH = TEST_DB;
  process.env.ADMIN_USER = "admin";
  process.env.ADMIN_PASS = "apitokenstestpass";
  process.env.JWT_SECRET = "test-secret-key-that-is-at-least-32-chars-long";
  process.env.RATE_LIMIT_ENABLED = "false";
  resetEnvCache();
  initDatabase();
  runMigrations();
  await seed();
  app = createApp();
  const res = await app.request("/api/v1/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "apitokenstestpass" }),
  });
  session = ((await res.json()) as { data: { token: string } }).data.token;
});

afterAll(() => {
  closeDatabase();
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      unlinkSync(TEST_DB + suffix);
    } catch {}
  }
});

async function createKey(name = "Claude"): Promise<{ id: string; token: string }> {
  const res = await app.request("/api/v1/api-tokens", {
    method: "POST",
    headers: { Authorization: `Bearer ${session}`, "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { data: { id: string; token: string } }).data;
}

function rpc(token: string, body: unknown) {
  return app.request("/mcp", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("API keys", () => {
  test("a key works against the REST API and only its hash is stored", async () => {
    const { token } = await createKey();
    const res = await app.request("/api/v1/customers", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const stored = getDb().query("SELECT token_hash FROM api_tokens").all() as {
      token_hash: string;
    }[];
    expect(stored.some((r) => r.token_hash === token)).toBe(false);
  });

  test("a revoked key is rejected", async () => {
    const { id, token } = await createKey("revoke me");
    await app.request(`/api/v1/api-tokens/${id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${session}` },
    });
    const res = await app.request("/api/v1/customers", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(401);
  });

  test("a key cannot mint new keys or change two-factor settings", async () => {
    const { token } = await createKey();
    const mint = await app.request("/api/v1/api-tokens", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "escalate" }),
    });
    expect(mint.status).toBe(403);
    const twoFactor = await app.request("/api/v1/auth/2fa/setup", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(twoFactor.status).toBe(403);
  });
});

describe("MCP endpoint", () => {
  test("rejects the session token so a browser cookie cannot drive tools", async () => {
    const res = await rpc(session, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(res.status).toBe(401);
  });

  test("initialize, list tools, and call one through the REST API", async () => {
    const { token } = await createKey();
    const init = await rpc(token, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t" } },
    });
    expect(((await init.json()) as any).result.protocolVersion).toBe("2025-06-18");

    const notified = await rpc(token, { jsonrpc: "2.0", method: "notifications/initialized" });
    expect(notified.status).toBe(202);

    const list = (await (
      await rpc(token, { jsonrpc: "2.0", id: 2, method: "tools/list" })
    ).json()) as any;
    expect(list.result.tools.map((t: { name: string }) => t.name)).toContain(
      "create_invoice_draft",
    );

    getDb().run("INSERT INTO customers (id, name) VALUES ('c-mcp', 'MCP Kunde')");
    const call = (await (
      await rpc(token, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "search_customers", arguments: { search: "MCP Kunde" } },
      })
    ).json()) as any;
    expect(call.result.isError).toBe(false);
    expect(call.result.content[0].text).toContain("c-mcp");
  });

  test("a draft without a currency uses the customer's, else the base currency", async () => {
    const { token } = await createKey();
    getDb().run(
      "INSERT INTO customers (id, name, currency) VALUES ('c-chf', 'CHF Kunde', 'CHF'), ('c-base', 'Kunde', NULL)",
    );
    updateSettings({ base_currency: "EUR" });
    const draftCurrency = async (customerId: string) => {
      const call = (await (
        await rpc(token, {
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: {
            name: "create_invoice_draft",
            arguments: {
              customer_id: customerId,
              issue_date: "2027-01-01",
              items: [{ description: "Betreuung", quantity: 1, unit_price: 59 }],
            },
          },
        })
      ).json()) as any;
      return JSON.parse(call.result.content[0].text).data.currency;
    };
    expect(await draftCurrency("c-chf")).toBe("CHF");
    expect(await draftCurrency("c-base")).toBe("EUR");
  });

  test("a failing REST call comes back as a tool error, not a protocol error", async () => {
    const { token } = await createKey();
    const call = (await (
      await rpc(token, {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "get_invoice", arguments: { invoice_id: "missing" } },
      })
    ).json()) as any;
    expect(call.result.isError).toBe(true);
  });
});
