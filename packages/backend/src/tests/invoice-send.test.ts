import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import crypto from "node:crypto";
import { unlinkSync } from "node:fs";
import { PDFDocument } from "pdf-lib";
import { closeDatabase, getDb, initDatabase } from "../database/connection";
import { runMigrations } from "../database/migrations";
import { seed } from "../database/seed";
import * as emailService from "../services/email.service";
import { createInvoice, finaliseForSending } from "../services/invoice.service";
import {
  resolvePublicOrigin,
  sendInvoiceEmail,
  shouldAttachEinvoice,
} from "../services/invoice-send.service";
import { getAllSettings, updateSettings } from "../services/settings.service";
import { resetEnvCache } from "../utils/env";
import { initXmlProfiles } from "../xml/init";
import { pdfTextRuns } from "./pdf-text";

const TEST_DB = "./data/test-invoice-send.db";
let customerId: string;

beforeAll(async () => {
  process.env.DATABASE_PATH = TEST_DB;
  process.env.ADMIN_USER = "admin";
  process.env.ADMIN_PASS = "invoicesendtestpass";
  process.env.JWT_SECRET = "test-secret-key-that-is-at-least-32-chars-long";
  resetEnvCache();
  initDatabase();
  runMigrations();
  await seed();
  customerId = crypto.randomBytes(16).toString("hex");
  getDb().run("INSERT INTO customers (id, name, email) VALUES (?, ?, ?)", [
    customerId,
    "Send Co",
    "billing@send.test",
  ]);
});

afterAll(() => {
  closeDatabase();
  for (const s of ["", "-wal", "-shm"]) {
    try {
      unlinkSync(TEST_DB + s);
    } catch {}
  }
});

function newDraft() {
  return createInvoice({
    customer_id: customerId,
    issue_date: "2026-09-04",
    currency: "USD",
    items: [{ description: "Work", quantity: 1, unit_price: 100 }],
  });
}

describe("finaliseForSending", () => {
  test("a draft becomes sent, published, and share-linked", () => {
    const inv = newDraft();
    expect(inv.status).toBe("draft");
    expect(inv.is_published).toBe(0);
    expect(inv.share_token).toBeNull();
    const draftPlaceholderNumber = inv.invoice_number;

    const finalised = finaliseForSending(inv.id)!;
    expect(finalised.status).toBe("sent");
    expect(finalised.is_published).toBe(1);
    expect(finalised.share_token).toBeTruthy();
    // It returns the post-write state, not the pre-write row the caller had.
    // markSent replaces the draft placeholder number with a real one, so this
    // only holds if the caller actually gets the re-read row.
    expect(finalised.invoice_number).not.toBe(draftPlaceholderNumber);
  });

  test("it is idempotent and keeps the existing share token", () => {
    const inv = newDraft();
    const first = finaliseForSending(inv.id)!;
    const again = finaliseForSending(inv.id)!;
    expect(again.share_token).toBe(first.share_token);
    expect(again.invoice_number).toBe(first.invoice_number);
    expect(again.status).toBe("sent");
  });

  test("it leaves a paid invoice alone but still publishes it", () => {
    const inv = newDraft();
    finaliseForSending(inv.id);
    // Construct a real "not draft, not published" invoice: paid, but with
    // publication rolled back as if it had never gone through the draft
    // branch. If the publish call ever moved inside the draft-only branch,
    // this invoice would stay unpublished and the assertions below would fail.
    getDb().run(
      "UPDATE invoices SET status = 'paid', is_published = 0, share_token = NULL WHERE id = ?",
      [inv.id],
    );
    const after = finaliseForSending(inv.id)!;
    expect(after.status).toBe("paid");
    expect(after.is_published).toBe(1);
    expect(after.share_token).toBeTruthy();
  });

  test("it returns null for a missing invoice", () => {
    expect(finaliseForSending("nope")).toBeNull();
  });
});

describe("resolvePublicOrigin", () => {
  test("prefers the request origin", () => {
    process.env.PUBLIC_BASE_URL = "https://env.example";
    resetEnvCache();
    expect(resolvePublicOrigin("https://req.example")).toBe("https://req.example");
  });

  test("falls back to PUBLIC_BASE_URL", () => {
    process.env.PUBLIC_BASE_URL = "https://env.example";
    resetEnvCache();
    expect(resolvePublicOrigin(undefined)).toBe("https://env.example");
  });

  test("returns empty string when neither is set", () => {
    process.env.PUBLIC_BASE_URL = "";
    resetEnvCache();
    expect(resolvePublicOrigin(undefined)).toBe("");
  });
});

describe("sendInvoiceEmail", () => {
  const previousSmtpHost = process.env.SMTP_HOST;

  beforeAll(() => {
    // isEmailConfigured() must resolve true here so these tests reach the
    // invoice/recipient checks, not the email-configured short circuit.
    // This only sets envSmtpConfig() to non-null, it never builds a
    // transporter or opens a network connection (that only happens via
    // getTransporterForActiveContext, which sendEmail calls, not
    // isEmailConfigured), so no real SMTP connection is attempted.
    process.env.SMTP_HOST = "smtp.test.invalid";
    resetEnvCache();
  });

  afterAll(() => {
    if (previousSmtpHost === undefined) {
      delete process.env.SMTP_HOST;
    } else {
      process.env.SMTP_HOST = previousSmtpHost;
    }
    resetEnvCache();
  });

  test("404s on a missing invoice", async () => {
    const result = await sendInvoiceEmail("nope");
    expect(result.success).toBe(false);
    if (!result.success) expect(result.status).toBe(404);
  });

  test("400s when the customer has no email and none is supplied", async () => {
    const noEmailCustomer = crypto.randomBytes(16).toString("hex");
    getDb().run("INSERT INTO customers (id, name) VALUES (?, ?)", [noEmailCustomer, "No Email Co"]);
    const inv = createInvoice({
      customer_id: noEmailCustomer,
      issue_date: "2026-09-04",
      currency: "USD",
      items: [{ description: "Work", quantity: 1, unit_price: 10 }],
    });
    const result = await sendInvoiceEmail(inv.id);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.status).toBe(400);
  });

  test("formats {{total}} and {{due_date}} using customer language and configured number/date formats", async () => {
    const sent: Array<{ subject: string; html: string; text?: string }> = [];
    const realEmail = { ...emailService };
    mock.module("../services/email.service", () => ({
      ...realEmail,
      isEmailConfigured: async () => true,
      sendEmail: async (opts: Parameters<typeof emailService.sendEmail>[0]) => {
        sent.push({ subject: opts.subject, html: opts.html, text: opts.text });
        return { success: true as const };
      },
    }));

    try {
      updateSettings({
        number_format: "1.000,00",
        date_format: "DD.MM.YYYY",
        invoice_email_subject: "Rechnung {{invoice_number}}",
        invoice_email_body: "Gesamt: {{total}} — Fällig: {{due_date}}",
      });

      const deCustomer = crypto.randomBytes(16).toString("hex");
      getDb().run("INSERT INTO customers (id, name, email, language) VALUES (?, ?, ?, ?)", [
        deCustomer,
        "Kunde GmbH",
        "kunde@example.de",
        "de-DE",
      ]);
      const inv = createInvoice({
        customer_id: deCustomer,
        issue_date: "2026-11-12",
        due_date: "2026-11-26",
        currency: "EUR",
        items: [{ description: "Beratung", quantity: 1, unit_price: 1234.56 }],
      });

      const res = await sendInvoiceEmail(inv.id, { origin: "https://billing.example.com" });
      expect(res.success).toBe(true);
      expect(sent.length).toBe(1);
      expect(sent[0].text).toContain("1.234,56\u00a0€");
      expect(sent[0].text).toContain("26.11.2026");

      // Also works via number_format alone when customer has no language set.
      sent.length = 0;
      const plainInv = createInvoice({
        customer_id: customerId,
        issue_date: "2026-11-12",
        due_date: "2026-11-26",
        currency: "EUR",
        items: [{ description: "Beratung", quantity: 1, unit_price: 1234.56 }],
      });
      const res2 = await sendInvoiceEmail(plainInv.id, { origin: "https://billing.example.com" });
      expect(res2.success).toBe(true);
      expect(sent[0].text).toContain("1.234,56\u00a0€");
      expect(sent[0].text).toContain("26.11.2026");
    } finally {
      mock.module("../services/email.service", () => realEmail);
      updateSettings({
        number_format: "1,000.00",
        date_format: "YYYY-MM-DD",
        invoice_email_subject: "",
        invoice_email_body: "",
      });
    }
  });
});

describe("invoice PDF in the email", () => {
  const realEmail = { ...emailService };
  let attachments: NonNullable<Parameters<typeof emailService.sendEmail>[0]["attachments"]> = [];
  let germanTemplateId: string;

  beforeEach(() => {
    initXmlProfiles();
    mock.module("../services/email.service", () => ({
      ...realEmail,
      isEmailConfigured: async () => true,
      sendEmail: async (opts: Parameters<typeof emailService.sendEmail>[0]) => {
        attachments = opts.attachments ?? [];
        return { success: true as const };
      },
    }));
    germanTemplateId = (
      getDb().query("SELECT id FROM templates WHERE name = 'Deutsch'").get() as { id: string }
    ).id;
    updateSettings({
      company_name: "Erika Muster",
      company_address: "Musterweg 1\n30159 Hannover",
      company_country: "DE",
      company_tax_id: "12/345/67890",
      company_bank_details: "IBAN: DE02120300000000202051\nBIC: BYLADEM1001",
      number_format: "1.000,00",
      date_format: "DD.MM.YYYY",
    });
  });

  afterAll(() => {
    mock.module("../services/email.service", () => realEmail);
    updateSettings({ einvoice_enabled: "false", company_country: "" });
  });

  function germanInvoice(items = [{ description: "Quartalsrate", quantity: 1, unit_price: 200 }]) {
    return createInvoice({
      customer_id: customerId,
      issue_date: "2027-01-01",
      due_date: "2027-01-15",
      currency: "EUR",
      payment_terms: "Net 14",
      template_id: germanTemplateId,
      items,
    });
  }

  async function sentPdfText(invoiceId: string, opts = {}) {
    const result = await sendInvoiceEmail(invoiceId, opts);
    expect(result.success).toBe(true);
    expect(attachments.map((a) => a.contentType)).toEqual(["application/pdf"]);
    return pdfTextRuns(new Uint8Array(attachments[0].content));
  }

  test("is attached without the e-invoice module and says what the printed invoice says", async () => {
    updateSettings({ einvoice_enabled: "false" });
    const inv = germanInvoice();
    const text = await sentPdfText(inv.id);

    const number = finaliseForSending(inv.id)!.invoice_number;
    expect(attachments[0].filename).toBe(`${number}.pdf`);
    expect(text).toContain("RECHNUNG");
    expect(text).toContain(number);
    expect(text).toContain("15.01.2027");
    expect(text).toContain("200,00\u00a0€");
    expect(text).toContain("IBAN: DE02120300000000202051");
    expect(text).toContain("Steuernummer: 12/345/67890");
    expect(text.join("\n")).toContain("§19 Abs.1 UStG");
    expect(text.join("\n")).not.toContain("Umsatzsteuer 0");
    expect(text.join("\n")).not.toContain("XML");
  });

  test("replaces an e-invoice that a scheduled email leaves out because of errors", async () => {
    updateSettings({ einvoice_enabled: "true" });
    const inv = germanInvoice();
    const text = await sentPdfText(inv.id, { skipInvalidEinvoice: true });
    expect(attachments[0].filename).not.toContain("zugferd");
    expect(text).toContain("RECHNUNG");
  });

  test("is not added next to an attached e-invoice", async () => {
    updateSettings({ einvoice_enabled: "true" });
    await sentPdfText(germanInvoice().id);
    expect(attachments[0].filename).toContain("zugferd");
  });

  test("is in English for an invoice printed in English", async () => {
    updateSettings({ einvoice_enabled: "false" });
    const text = await sentPdfText(newDraft().id);
    expect(text).toContain("INVOICE");
    expect(text).not.toContain("RECHNUNG");
  });

  test("continues on further pages instead of cutting off a long invoice", async () => {
    updateSettings({ einvoice_enabled: "false" });
    const items = Array.from({ length: 80 }, (_, i) => ({
      description: `Leistung ${i + 1}`,
      quantity: 1,
      unit_price: 10,
    }));
    await sentPdfText(germanInvoice(items).id);
    const pdf = await PDFDocument.load(attachments[0].content);
    expect(pdf.getPageCount()).toBeGreaterThan(1);
  });

  test("shows what was already paid and what is still due", async () => {
    updateSettings({ einvoice_enabled: "false" });
    const inv = germanInvoice();
    finaliseForSending(inv.id);
    getDb().run("UPDATE invoices SET amount_paid = 50 WHERE id = ?", [inv.id]);
    const text = await sentPdfText(inv.id);
    expect(text).toContain("Offener Betrag");
    expect(text).toContain("150,00\u00a0€");
  });
});

describe("shouldAttachEinvoice", () => {
  test('a disabled module (stored as the string "false") attaches nothing', () => {
    expect(shouldAttachEinvoice({ einvoice_enabled: "false" }, {})).toBe(false);
  });

  test("the seeded default on a fresh install attaches nothing", () => {
    expect(shouldAttachEinvoice(getAllSettings(), {})).toBe(false);
  });

  test("a missing setting attaches nothing", () => {
    expect(shouldAttachEinvoice({}, {})).toBe(false);
  });

  test("an enabled module attaches unless the caller opts out", () => {
    expect(shouldAttachEinvoice({ einvoice_enabled: "true" }, {})).toBe(true);
    expect(shouldAttachEinvoice({ einvoice_enabled: "true" }, { attachEinvoice: false })).toBe(
      false,
    );
  });
});
