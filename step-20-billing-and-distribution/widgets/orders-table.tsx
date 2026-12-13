// OrdersTable: shown with list_orders results. It renders the page of orders
// the model asked for, and a "Show more" button that fetches the next page by
// calling list_orders again from inside the widget (through the host), with
// the same filters and the nextCursor from the last page.
import { useEffect, useState } from "react";
import { DataTable, pkr, type Column } from "./lib";
import { callTool, mount, Shell, useToolResult } from "./shared";

/** list_orders' structuredContent (its outputSchema in src/server.ts). */
interface OrdersPage {
  orders: Array<{ order_id: string; order_date: string; customer: string; city: string; lines: number; units: number; total: string }>;
  nextCursor: string | null;
  matching: { orders: number; revenue: string };
}

/** The filters the model used, so "Show more" asks for the same orders. */
const FILTERS = ["from", "to", "customer", "product", "limit"] as const;

type Order = OrdersPage["orders"][number];
// Step 19: the library's DataTable. Names are rendered as text, never as HTML.
const COLUMNS: Column<Order>[] = [
  { key: "order_id", label: "Order" },
  { key: "order_date", label: "Date" },
  { key: "customer", label: "Customer" },
  { key: "city", label: "City" },
  { key: "lines", label: "Lines", numeric: true },
  { key: "units", label: "Units", numeric: true },
  { key: "total", label: "Total", numeric: true, format: (v) => pkr(v) },
];

function OrdersTable() {
  const { app, result, input, connectError } = useToolResult<OrdersPage>("OrdersTable");
  // Every page loaded so far: the model's first page, then any the user added.
  const [pages, setPages] = useState<OrdersPage[]>([]);
  const [loading, setLoading] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);

  // A new result from the model (a new question) starts the table again.
  useEffect(() => {
    if (result.state === "ok") {
      setPages([result.data]);
      setMoreError(null);
    }
  }, [result]);

  const last = pages.at(-1);
  const orders = pages.flatMap((p) => p.orders);

  async function showMore() {
    if (!app || !last?.nextCursor) return;
    setLoading(true);
    setMoreError(null);
    try {
      const args: Record<string, unknown> = { cursor: last.nextCursor };
      for (const key of FILTERS) if (input[key] !== undefined) args[key] = input[key];
      const { data } = await callTool<OrdersPage>(app, "list_orders", args);
      setPages((prev) => [...prev, data]);
    } catch (err) {
      setMoreError(err instanceof Error ? err.message : "Could not load more orders.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <Shell title="Orders" result={result} connectError={connectError}>
      {(first) =>
        first.matching.orders === 0 ? (
          <p className="notice">No orders match. Try a wider date range or a shorter name.</p>
        ) : (
          <>
            <p className="sub">
              Showing {orders.length} of {first.matching.orders} matching orders, worth {pkr(first.matching.revenue)} in all. Newest first.
            </p>
            <DataTable caption="Orders, newest first" columns={COLUMNS} rows={orders} rowKey={(o) => o.order_id} />
            <div className="row">
              {last?.nextCursor ? (
                <button type="button" onClick={showMore} disabled={loading || !app}>
                  {loading ? "Loading…" : "Show more"}
                </button>
              ) : (
                <span className="sub">That is every matching order.</span>
              )}
              {moreError && (
                <span className="error" role="alert">
                  {moreError}
                </span>
              )}
            </div>
          </>
        )
      }
    </Shell>
  );
}

mount(<OrdersTable />);
