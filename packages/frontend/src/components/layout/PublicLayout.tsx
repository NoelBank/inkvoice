import { Printer } from "lucide-react";
import { useEffect, useRef } from "react";
import { Outlet, useLocation, useParams } from "react-router-dom";
import { BrandMark } from "@/components/BrandMark";
import { useTranslation } from "@/i18n";
import { cn } from "@/lib/utils";
import { useBrand } from "@/stores/brand.store";

export function PublicLayout() {
  const { t } = useTranslation();
  const { shareToken } = useParams();
  const location = useLocation();
  const printIframeRef = useRef<HTMLIFrameElement>(null);
  const brandName = useBrand().name;

  // The layout is shared by the public invoice and quote pages — pick the
  // label (header + document title) and preview endpoint by route.
  const isQuote = location.pathname.startsWith("/public/quote/");
  const isTimeReport = location.pathname.startsWith("/public/time/");
  const docLabel = isTimeReport
    ? t("public.time_report")
    : isQuote
      ? t("public.quote")
      : t("public.invoice");

  useEffect(() => {
    const previous = document.title;
    document.title = `${docLabel} · ${brandName}`;
    return () => {
      document.title = previous;
    };
  }, [docLabel, brandName]);

  async function handlePrint() {
    if (isTimeReport) {
      window.print();
      return;
    }
    try {
      const res = await fetch(
        `/api/v1/public/${isQuote ? "quotes" : "invoices"}/${shareToken}/preview`,
      );
      if (!res.ok) return;
      const html = await res.text();
      const iframe = printIframeRef.current;
      if (!iframe) return;
      const doc = iframe.contentDocument || iframe.contentWindow?.document;
      if (!doc) return;
      const printHtml = html.includes("</head>")
        ? html.replace(
            "</head>",
            "<style>@page { size: A4; margin: 10mm; } body { padding: 10mm; }</style></head>",
          )
        : html;
      doc.open();
      doc.write(printHtml);
      doc.close();
      setTimeout(() => {
        iframe.contentWindow?.print();
      }, 300);
    } catch {}
  }

  return (
    <div className="min-h-screen bg-background">
      <header className="flex items-center justify-between px-6 h-14 border-b bg-card print:hidden">
        <div className="flex min-w-0 items-center gap-3">
          <BrandMark />
          <span className="hidden text-sm text-muted-foreground sm:inline">{docLabel}</span>
        </div>
        {shareToken && (
          <button
            type="button"
            onClick={handlePrint}
            className="inline-flex items-center gap-1.5 rounded-md border border-input bg-background px-3 py-1.5 text-sm font-medium hover:bg-accent hover:text-accent-foreground cursor-pointer"
          >
            <Printer className="h-4 w-4" />
            {t("public.print_save_pdf")}
          </button>
        )}
      </header>
      <main
        className={cn("mx-auto px-4 py-8", isQuote || isTimeReport ? "max-w-4xl" : "max-w-6xl")}
      >
        <Outlet />
      </main>
      <iframe
        ref={printIframeRef}
        style={{
          position: "fixed",
          left: "-9999px",
          top: 0,
          width: "210mm",
          height: "297mm",
          border: "none",
        }}
        title="Print"
      />
    </div>
  );
}
