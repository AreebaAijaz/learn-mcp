// TaskStatus (step 14): shown with generate_sales_report and
// view_report_progress results. While the report runs, it shows a progress
// bar from the Workflow's REAL stages (pages read of pages total) and checks
// again every few seconds by calling view_report_progress through the host;
// once the report is saved it shows the summary and the full tables.
//
// Graceful degradation:
//   - a host without widgets shows the tool's text, which says the same things;
//   - a host with MCP Tasks follows the task itself (tasks/get), and this
//     widget, if shown, still works from the run code in the result;
//   - if a check fails (offline, signed out), polling stops and says so,
//     leaving the last known state on screen.
import { useEffect, useState } from "react";
import { pkr } from "./lib";
import { callTool, mount, Shell, useToolResult } from "./shared";

/** The TaskView (src/report-tasks.ts). */
interface TaskView {
  run_id: string;
  year: number;
  months: number;
  from: string;
  state: "working" | "input_required" | "completed" | "failed" | "cancelled";
  report_status: string;
  finished: boolean;
  progress: { percent: number; step: string; pages_done: number; pages_total: number | null; orders: number | null };
  message: string;
  confirmation: { key: string; question: string } | null;
  report: {
    summary: { orders: number; revenue: string; best_month: { month: string; revenue: string } | null; top_product: { name: string; revenue: string } | null; top_customer: { name: string; revenue: string } | null };
    totals_by_month: Array<{ month: string; orders: number; revenue: string }>;
    totals_by_product: Array<{ product: string; orders: number; revenue: string }>;
    totals_by_customer: Array<{ customer: string; orders: number; revenue: string }>;
    more_products: number;
    more_customers: number;
  } | null;
  reason: string | null;
  next_step: string;
}

/** The fallback's "please confirm" answer (a client without Tasks or forms). */
interface NeedsConfirmation {
  needs_confirmation: true;
}

const POLL_MS = 3000;

function Table<R extends { orders: number; revenue: string }>({ rows, label, name, more }: { rows: R[]; label: string; name: (r: R) => string; more?: number }) {
  return (
    <details>
      <summary>
        {label} ({rows.length + (more ?? 0)})
      </summary>
      <table>
        <thead>
          <tr>
            <th>{label.replace(/^By /, "")}</th>
            <th>Orders</th>
            <th>Revenue</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            // Names are rendered as text, never as HTML.
            <tr key={name(r)}>
              <td>{name(r)}</td>
              <td>{r.orders}</td>
              <td>{pkr(r.revenue)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {more ? <p className="notice">…and {more} more.</p> : null}
    </details>
  );
}

function Report({ view }: { view: TaskView }) {
  const r = view.report!;
  const s = r.summary;
  return (
    <>
      <p>
        <strong>{s.orders}</strong> orders worth <strong>{pkr(s.revenue)}</strong>
      </p>
      <ul>
        {s.best_month && <li>Best month: {s.best_month.month} ({pkr(s.best_month.revenue)})</li>}
        {s.top_product && <li>Top product: {s.top_product.name} ({pkr(s.top_product.revenue)})</li>}
        {s.top_customer && <li>Top customer: {s.top_customer.name} ({pkr(s.top_customer.revenue)})</li>}
      </ul>
      <Table label="By month" rows={r.totals_by_month} name={(x) => x.month} />
      <Table label="By product" rows={r.totals_by_product} name={(x) => x.product} more={r.more_products} />
      <Table label="By customer" rows={r.totals_by_customer} name={(x) => x.customer} more={r.more_customers} />
    </>
  );
}

function TaskStatus() {
  const { app, result, connectError } = useToolResult<TaskView | NeedsConfirmation>("TaskStatus");
  const [latest, setLatest] = useState<TaskView | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);

  // Each new tool result replaces what we polled before.
  useEffect(() => {
    setLatest(result.state === "ok" && "run_id" in result.data ? result.data : null);
    setPollError(null);
  }, [result]);

  // Check again while the report hasn't finished. One timer at a time.
  useEffect(() => {
    if (!app || !latest || latest.finished || pollError) return;
    const timer = setTimeout(async () => {
      try {
        const { data } = await callTool<TaskView>(app, "view_report_progress", { run_id: latest.run_id });
        setLatest(data);
      } catch (err) {
        setPollError(err instanceof Error ? err.message : String(err));
      }
    }, POLL_MS);
    return () => clearTimeout(timer);
  }, [app, latest, pollError]);

  return (
    <Shell title="Sales report" result={result} connectError={connectError}>
      {(data) => {
        if (!("run_id" in data)) return <p className="notice">This report needs your confirmation first. Answer in the chat.</p>;
        const v = latest ?? data;
        return (
          <>
            <p className="notice">
              Run {v.run_id}: {v.months} months from {v.from} to December {v.year}
            </p>
            {!v.finished && (
              <div className="bar-row" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={v.progress.percent}>
                <span className="bar-label">{v.progress.percent}%</span>
                <span className="bar-track" aria-hidden="true">
                  <span className="bar" style={{ display: "block", width: `${v.progress.percent}%` }} />
                </span>
                <span className="bar-value">{v.progress.pages_total ? `${v.progress.pages_done}/${v.progress.pages_total} pages` : ""}</span>
              </div>
            )}
            <p aria-live="polite" className={v.state === "failed" || v.state === "cancelled" ? "notice error" : undefined}>
              {v.message}
            </p>
            {v.state === "completed" && v.report && <Report view={v} />}
            <p className="notice">{v.next_step}</p>
            {pollError && (
              <p className="notice error" role="alert">
                Stopped checking: {pollError}
              </p>
            )}
          </>
        );
      }}
    </Shell>
  );
}

mount(<TaskStatus />);
