import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlinkSync } from "node:fs";
import type { Hono } from "hono";
import { createApp } from "../app";
import { closeDatabase, getDb, initDatabase } from "../database/connection";
import { runMigrations } from "../database/migrations";
import { seed } from "../database/seed";
import { createApiToken } from "../services/api-token.service";
import { createEntry, saveTerms } from "../services/time-tracking.service";
import { resetEnvCache } from "../utils/env";

const TEST_DB = "./data/test-time-report.db";
const CUSTOMER = "c-report";
let app: Hono;
let key: string;

beforeAll(async () => {
  process.env.DATABASE_PATH = TEST_DB;
  process.env.ADMIN_USER = "admin";
  process.env.ADMIN_PASS = "timereporttestpass";
  process.env.JWT_SECRET = "test-secret-key-that-is-at-least-32-chars-long";
  resetEnvCache();
  initDatabase();
  runMigrations();
  await seed();
  app = createApp();
  const admin = getDb().query("SELECT id FROM users LIMIT 1").get() as { id: string };
  key = createApiToken(admin.id, "test").token;
  getDb().run(
    "INSERT INTO customers (id, name, email) VALUES (?, 'Lutz Test', 'lutz@example.com')",
    [CUSTOMER],
  );
  saveTerms(CUSTOMER, {
    hourly_rate: 90,
    included_minutes_per_month: 30,
    included_from: "2026-09",
  });
  createEntry(CUSTOMER, {
    work_date: "2026-11-03",
    minutes: 20,
    description: "Text auf Startseite",
  });
  createEntry(CUSTOMER, { work_date: "2026-11-20", minutes: 25, description: "Bild getauscht" });
});

afterAll(() => {
  closeDatabase();
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      unlinkSync(TEST_DB + suffix);
    } catch {}
  }
});

function post(path: string, headers: Record<string, string> = {}) {
  return app.request(`https://invoice.example.com${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", ...headers },
    body: "{}",
  });
}

async function createLink() {
  const res = await post(`/api/v1/time-tracking/${CUSTOMER}/months/2026-11/report`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: { token: string; url: string } }).data;
}

describe("time report", () => {
  test("one stable link per customer and month, on the public host", async () => {
    const first = await createLink();
    const second = await createLink();
    expect(second.token).toBe(first.token);
    expect(first.url).toBe(`https://invoice.example.com/public/time/${first.token}`);
  });

  test("the public page shows the month's entries and the credit, without auth", async () => {
    const { token } = await createLink();
    const res = await app.request(`/api/v1/public/time-reports/${token}`);
    expect(res.status).toBe(200);
    const { data } = (await res.json()) as any;
    expect(data.customer_name).toBe("Lutz Test");
    expect(data.entries.map((e: { description: string }) => e.description)).toEqual([
      "Text auf Startseite",
      "Bild getauscht",
    ]);
    expect(data.balance.worked_minutes).toBe(45);
    expect(data.balance.credit_used_minutes).toBe(45);
    expect(data.balance.billed_minutes).toBe(0);
  });

  test("the public page does not expose the hourly rate", async () => {
    const { token } = await createLink();
    const body = await (await app.request(`/api/v1/public/time-reports/${token}`)).text();
    expect(body).not.toContain("hourly_rate");
  });

  test("an unknown token is not found", async () => {
    const res = await app.request("/api/v1/public/time-reports/nope");
    expect(res.status).toBe(404);
  });

  test("sending to a customer without an email address fails instead of pretending", async () => {
    getDb().run("INSERT INTO customers (id, name) VALUES ('c-no-mail', 'Ohne Mail')");
    saveTerms("c-no-mail", {
      hourly_rate: 70,
      included_minutes_per_month: 30,
      included_from: "2026-09",
    });
    const res = await post("/api/v1/time-tracking/c-no-mail/months/2026-11/report/send");
    expect(res.status).toBe(400);
  });

  test("the MCP tool returns a link on the host the client called", async () => {
    const res = await app.request("https://invoice.example.com/mcp", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "time_report_link",
          arguments: { customer_id: CUSTOMER, month: "2026-11" },
        },
      }),
    });
    const call = (await res.json()) as any;
    expect(call.result.isError).toBe(false);
    expect(call.result.content[0].text).toContain("https://invoice.example.com/public/time/");
  });
});
