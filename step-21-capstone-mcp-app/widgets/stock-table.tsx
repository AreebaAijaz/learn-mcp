// Stock table (step 21): shown with get_stock_levels. Products with stock on
// hand, reorder level and status, lowest cover first. Built from the widget
// library; every value is rendered as text.
import { DataTable, Notice, pkr, type Column } from "./lib";
import { mount, Shell, useToolResult } from "./shared";

type Row = {
  sku: string;
  name: string;
  supplier: string;
  on_hand: number;
  reorder_level: number;
  status: string;
  stock_value: string;
};

/** get_stock_levels' structuredContent (StockOutput in src/server.ts). */
interface Stock {
  rows: Row[];
  counts: { shown: number; low: number; out: number };
  low_only: boolean;
}

const STATUS: Record<string, string> = { ok: "In stock", low: "Low", out: "Out of stock" };

const columns: Column<Row>[] = [
  { key: "sku", label: "SKU" },
  { key: "name", label: "Product" },
  { key: "supplier", label: "Supplier" },
  { key: "on_hand", label: "On hand", numeric: true },
  { key: "reorder_level", label: "Reorder at", numeric: true },
  { key: "status", label: "Status", format: (v) => STATUS[String(v)] ?? String(v) },
  { key: "stock_value", label: "Value", numeric: true, format: (v) => pkr(v) },
];

function StockTable() {
  const { result, connectError } = useToolResult<Stock>("StockTable");
  return (
    <Shell title="Stock levels" result={result} connectError={connectError}>
      {(s) =>
        s.rows.length === 0 ? (
          <Notice>{s.low_only ? "Nothing is at or below its reorder level." : "No products match."}</Notice>
        ) : (
          <>
            <p className="sub">
              {s.counts.shown} products{s.low_only ? " needing a reorder" : ""} · {s.counts.low} low · {s.counts.out} out of stock
            </p>
            <DataTable caption="Stock levels" columns={columns} rows={s.rows.map(({ sku, name, supplier, on_hand, reorder_level, status, stock_value }) => ({ sku, name, supplier, on_hand, reorder_level, status, stock_value }))} rowKey={(r) => r.sku} />
          </>
        )
      }
    </Shell>
  );
}

mount(<StockTable />);
