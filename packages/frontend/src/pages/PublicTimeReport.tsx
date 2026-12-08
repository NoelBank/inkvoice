import { useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import { useTranslation } from "@/i18n";
import { formatDate } from "@/lib/utils";

interface TimeReport {
  customer_name: string;
  month: string;
  included_minutes_per_month: number;
  entries: { work_date: string; minutes: number; description: string }[];
  balance: {
    worked_minutes: number;
    released_minutes: number;
    credit_before_minutes: number;
    credit_used_minutes: number;
    billed_minutes: number;
    credit_after_minutes: number;
  };
}

function formatMinutes(minutes: number): string {
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")} h`;
}

export default function PublicTimeReport() {
  const { t, language } = useTranslation();
  const { shareToken } = useParams();
  const [report, setReport] = useState<TimeReport | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    let current = true;
    fetch(`/api/v1/public/time-reports/${shareToken}`)
      .then(async (res) => {
        const body = (await res.json().catch(() => null)) as { data?: TimeReport } | null;
        if (!current) return;
        if (res.ok && body?.data) setReport(body.data);
        else setError(true);
      })
      .catch(() => current && setError(true));
    return () => {
      current = false;
    };
  }, [shareToken]);

  if (error) {
    return (
      <div className="py-20 text-center">
        <h2 className="text-xl text-muted-foreground">{t("public.time_report_not_found")}</h2>
      </div>
    );
  }

  if (!report) {
    return (
      <div className="flex justify-center py-20" role="status">
        <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
        <span className="sr-only">{t("common.loading")}</span>
      </div>
    );
  }

  const [year, month] = report.month.split("-").map(Number);
  const monthName = new Intl.DateTimeFormat(language, {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(Date.UTC(year, month - 1, 1)));
  const { balance } = report;

  const summary: Array<[string, string]> = [
    [t("public.time_report_included"), formatMinutes(report.included_minutes_per_month)],
    [t("public.time_report_credit_before"), formatMinutes(balance.credit_before_minutes)],
    [t("public.time_report_credit_used"), formatMinutes(balance.credit_used_minutes)],
    ...(balance.billed_minutes > 0
      ? [
          [t("public.time_report_billed"), formatMinutes(balance.billed_minutes)] as [
            string,
            string,
          ],
        ]
      : []),
    [t("public.time_report_credit_after"), formatMinutes(balance.credit_after_minutes)],
  ];

  return (
    <article className="rounded-xl border bg-card p-6 shadow-sm sm:p-8 print:border-0 print:p-0 print:shadow-none">
      <header className="mb-6">
        <h1 className="text-2xl font-semibold tracking-tight">
          {t("public.time_report_heading", { month: monthName })}
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          {t("public.time_report_for", { customer: report.customer_name })}
        </p>
      </header>

      {report.entries.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("public.time_report_no_entries")}</p>
      ) : (
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b text-left text-xs text-muted-foreground">
              <th className="py-2 pr-4 font-medium">{t("public.time_report_date")}</th>
              <th className="py-2 pr-4 font-medium">{t("public.time_report_task")}</th>
              <th className="py-2 text-right font-medium">{t("public.time_report_duration")}</th>
            </tr>
          </thead>
          <tbody>
            {report.entries.map((e, i) => (
              <tr key={`${e.work_date}-${i}`} className="border-b align-top last:border-0">
                <td className="whitespace-nowrap py-2 pr-4 text-muted-foreground">
                  {formatDate(e.work_date)}
                </td>
                <td className="break-words py-2 pr-4">{e.description}</td>
                <td className="whitespace-nowrap py-2 text-right tabular-nums">
                  {formatMinutes(e.minutes)}
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="border-t font-semibold">
              <td className="py-2 pr-4" colSpan={2}>
                {t("public.time_report_total")}
              </td>
              <td className="py-2 text-right tabular-nums">
                {formatMinutes(balance.worked_minutes)}
              </td>
            </tr>
          </tfoot>
        </table>
      )}

      <dl className="mt-8 space-y-1.5 border-t pt-4 text-sm">
        {summary.map(([label, value]) => (
          <div key={label} className="flex justify-between gap-4">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
    </article>
  );
}
