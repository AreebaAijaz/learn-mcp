// Reorder form (step 21): shown with open_reorder_form. Low-stock products
// grouped by supplier, with a quantity the user can change, and one "Create
// draft order" button per supplier, which calls create_purchase_order through
// the host with the user's own token. The widget never names a company: the
// server takes it from the token. Values are rendered as text.
import { useState } from "react";
import { Field, FormActions, Notice, pkr } from "./lib";
import { callTool, mount, Shell, useToolResult } from "./shared";

interface Line {
  sku: string;
  name: string;
  unit: string;
  on_hand: number;
  reorder_level: number;
  suggested_qty: number;
  unit_cost: string;
}
interface Supplier {
  supplier_id: number;
  supplier: string;
  lead_time_days: number;
  lines: Line[];
}
interface Form {
  suppliers: Supplier[];
}

function SupplierOrder({ s, create }: { s: Supplier; create: (lines: Array<{ sku: string; quantity: number }>, notes: string) => Promise<string> }) {
  const [qty, setQty] = useState<Record<string, number>>(Object.fromEntries(s.lines.map((l) => [l.sku, l.suggested_qty])));
  const [notes, setNotes] = useState("");
  const [state, setState] = useState<{ busy: boolean; done?: string; error?: string }>({ busy: false });
  const lines = s.lines.map((l) => ({ sku: l.sku, quantity: Math.trunc(qty[l.sku] ?? 0) })).filter((l) => l.quantity > 0);
  const total = s.lines.reduce((sum, l) => sum + Math.max(0, Math.trunc(qty[l.sku] ?? 0)) * Number(l.unit_cost), 0);

  async function submit() {
    setState({ busy: true });
    try {
      setState({ busy: false, done: await create(lines, notes) });
    } catch (err) {
      setState({ busy: false, error: err instanceof Error ? err.message : "The order could not be created." });
    }
  }

  return (
    <section className="supplier-block">
      <h2 style={{ fontSize: 13, margin: "0 0 6px" }}>
        {s.supplier} <span className="sub">· lead time {s.lead_time_days} days</span>
      </h2>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th scope="col">Product</th>
              <th scope="col" className="num">On hand</th>
              <th scope="col" className="num">Reorder at</th>
              <th scope="col" className="num">Order qty</th>
            </tr>
          </thead>
          <tbody>
            {s.lines.map((l) => (
              <tr key={l.sku}>
                <td>
                  {l.name} <span className="sub">({l.sku})</span>
                </td>
                <td className="num">{l.on_hand}</td>
                <td className="num">{l.reorder_level}</td>
                <td className="num">
                  <input
                    className="qty"
                    type="number"
                    min={0}
                    max={100000}
                    aria-label={`Quantity of ${l.name}`}
                    value={qty[l.sku] ?? 0}
                    disabled={state.busy || !!state.done}
                    onChange={(e) => setQty({ ...qty, [l.sku]: Number(e.target.value) })}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Field id={`notes-${s.supplier_id}`} label="Notes (optional)">
        <input id={`notes-${s.supplier_id}`} maxLength={500} value={notes} disabled={state.busy || !!state.done} onChange={(e) => setNotes(e.target.value.replace(/[\x00-\x1F\x7F]/g, " "))} />
      </Field>
      <FormActions>
        <button className="primary" disabled={state.busy || !!state.done || lines.length === 0} onClick={submit}>
          {state.busy ? "Creating…" : "Create draft order"}
        </button>
        <span className="sub">Estimated total {pkr(total.toFixed(2))}</span>
      </FormActions>
      {state.done && <Notice tone="success">{state.done}</Notice>}
      {state.error && <Notice tone="error">{state.error}</Notice>}
    </section>
  );
}

function ReorderForm() {
  const { app, result, connectError } = useToolResult<Form>("ReorderForm");
  return (
    <Shell title="Reorder" result={result} connectError={connectError}>
      {(f) =>
        f.suppliers.length === 0 ? (
          <Notice>Nothing needs reordering: every product is above its reorder level.</Notice>
        ) : (
          <>
            <p className="sub">Suggested quantities are each product's reorder quantity. Drafts wait for a manager's approval.</p>
            {f.suppliers.map((s) => (
              <SupplierOrder
                key={s.supplier_id}
                s={s}
                create={async (lines, notes) => {
                  if (!app) throw new Error("Not connected to the chat app.");
                  const { data } = await callTool<{ order?: { po_id: number; total: string } }>(app, "create_purchase_order", { supplier_id: s.supplier_id, lines, notes });
                  return data.order ? `Draft purchase order ${data.order.po_id} created (${pkr(data.order.total)}). A manager must approve it.` : "Draft created.";
                }}
              />
            ))}
          </>
        )
      }
    </Shell>
  );
}

mount(<ReorderForm />);
