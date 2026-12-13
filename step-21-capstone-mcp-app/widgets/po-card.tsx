// Purchase-order card (step 21): shown with get_purchase_order,
// create_purchase_order, approve_purchase_order and cancel_purchase_order.
// Managers see Approve and Cancel buttons; the SERVER still checks the role on
// every call, so hiding a button is only convenience, never the control.
// Cancelling asks the user to confirm: if the host can't show the server's
// form, the server answers confirmation_needed and this card asks instead,
// then sends the code back only when the user clicks "Yes, cancel".
import { useEffect, useState } from "react";
import { DataTable, FormActions, Notice, pkr, type Column } from "./lib";
import { callTool, mount, Shell, useToolResult } from "./shared";

type Line = {
  line_no: number;
  sku: string;
  name: string;
  quantity: number;
  unit_cost: string;
  line_total: string;
};
interface Order {
  po_id: number;
  supplier: string;
  status: "draft" | "approved" | "received" | "cancelled";
  notes: string;
  created_at: string;
  total: string;
  lines: Line[];
}
interface CardResult {
  status: "ok" | "confirmation_needed" | "cancelled";
  message: string;
  confirmation_code?: string;
  viewer_role?: "staff" | "manager";
  order?: Order;
}

const columns: Column<Line>[] = [
  { key: "sku", label: "SKU" },
  { key: "name", label: "Product" },
  { key: "quantity", label: "Qty", numeric: true },
  { key: "unit_cost", label: "Unit cost", numeric: true, format: (v) => pkr(v) },
  { key: "line_total", label: "Line total", numeric: true, format: (v) => pkr(v) },
];

function PoCard() {
  const { app, result, connectError } = useToolResult<CardResult>("PurchaseOrderCard");
  const [card, setCard] = useState<CardResult | null>(null);
  const [pending, setPending] = useState<{ message: string; code: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // A new tool result replaces whatever the card showed.
  useEffect(() => {
    if (result.state === "ok") {
      setCard(result.data);
      setPending(null);
      setError(null);
    }
  }, [result]);

  async function act(tool: "approve_purchase_order" | "cancel_purchase_order", extra: Record<string, unknown> = {}) {
    if (!app || !card?.order) return;
    setBusy(true);
    setError(null);
    try {
      const { data } = await callTool<CardResult>(app, tool, { po_id: card.order.po_id, ...extra });
      if (data.status === "confirmation_needed" && data.confirmation_code) {
        setPending({ message: data.message.split(" Only if")[0] ?? data.message, code: data.confirmation_code });
      } else {
        setPending(null);
        setCard(data.order ? data : { ...card, message: data.message });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "The request failed.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Shell title="Purchase order" result={result} connectError={connectError}>
      {() => {
        const c = card;
        if (!c?.order) return <Notice>{c?.message ?? ""}</Notice>;
        const o = c.order;
        const manager = c.viewer_role === "manager";
        return (
          <>
            <p className="sub">
              PO {o.po_id} · {o.supplier} · <span className={`badge ${o.status}`}>{o.status}</span> · created {o.created_at.slice(0, 10)}
            </p>
            {o.notes && <p className="sub">Notes: {o.notes}</p>}
            <DataTable caption={`Lines of purchase order ${o.po_id}`} columns={columns} rows={o.lines} rowKey={(l) => String(l.line_no)} />
            <p>
              <strong>Total {pkr(o.total)}</strong>
            </p>
            <Notice>{c.message}</Notice>
            {pending ? (
              <>
                <Notice tone="error">{pending.message}</Notice>
                <FormActions>
                  <button className="primary" disabled={busy} onClick={() => act("cancel_purchase_order", { confirmation_code: pending.code })}>
                    Yes, cancel
                  </button>
                  <button disabled={busy} onClick={() => setPending(null)}>
                    Keep the order
                  </button>
                </FormActions>
              </>
            ) : manager && (o.status === "draft" || o.status === "approved") ? (
              <FormActions>
                {o.status === "draft" && (
                  <button className="primary" disabled={busy} onClick={() => act("approve_purchase_order")}>
                    Approve
                  </button>
                )}
                <button disabled={busy} onClick={() => act("cancel_purchase_order")}>
                  Cancel order
                </button>
              </FormActions>
            ) : o.status === "draft" ? (
              <Notice>Waiting for a manager's approval.</Notice>
            ) : null}
            {error && <Notice tone="error">{error}</Notice>}
          </>
        );
      }}
    </Shell>
  );
}

mount(<PoCard />);
