// Step 19: the widget library. Small, composable pieces every widget page
// builds from, so the dashboard the model composes looks like ONE product:
//
//   KpiCard / KpiGrid   one number with its label and change    (get_kpi_summary)
//   DataTable           rows and typed columns                    (list_orders, get_city_performance)
//   ColumnChart         a trend over time, actual or forecast     (get_sales_summary by month, get_sales_forecast)
//   RankBars            a ranking with "all others"               (get_sales_summary by product or customer)
//   Field / FormActions a labelled form control and its buttons   (open_order_form)
//   ReportSection       a titled block of a finished report       (generate_sales_report, view_report_progress)
//
// Consistent props: every piece takes plain values (strings and numbers),
// never a company, a user or a tool name, so none of them can call a tool or
// choose whose data it shows. Theming comes from styles.css, whose variables
// follow the host's light or dark theme.
//
// SAFETY: every value from the server (customer, product and city names) is
// rendered as TEXT through React, which escapes it. Nothing here builds HTML
// from data, and no piece accepts HTML. A product named "<img onerror=...>"
// shows as those characters (book lesson 20.7). This file imports only React,
// so it can be rendered on its own in a test (widgets/widget-library.node.ts).
import type { ReactNode } from "react";

/** "4329305.00" -> "PKR 4,329,305.00". Money arrives as text; this is display only. */
export function pkr(money: string | number | null | undefined): string {
  if (money === null || money === undefined || money === "") return "—";
  const n = Number(money);
  if (!Number.isFinite(n)) return String(money);
  return `PKR ${n.toLocaleString("en-PK", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** 12.345 -> "+12.3%", null -> "no earlier data". */
export function percent(change: number | null | undefined): string {
  if (change === null || change === undefined || !Number.isFinite(change)) return "no earlier data";
  return `${change > 0 ? "+" : ""}${change.toFixed(1)}%`;
}

// --- KPI cards -----------------------------------------------------------------

export interface KpiCardProps {
  label: string;
  /** Already formatted for display, e.g. pkr(...) or a count. */
  value: string;
  /** Change against the comparison period, in percent; null when there is none. */
  change?: number | null | undefined;
  /** A short line under the value, e.g. "vs PKR 1,200.00 in February". */
  hint?: string | undefined;
}

export function KpiCard({ label, value, change, hint }: KpiCardProps) {
  const tone = change === null || change === undefined ? "" : change > 0 ? "up" : change < 0 ? "down" : "";
  return (
    <div className="kpi" role="group" aria-label={label}>
      <span className="kpi-label">{label}</span>
      <strong className="kpi-value">{value}</strong>
      {change !== undefined && <span className={`kpi-change ${tone}`}>{percent(change)}</span>}
      {hint && <span className="kpi-hint">{hint}</span>}
    </div>
  );
}

export function KpiGrid({ items }: { items: KpiCardProps[] }) {
  return (
    <div className="kpi-grid">
      {items.map((item) => (
        <KpiCard key={item.label} {...item} />
      ))}
    </div>
  );
}

// --- Table ---------------------------------------------------------------------

export type CellValue = string | number | null;

export interface Column<T> {
  key: keyof T & string;
  label: string;
  /** Right-aligned, tabular numbers. */
  numeric?: boolean;
  /** Turns the raw value into display text (e.g. pkr). Never returns HTML. */
  format?: (value: T[keyof T]) => string;
}

export function DataTable<T extends Record<string, CellValue>>({
  caption,
  columns,
  rows,
  rowKey,
}: {
  caption: string;
  columns: Column<T>[];
  rows: T[];
  rowKey: (row: T, index: number) => string;
}) {
  return (
    <div className="table-wrap">
      <table>
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr>
            {columns.map((c) => (
              <th scope="col" key={c.key} className={c.numeric ? "num" : undefined}>
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={rowKey(row, i)}>
              {columns.map((c) => (
                <td key={c.key} className={c.numeric ? "num" : undefined}>
                  {c.format ? c.format(row[c.key]) : String(row[c.key] ?? "—")}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// --- Charts --------------------------------------------------------------------

export interface ColumnPoint {
  label: string;
  value: number;
  /** Tooltip and accessible name of the column. */
  title: string;
  /** A forecast column is drawn hatched-light, so it never looks like a fact. */
  kind?: "actual" | "forecast";
}

/** Columns over time. Plain SVG: no chart library, nothing loaded from outside. */
export function ColumnChart({ points, ariaLabel }: { points: ColumnPoint[]; ariaLabel: string }) {
  const max = Math.max(...points.map((p) => p.value), 1);
  const width = Math.max(points.length * 44, 240);
  const height = 160;
  return (
    <svg viewBox={`0 0 ${width} ${height + 34}`} width="100%" role="img" aria-label={ariaLabel}>
      {points.map((p, i) => {
        const h = Math.max((Math.max(p.value, 0) / max) * height, 1);
        const x = i * 44 + 8;
        const forecast = p.kind === "forecast";
        return (
          <g key={`${p.label}-${i}`}>
            <title>{p.title}</title>
            <rect
              x={x}
              y={height - h}
              width={28}
              height={h}
              rx={3}
              fill={forecast ? "none" : "var(--accent)"}
              stroke="var(--accent)"
              strokeDasharray={forecast ? "4 3" : undefined}
            />
            <text x={x + 14} y={height + 14} textAnchor="middle" fontSize="10" fill="var(--text-2)">
              {p.label}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

export interface RankRow {
  label: string;
  value: number;
  display: string;
}

/** A ranking as horizontal bars, with an optional "All others" line. */
export function RankBars({ rows, ariaLabel, other }: { rows: RankRow[]; ariaLabel: string; other?: string | null }) {
  const max = Math.max(...rows.map((r) => r.value), 1);
  return (
    <div className="bars" role="list" aria-label={ariaLabel}>
      {rows.map((row) => (
        <div className="bar-row" role="listitem" key={row.label}>
          <span className="bar-label" title={row.label}>
            {row.label}
          </span>
          <span className="bar-track" aria-hidden="true">
            <span className="bar" style={{ display: "block", width: `${(Math.max(row.value, 0) / max) * 100}%` }} />
          </span>
          <span className="bar-value">{row.display}</span>
        </div>
      ))}
      {other !== null && other !== undefined && (
        <div className="bar-row" role="listitem">
          <span className="bar-label">All others</span>
          <span />
          <span className="bar-value">{other}</span>
        </div>
      )}
    </div>
  );
}

// --- Forms and reports ---------------------------------------------------------

/** A labelled form control. The label is text; `children` is the control. */
export function Field({ id, label, children }: { id?: string; label: string; children: ReactNode }) {
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {children}
    </div>
  );
}

/** The row of buttons under a form. */
export function FormActions({ children }: { children: ReactNode }) {
  return <div className="row">{children}</div>;
}

/** One titled block of a report. */
export function ReportSection({ heading, children }: { heading: string; children: ReactNode }) {
  return (
    <section className="report-section">
      <h2>{heading}</h2>
      {children}
    </section>
  );
}

/** A short status or empty-state line. */
export function Notice({ tone, children }: { tone?: "error" | "success"; children: ReactNode }) {
  return (
    <p className={`notice${tone ? ` ${tone}` : ""}`} role={tone === "error" ? "alert" : undefined}>
      {children}
    </p>
  );
}
