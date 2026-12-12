// KpiCard (step 19): shown with get_kpi_summary results. A row of KPI cards
// (revenue, orders, average order, customers, units) for one period, each
// with its change against the comparison period. Built only from the widget
// library (lib.tsx); every value arrives from the server already computed, so
// the widget does no business arithmetic.
import { KpiGrid, pkr, type KpiCardProps } from "./lib";
import { mount, Shell, useToolResult } from "./shared";

/** get_kpi_summary's structuredContent (KpiSummaryOutput in src/server.ts). */
interface KpiSummary {
  period: { from: string; to: string; label: string };
  compare: { from: string; to: string; label: string } | null;
  kpis: Array<{ key: string; label: string; value: string; previous: string | null; change_pct: number | null; money: boolean }>;
}

/** The library's card props for one KPI. */
function kpiCards(s: KpiSummary): KpiCardProps[] {
  return s.kpis.map((k) => ({
    label: k.label,
    value: k.money ? pkr(k.value) : k.value,
    change: s.compare ? k.change_pct : undefined,
    hint: s.compare && k.previous !== null ? `vs ${k.money ? pkr(k.previous) : k.previous} in ${s.compare.label}` : undefined,
  }));
}

function KpiCardWidget() {
  const { result, connectError } = useToolResult<KpiSummary>("KpiCard");
  return (
    <Shell title="Key numbers" result={result} connectError={connectError}>
      {(s) => (
        <>
          <p className="sub">
            {s.period.label} ({s.period.from} to {s.period.to}){s.compare ? ` · compared with ${s.compare.label}` : ""}
          </p>
          <KpiGrid items={kpiCards(s)} />
        </>
      )}
    </Shell>
  );
}

mount(<KpiCardWidget />);
