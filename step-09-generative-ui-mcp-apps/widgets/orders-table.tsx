// OrdersTable: shown with list_orders results. It renders the page of orders
// the model asked for, and a "Show more" button that fetches the next page by
// calling list_orders again from inside the widget (through the host), with
// the same filters and the nextCursor from the last page.
import { useEffect, useState } from "react";
import { callTool, mount, pkr, Shell, useToolResult } from "./shared";

/** list_orders' structuredContent (its outputSchema in src/server.ts). */
interface OrdersPage {
  orders: Array<{ order_id: string; order_date: string; customer: string; city: string; lines: number; units: number; total: string }>;
  nextCursor: string | null;
  matching: { orders: number; revenue: string };
}

/** The filters the model used, so "Show more" asks for the same orders. */
const FILTERS = ["from", "to", "customer", "product", "limit"] as const;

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
            <div className="table-wrap">
              <table>
                <caption className="sr-only">Orders, newest first</caption>
                <thead>
                  <tr>
                    <th scope="col">Order</th>
                    <th scope="col">Date</th>
                    <th scope="col">Customer</th>
                    <th scope="col">City</th>
                    <th scope="col" className="num">Lines</th>
                    <th scope="col" className="num">Units</th>
                    <th scope="col" className="num">Total</th>
                  </tr>
                </thead>
                <tbody>
                  {orders.map((o) => (
                    // Names are rendered as text by React, never as HTML.
                    <tr key={o.order_id}>
                      <td>{o.order_id}</td>
                      <td>{o.order_date}</td>
                      <td>{o.customer}</td>
                      <td>{o.city}</td>
                      <td className="num">{o.lines}</td>
                      <td className="num">{o.units}</td>
                      <td className="num">{pkr(o.total)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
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
