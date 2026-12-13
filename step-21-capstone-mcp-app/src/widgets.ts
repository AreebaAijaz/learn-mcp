import { registerAppResource, RESOURCE_MIME_TYPE, type McpUiAppResourceConfig } from "@modelcontextprotocol/ext-apps/server";
import type { CacheHint, McpServer } from "@modelcontextprotocol/server";
// Built by `npm run build:widgets` (scripts/build-widgets.ts): one
// self-contained HTML page per widget, bundled into the Worker as text.
import stockTableHtml from "../dist/widgets/stock-table.html";
import reorderFormHtml from "../dist/widgets/reorder-form.html";
import poCardHtml from "../dist/widgets/po-card.html";
import kpiDashboardHtml from "../dist/widgets/kpi-dashboard.html";

// MCP Apps (book lessons 20.3 and 20.6): each widget is a ui:// RESOURCE,
// registered here, and a TOOL that names it in _meta.ui.resourceUri
// (server.ts). The tool always returns its full text too, so a client that
// shows no widgets loses nothing (lesson 20.9). The descriptions say WHEN each
// screen fits, so the model can choose it from the user's intent (20.10).

export const WIDGET_RESOURCES = {
  stockTable: {
    uri: "ui://stockroom-inventory/stock-table.html",
    name: "stock_table_widget",
    title: "Stock table",
    description: "A table of products with stock on hand, reorder level and status (ok, low, out), lowest cover first, shown with get_stock_levels. Best for \"what's in stock?\" and \"what is running low?\".",
    html: stockTableHtml,
  },
  reorderForm: {
    uri: "ui://stockroom-inventory/reorder-form.html",
    name: "reorder_form_widget",
    title: "Reorder form",
    description: "A form listing low-stock products for one supplier with suggested quantities the user can change, shown with open_reorder_form; it calls create_purchase_order when submitted.",
    html: reorderFormHtml,
  },
  poCard: {
    uri: "ui://stockroom-inventory/po-card.html",
    name: "purchase_order_card_widget",
    title: "Purchase order card",
    description: "One purchase order: supplier, status, lines and total, with Approve and Cancel buttons for managers, shown with get_purchase_order, create_purchase_order, approve_purchase_order and cancel_purchase_order.",
    html: poCardHtml,
  },
  kpiDashboard: {
    uri: "ui://stockroom-inventory/kpi-dashboard.html",
    name: "inventory_kpi_dashboard_widget",
    title: "Inventory KPI dashboard",
    description: "Headline inventory numbers (stock value, low and out-of-stock products, open orders and their value, units sold and received in 30 days) and the products most in need of reordering, shown with get_inventory_kpis. Best for \"how is our stock?\".",
    html: kpiDashboardHtml,
  },
} as const;

export type WidgetName = keyof typeof WIDGET_RESOURCES;

/** The _meta that links a tool to its widget. */
export function widgetMeta(widget: WidgetName) {
  return { ui: { resourceUri: WIDGET_RESOURCES[widget].uri } };
}

/**
 * Registers every widget's ui:// resource. The pages hold no data: the data
 * reaches them only as the result of a tool call made for the signed-in
 * company. So the HTML is the same for every company and may be cached publicly.
 */
export function registerWidgets(server: McpServer): void {
  for (const widget of Object.values(WIDGET_RESOURCES)) {
    const config: McpUiAppResourceConfig & { cacheHint: CacheHint } = {
      title: widget.title,
      description: widget.description,
      mimeType: RESOURCE_MIME_TYPE,
      cacheHint: { ttlMs: 60_000, cacheScope: "public" },
      // No csp domains: the page loads nothing from outside and fetches nothing.
      _meta: { ui: { prefersBorder: true } },
    };
    registerAppResource(server, widget.name, widget.uri, config, async () => ({
      contents: [{ uri: widget.uri, mimeType: RESOURCE_MIME_TYPE, text: widget.html, _meta: { ui: { prefersBorder: true } } }],
    }));
  }
}
