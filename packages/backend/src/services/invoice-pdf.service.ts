import { localizePaymentTerms } from "../utils/payment-terms";
import { buildXmlInvoiceData } from "../xml/build-data";
import { buildInvoicePdf, type InvoicePdfLanguage } from "./einvoice-pdf.service";
import { buildInvoiceContext, renderInvoiceHtml } from "./pdf.service";

const TEXT = {
  de: {
    paid: "Bereits gezahlt",
    cashDiscountApplied: "Gewährtes Skonto",
    balanceDue: "Offener Betrag",
    cashDiscount: (deadline: string, discount: string, total: string) =>
      `Bei Zahlung bis ${deadline}: ${discount} Skonto, zu zahlen sind dann ${total}.`,
  },
  en: {
    paid: "Already paid",
    cashDiscountApplied: "Cash discount applied",
    balanceDue: "Balance due",
    cashDiscount: (deadline: string, discount: string, total: string) =>
      `If paid by ${deadline}: ${discount} cash discount, leaving ${total} to pay.`,
  },
};

/**
 * The invoice as a PDF attachment. The server can't print the HTML template,
 * so the page looks different, but it has to state the same things. Language
 * and the § 19 UStG note can exist only in the template, so they are read from
 * the rendered HTML.
 */
export async function renderPrintedInvoicePdf(invoiceId: string): Promise<Uint8Array> {
  const data = buildXmlInvoiceData(invoiceId);
  const context = buildInvoiceContext(invoiceId);
  if (!context) throw new Error("Invoice not found");
  const html = renderInvoiceHtml(invoiceId) ?? "";

  const language: InvoicePdfLanguage =
    /<html[^>]*\slang="de/i.test(html) || /^de\b/i.test(data.locale ?? "") ? "de" : "en";
  const text = TEXT[language];

  const taxFree = data.tax_breakdown.every((tax) => tax.tax_rate === 0);
  const rowsAfterTotal: Array<[string, string]> = [];
  if (context.has_cash_discount_applied) {
    rowsAfterTotal.push([text.cashDiscountApplied, `- ${context.formatted_cash_discount_applied}`]);
  }
  if (context.has_payments) {
    rowsAfterTotal.push([text.paid, `- ${context.formatted_amount_paid}`]);
  }
  if (rowsAfterTotal.length > 0) {
    rowsAfterTotal.push([text.balanceDue, context.formatted_balance_due]);
  }

  return buildInvoicePdf(
    {
      ...data,
      payment_terms: localizePaymentTerms(data.payment_terms, language),
      kleinunternehmer:
        data.kleinunternehmer || (taxFree && /§(\s|&nbsp;)*19\b[^<]*UStG/.test(html)),
      // Zero rated without a reason means "no tax", which needs no row.
      tax_breakdown: data.tax_breakdown.filter(
        (tax) => tax.tax_rate > 0 || !["Z", "S"].includes(tax.category_code.toUpperCase()),
      ),
    },
    {
      language,
      rowsAfterTotal,
      extraNotes:
        context.has_cash_discount && context.cash_discount_deadline
          ? [
              text.cashDiscount(
                context.cash_discount_deadline,
                context.formatted_cash_discount,
                context.formatted_cash_discounted_total,
              ),
            ]
          : [],
    },
  );
}
