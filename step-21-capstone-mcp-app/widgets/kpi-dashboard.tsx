// Inventory KPI dashboard (step 21): shown with get_inventory_kpis. KPI cards
// and the products most in need of reordering. Every number arrives computed
// by the server; the widget does no business arithmetic.
import { DataTable, KpiGrid, Notice, pkr, ReportSection, type Column } from "./lib";
import { mount, Shell, useToolResult } from "./shared";

interface Kpis {
  kpis: {
    stock_value: string;
    products: number;
    low_stock: number;
    out_of_stock: number;
    open_orders: number;
    open_order_value: string;
    awaiting_approval: number;
    units_sold_30d: number;
    units_received_30d: number;
  };
  reorder_now: Array<{ sku: string; name: string; on_hand: number; reorder_level: number; supplier: string }>;
}

type Row = Kpis["reorder_now"][number];
const columns: Column<Row>[] = [
  { key: "sku", label: "SKU" },
  { key: "name", label: "Product" },
  { key: "on_hand", label: "On hand", numeric: true },
  { key: "reorder_level", label: "Reorder at", numeric: true },
  { key: "supplier", label: "Supplier" },
];

function KpiDashboard() {
  const { result, connectError } = useToolResult<Kpis>("InventoryKpis");
  return (
    <Shell title="Inventory dashboard" result={result} connectError={connectError}>
      {({ kpis: k, reorder_now }) => (
        <>
          <KpiGrid
            items={[
              { label: "Stock value", value: pkr(k.stock_value), hint: `${k.products} products` },
              { label: "Low stock", value: String(k.low_stock) },
              { label: "Out of stock", value: String(k.out_of_stock) },
              { label: "Open orders", value: String(k.open_orders), hint: pkr(k.open_order_value) },
              { label: "Awaiting approval", value: String(k.awaiting_approval) },
              { label: "Sold (30 days)", value: `${k.units_sold_30d} units`, hint: `${k.units_received_30d} received` },
            ]}
          />
          <ReportSection heading="Reorder now">
            {reorder_now.length ? (
              <DataTable caption="Products most in need of reordering" columns={columns} rows={reorder_now.map(({ sku, name, on_hand, reorder_level, supplier }) => ({ sku, name, on_hand, reorder_level, supplier }))} rowKey={(r) => r.sku} />
            ) : (
              <Notice>Nothing needs reordering.</Notice>
            )}
          </ReportSection>
        </>
      )}
    </Shell>
  );
}

mount(<KpiDashboard />);
