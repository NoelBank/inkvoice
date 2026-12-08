import { type Context, Hono } from "hono";
import { authMiddleware } from "../middleware/auth";
import { isApiToken } from "../services/api-token.service";

// Model Context Protocol over Streamable HTTP, stateless and JSON-only.
// Every tool forwards to the REST API with the caller's key, so validation,
// permissions and activity logging stay in one place.

const SUPPORTED_VERSIONS = ["2025-06-18", "2025-03-26"];

type JsonSchema = Record<string, unknown>;

interface Tool {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  readOnly: boolean;
  request: (args: Record<string, unknown>) => {
    method: "GET" | "POST";
    path: string;
    body?: unknown;
  };
}

const str = (description: string): JsonSchema => ({ type: "string", description });
const isoDate = (description: string): JsonSchema => ({
  type: "string",
  pattern: "^\\d{4}-\\d{2}-\\d{2}$",
  description,
});

function query(params: Record<string, unknown>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") q.set(k, String(v));
  }
  const s = q.toString();
  return s ? `?${s}` : "";
}

const id = (v: unknown) => encodeURIComponent(String(v ?? ""));

const TOOLS: Tool[] = [
  {
    name: "search_customers",
    description: "Find customers by name, email or company. Returns ids for the other tools.",
    inputSchema: {
      type: "object",
      properties: { search: str("Part of a name, email or company"), limit: { type: "integer" } },
    },
    readOnly: true,
    request: (a) => ({
      method: "GET",
      path: `/api/v1/customers${query({ search: a.search, limit: a.limit ?? 50 })}`,
    }),
  },
  {
    name: "list_invoices",
    description:
      "List invoices, newest first. Filter by status (draft, sent, paid, overdue, voided) or customer. Use status 'overdue' or 'sent' for open items.",
    inputSchema: {
      type: "object",
      properties: {
        status: str("draft, sent, paid, overdue or voided"),
        customer_id: str("Customer id"),
        search: str("Invoice number or customer name"),
        limit: { type: "integer" },
      },
    },
    readOnly: true,
    request: (a) => ({
      method: "GET",
      path: `/api/v1/invoices${query({
        status: a.status,
        customer_id: a.customer_id,
        search: a.search,
        limit: a.limit ?? 50,
      })}`,
    }),
  },
  {
    name: "get_invoice",
    description: "Get one invoice with its line items and payments.",
    inputSchema: {
      type: "object",
      properties: { invoice_id: str("Invoice id") },
      required: ["invoice_id"],
    },
    readOnly: true,
    request: (a) => ({ method: "GET", path: `/api/v1/invoices/${id(a.invoice_id)}` }),
  },
  {
    name: "create_invoice_draft",
    description:
      "Create an invoice as a draft. Nothing is sent to the customer; review and send it in the app.",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: str("Customer id"),
        issue_date: isoDate("Invoice date"),
        due_date: isoDate("Due date"),
        service_period_start: isoDate("First day of the service period"),
        service_period_end: isoDate("Last day of the service period"),
        notes: str("Note printed on the invoice"),
        payment_terms: str("Payment terms, e.g. 'Net 14'"),
        items: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            properties: {
              description: str("Line item text"),
              quantity: { type: "number" },
              unit_price: { type: "number", description: "Net price per unit" },
              unit: str("e.g. Stunde, Monat, Stück"),
              tax_rate: { type: "number", description: "Percent, 0 for none" },
            },
            required: ["description", "quantity", "unit_price"],
          },
        },
      },
      required: ["customer_id", "issue_date", "items"],
    },
    readOnly: false,
    request: (a) => ({ method: "POST", path: "/api/v1/invoices", body: a }),
  },
  {
    name: "record_payment",
    description: "Record a payment received for an invoice. Partial payments are allowed.",
    inputSchema: {
      type: "object",
      properties: {
        invoice_id: str("Invoice id"),
        amount: { type: "number" },
        payment_date: isoDate("Date the money arrived"),
        method: str("bank_transfer, cash, card, check, credit or other"),
        reference: str("Bank reference or note"),
      },
      required: ["invoice_id", "amount", "payment_date"],
    },
    readOnly: false,
    request: ({ invoice_id, ...body }) => ({
      method: "POST",
      path: `/api/v1/invoices/${id(invoice_id)}/payments`,
      body,
    }),
  },
  {
    name: "mark_invoice_paid",
    description: "Mark an invoice as fully paid.",
    inputSchema: {
      type: "object",
      properties: { invoice_id: str("Invoice id") },
      required: ["invoice_id"],
    },
    readOnly: false,
    request: (a) => ({ method: "POST", path: `/api/v1/invoices/${id(a.invoice_id)}/mark-paid` }),
  },
  {
    name: "list_time_customers",
    description: "Customers with time tracking terms (hourly rate, included minutes).",
    inputSchema: { type: "object", properties: {} },
    readOnly: true,
    request: () => ({ method: "GET", path: "/api/v1/time-tracking/customers" }),
  },
  {
    name: "time_overview",
    description: "Time entries and included minutes for one customer and month.",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: str("Customer id"),
        month: { type: "string", pattern: "^\\d{4}-\\d{2}$", description: "YYYY-MM" },
      },
      required: ["customer_id", "month"],
    },
    readOnly: true,
    request: (a) => ({
      method: "GET",
      path: `/api/v1/time-tracking/${id(a.customer_id)}/months/${id(a.month)}`,
    }),
  },
  {
    name: "log_time",
    description: "Log working time for a customer.",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: str("Customer id"),
        work_date: isoDate("Day the work was done"),
        minutes: { type: "integer", minimum: 1 },
        description: str("What was done, max 200 characters"),
      },
      required: ["customer_id", "work_date", "minutes", "description"],
    },
    readOnly: false,
    request: ({ customer_id, ...body }) => ({
      method: "POST",
      path: `/api/v1/time-tracking/${id(customer_id)}/entries`,
      body,
    }),
  },
  {
    name: "time_report_link",
    description:
      "Get the shareable link to a customer's monthly time report (entries, credit used, remaining credit). Nothing is sent; share the link or send it from the app.",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: str("Customer id"),
        month: { type: "string", pattern: "^\\d{4}-\\d{2}$", description: "YYYY-MM" },
      },
      required: ["customer_id", "month"],
    },
    readOnly: false,
    request: (a) => ({
      method: "POST",
      path: `/api/v1/time-tracking/${id(a.customer_id)}/months/${id(a.month)}/report`,
    }),
  },
  {
    name: "dashboard_stats",
    description: "Revenue, outstanding and overdue totals.",
    inputSchema: { type: "object", properties: {} },
    readOnly: true,
    request: () => ({ method: "GET", path: "/api/v1/dashboard/stats" }),
  },
];

interface RpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const rpcResult = (rpcId: RpcRequest["id"], result: unknown) => ({
  jsonrpc: "2.0",
  id: rpcId,
  result,
});
const rpcError = (rpcId: RpcRequest["id"], code: number, message: string) => ({
  jsonrpc: "2.0",
  id: rpcId ?? null,
  error: { code, message },
});

export function createMcpRoutes(app: Hono): Hono {
  const mcp = new Hono();

  // Only keys, never the session cookie: a browser page must not be able to drive tools.
  mcp.use("*", async (c, next) => {
    const header = c.req.header("Authorization") ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    if (!isApiToken(token)) {
      c.header("WWW-Authenticate", 'Bearer realm="invoice"');
      return c.json(rpcError(null, -32001, "An API key is required"), 401);
    }
    await next();
  });
  mcp.use("*", authMiddleware);

  mcp.get("/", (c) => c.body(null, 405, { Allow: "POST" }));
  mcp.delete("/", (c) => c.body(null, 405, { Allow: "POST" }));

  mcp.post("/", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(rpcError(null, -32700, "Parse error"), 400);
    }
    const batch = Array.isArray(body);
    const messages = (batch ? body : [body]) as RpcRequest[];
    const responses = [];
    for (const msg of messages) {
      const res = await handle(app, c, msg);
      if (res) responses.push(res);
    }
    if (responses.length === 0) return c.body(null, 202);
    return c.json(batch ? responses : responses[0]);
  });

  return mcp;
}

async function handle(app: Hono, c: Context, msg: RpcRequest) {
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return rpcError(msg?.id, -32600, "Invalid request");
  }
  const isNotification = msg.id === undefined;
  if (isNotification) return null;

  switch (msg.method) {
    case "initialize": {
      const requested = String(msg.params?.protocolVersion ?? "");
      return rpcResult(msg.id, {
        protocolVersion: SUPPORTED_VERSIONS.includes(requested) ? requested : SUPPORTED_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "invoice", version: "1.0.0" },
      });
    }
    case "ping":
      return rpcResult(msg.id, {});
    case "tools/list":
      return rpcResult(msg.id, {
        tools: TOOLS.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
          annotations: { readOnlyHint: t.readOnly, destructiveHint: false },
        })),
      });
    case "tools/call": {
      const tool = TOOLS.find((t) => t.name === msg.params?.name);
      if (!tool) return rpcError(msg.id, -32602, `Unknown tool: ${String(msg.params?.name)}`);
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      const { method, path, body } = tool.request(args);
      // Keep the public host and scheme so links built by the REST API point at this instance.
      const res = await app.request(new URL(path, c.req.url).toString(), {
        method,
        headers: {
          Authorization: c.req.header("Authorization") ?? "",
          "x-forwarded-proto": c.req.header("x-forwarded-proto") ?? "",
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      return rpcResult(msg.id, {
        content: [{ type: "text", text }],
        isError: !res.ok,
      });
    }
    default:
      return rpcError(msg.id, -32601, `Method not found: ${msg.method}`);
  }
}
