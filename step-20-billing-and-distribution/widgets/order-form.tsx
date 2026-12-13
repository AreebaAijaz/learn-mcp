// OrderForm: shown with open_order_form results. The person picks a customer,
// a date and products from the company's own lists, sees an estimated total,
// and presses "Create order". That button calls create_order FROM THE WIDGET:
//
//   widget --app.callServerTool--> host --tools/call + user's token--> server
//
// The server treats it like any call the model makes: it verifies the token,
// re-reads the membership, takes the company from the token, and looks every
// name up in that company only. The widget sends names, never IDs or a company.
import type { App } from "@modelcontextprotocol/ext-apps/react";
import { createContext, useContext, useEffect, useState, type FormEvent } from "react";
import { Field, FormActions, pkr } from "./lib";
import { callTool, mount, Shell, useToolResult } from "./shared";

/** open_order_form's structuredContent (its outputSchema in src/server.ts). */
interface Choices {
  customers: Array<{ name: string; email: string; city: string }>;
  products: Array<{ name: string; category: string; list_price: string }>;
  truncated: boolean;
  prefill: { customer: string | null; items: Array<{ product: string; quantity: number }> };
}

/** create_order's structuredContent. */
interface CreatedOrder {
  order_id: string;
  order_date: string;
  customer: string;
  city: string;
  lines: Array<{ product: string; quantity: number; unit_price: string; line_total: string }>;
  total: string;
}

interface Line {
  /** A stable key for React while lines are added and removed. */
  key: number;
  product: string;
  quantity: number;
}

const todayUtc = () => new Date().toISOString().slice(0, 10);
let nextKey = 1;
const newLine = (product = "", quantity = 1): Line => ({ key: nextKey++, product, quantity });

/** The customer the model named, matched by email or name (any case), or "". */
function matchCustomer(choices: Choices, wanted: string | null): string {
  if (!wanted) return "";
  const w = wanted.toLowerCase();
  return choices.customers.find((c) => c.email === w || c.name.toLowerCase() === w)?.email ?? "";
}

function Form({ choices }: { choices: Choices }) {
  const { app } = useToolResultApp();
  const [customer, setCustomer] = useState(() => matchCustomer(choices, choices.prefill.customer));
  const [date, setDate] = useState(todayUtc);
  const [lines, setLines] = useState<Line[]>(() => {
    // Keep only prefilled products that exist; the rest the person picks.
    const known = new Map(choices.products.map((p) => [p.name.toLowerCase(), p.name]));
    const prefilled = choices.prefill.items.flatMap((i) => {
      const name = known.get(i.product.toLowerCase());
      return name ? [newLine(name, i.quantity)] : [];
    });
    return prefilled.length > 0 ? prefilled : [newLine()];
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedOrder | null>(null);

  const price = new Map(choices.products.map((p) => [p.name, Number(p.list_price)]));
  const estimate = lines.reduce((sum, l) => sum + (price.get(l.product) ?? 0) * l.quantity, 0);
  const picked = lines.filter((l) => l.product);
  const duplicate = new Set(picked.map((l) => l.product)).size !== picked.length;
  const valid =
    customer !== "" && date !== "" && date <= todayUtc() && picked.length > 0 && picked.length === lines.length && !duplicate &&
    lines.every((l) => Number.isInteger(l.quantity) && l.quantity >= 1 && l.quantity <= 10_000);

  const update = (key: number, patch: Partial<Line>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!app || !valid || saving) return;
    setSaving(true); // also stops a double click from making two orders
    setError(null);
    try {
      const { data } = await callTool<CreatedOrder>(app, "create_order", {
        customer, // the email: exactly one customer
        order_date: date,
        items: lines.map((l) => ({ product: l.product, quantity: l.quantity })),
      });
      setCreated(data);
      // Tell the model what happened, quietly (no chat message), so a
      // follow-up like "email them the total" knows which order it was.
      // Not every host supports this, so a failure here is ignored.
      app
        .updateModelContext({
          content: [{ type: "text", text: `The user created order ${data.order_id} for ${data.customer} in the order form, total PKR ${data.total}. It is already saved: do not create it again.` }],
        })
        .catch(() => {});
    } catch (err) {
      // create_order's own message: what was wrong and that nothing was saved.
      setError(err instanceof Error ? err.message : "The order could not be created. Nothing was saved.");
    } finally {
      setSaving(false);
    }
  }

  if (created) {
    return (
      <div role="status">
        <p className="success">
          Created order <strong>{created.order_id}</strong> for {created.customer} ({created.city}) on {created.order_date}.
        </p>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">Product</th>
                <th scope="col" className="num">Qty</th>
                <th scope="col" className="num">Unit price</th>
                <th scope="col" className="num">Line total</th>
              </tr>
            </thead>
            <tbody>
              {created.lines.map((l) => (
                <tr key={l.product}>
                  <td>{l.product}</td>
                  <td className="num">{l.quantity}</td>
                  <td className="num">{pkr(l.unit_price)}</td>
                  <td className="num">{pkr(l.line_total)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p>
          Total: <strong>{pkr(created.total)}</strong>
        </p>
        <button
          type="button"
          onClick={() => {
            setCreated(null);
            setLines([newLine()]);
          }}
        >
          Enter another order
        </button>
      </div>
    );
  }

  return (
    <form onSubmit={submit} noValidate>
      <Field id="customer" label="Customer">
      <select id="customer" value={customer} onChange={(e) => setCustomer(e.target.value)} required style={{ width: "100%" }}>
        <option value="">Choose a customer…</option>
        {choices.customers.map((c) => (
          // Option text is rendered as text, never as HTML.
          <option key={c.email} value={c.email}>
            {c.name} · {c.city}
          </option>
        ))}
      </select>
      </Field>

      <Field id="date" label="Order date">
        <input id="date" type="date" value={date} max={todayUtc()} min="2000-01-01" onChange={(e) => setDate(e.target.value)} required />
      </Field>

      <label>Products</label>
      {lines.map((l, i) => (
        <div className="line" key={l.key}>
          <select aria-label={`Product, line ${i + 1}`} value={l.product} onChange={(e) => update(l.key, { product: e.target.value })}>
            <option value="">Choose a product…</option>
            {choices.products.map((p) => (
              <option key={p.name} value={p.name}>
                {p.name} · {pkr(p.list_price)}
              </option>
            ))}
          </select>
          <input
            aria-label={`Quantity, line ${i + 1}`}
            type="number"
            min={1}
            max={10000}
            step={1}
            value={l.quantity}
            onChange={(e) => update(l.key, { quantity: Number(e.target.value) })}
          />
          <button type="button" aria-label={`Remove line ${i + 1}`} disabled={lines.length === 1} onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}>
            ✕
          </button>
        </div>
      ))}
      <div className="row" style={{ marginTop: 4 }}>
        <button type="button" disabled={lines.length >= 50} onClick={() => setLines((ls) => [...ls, newLine()])}>
          Add a product
        </button>
      </div>
      {duplicate && <p className="notice error">Each product can be on one line only. Put the total quantity on one line.</p>}

      <p>
        Estimated total: <strong>{pkr(estimate)}</strong>
        <span className="sub"> (at today&apos;s list prices; the saved order uses the price at the moment it is created)</span>
      </p>
      {choices.truncated && <p className="sub">Only the first customers and products are listed. Ask in the chat for one that isn&apos;t here.</p>}
      {error && (
        <p className="notice error" role="alert">
          {error}
        </p>
      )}
      <FormActions>
        <button type="submit" className="primary" disabled={!valid || saving || !app}>
          {saving ? "Creating…" : "Create order"}
        </button>
      </FormActions>
    </form>
  );
}

// The connected App, shared with <Form> without prop drilling through Shell.
const AppContext = createContext<App | null>(null);
const useToolResultApp = () => ({ app: useContext(AppContext) });

function OrderForm() {
  const { app, result, connectError } = useToolResult<Choices>("OrderForm");
  // A new open_order_form result (new prefills) remounts the form from scratch.
  const [version, setVersion] = useState(0);
  useEffect(() => {
    if (result.state === "ok") setVersion((v) => v + 1);
  }, [result]);
  return (
    <AppContext.Provider value={app}>
      <Shell title="New order" result={result} connectError={connectError}>
        {(choices) =>
          choices.customers.length === 0 || choices.products.length === 0 ? (
            <p className="notice">This company has no customers or products yet, so no order can be entered.</p>
          ) : (
            <Form key={version} choices={choices} />
          )
        }
      </Shell>
    </AppContext.Provider>
  );
}

mount(<OrderForm />);
