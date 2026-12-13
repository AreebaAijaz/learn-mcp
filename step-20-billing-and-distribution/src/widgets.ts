import { registerAppResource, RESOURCE_MIME_TYPE, type McpUiAppResourceConfig } from "@modelcontextprotocol/ext-apps/server";
import type { CacheHint, McpServer } from "@modelcontextprotocol/server";
// Built by `npm run build:widgets` (scripts/build-widgets.ts): one
// self-contained HTML page per widget, bundled into the Worker as text.
import ordersTableHtml from "../dist/widgets/orders-table.html";
import salesChartHtml from "../dist/widgets/sales-chart.html";
import orderFormHtml from "../dist/widgets/order-form.html";
import taskStatusHtml from "../dist/widgets/task-status.html";
import kpiCardHtml from "../dist/widgets/kpi-card.html";
import salesForecastHtml from "../dist/widgets/sales-forecast.html";
import cityPerformanceHtml from "../dist/widgets/city-performance.html";
import planUsageHtml from "../dist/widgets/plan-usage.html";

// MCP Apps (book lessons 20.3 and 20.6). A widget has two halves:
//   1. a ui:// RESOURCE, registered here, that serves the widget's HTML with
//      the MCP App MIME type, so the host renders it in a sandboxed iframe;
//   2. a TOOL that names that resource in _meta.ui.resourceUri (server.ts).
// When the model calls the tool, the host reads the resource, renders it, and
// hands the tool's result to the page. The tool still returns its full text
// summary, so a client that shows no widgets loses nothing (lesson 20.9).

/** One entry per widget: its ui:// address, its name and what it shows. */
export const WIDGET_RESOURCES = {
  ordersTable: {
    uri: "ui://stockroom/orders-table.html",
    name: "orders_table_widget",
    title: "Orders table",
    description: "An interactive table of the company's orders, shown with list_orders results.",
    html: ordersTableHtml,
  },
  salesChart: {
    uri: "ui://stockroom/sales-chart.html",
    name: "sales_chart_widget",
    title: "Sales chart",
    description: "A chart of the company's sales by month, product or customer, shown with get_sales_summary results.",
    html: salesChartHtml,
  },
  orderForm: {
    uri: "ui://stockroom/order-form.html",
    name: "order_form_widget",
    title: "Order entry form",
    description: "A form for entering a new order from the company's customers and products, shown with open_order_form; it calls create_order when submitted.",
    html: orderFormHtml,
  },
  // Step 14: generate_sales_report and view_report_progress.
  taskStatus: {
    uri: "ui://stockroom/task-status.html",
    name: "task_status_widget",
    title: "Sales report progress",
    description: "A sales report's progress from its Workflow's real stages, then the finished report, shown with generate_sales_report and view_report_progress.",
    html: taskStatusHtml,
  },
  // Step 19: the dashboard widgets, each built from the widget library
  // (widgets/lib.tsx). The descriptions say WHEN each one fits, so the model
  // can pick between them (lesson 20.10, approved parts).
  kpiCard: {
    uri: "ui://stockroom/kpi-card.html",
    name: "kpi_card_widget",
    title: "KPI cards",
    description: "Headline numbers for one period (revenue, orders, average order, customers, units), each with its change against an earlier period, shown with get_kpi_summary results. Best for \"how did we do?\" and month-vs-month questions.",
    html: kpiCardHtml,
  },
  salesForecast: {
    uri: "ui://stockroom/sales-forecast.html",
    name: "sales_forecast_widget",
    title: "Sales forecast chart",
    description: "Past monthly revenue as solid columns and the forecast months as dashed columns, with the next month's estimate, shown with get_sales_forecast results.",
    html: salesForecastHtml,
  },
  cityPerformance: {
    uri: "ui://stockroom/city-performance.html",
    name: "city_performance_widget",
    title: "Sales by city table",
    description: "A table of the cities the company's customers are in, with revenue, orders, customers and share, weakest or strongest first, shown with get_city_performance results.",
    html: cityPerformanceHtml,
  },
  // Step 20: get_my_plan. Plan and usage only: no checkout, card form or payment link.
  planUsage: {
    uri: "ui://stockroom/plan-usage.html",
    name: "plan_usage_widget",
    title: "Plan and usage",
    description: "The company's plan, its monthly usage units used and left, and when the count resets, shown with get_my_plan results. It holds no checkout: upgrades open Stripe outside the chat.",
    html: planUsageHtml,
  },
} as const;

export type WidgetName = keyof typeof WIDGET_RESOURCES;

/** The _meta that links a tool to its widget. */
export function widgetMeta(widget: WidgetName) {
  return { ui: { resourceUri: WIDGET_RESOURCES[widget].uri } };
}

/**
 * Registers every widget's ui:// resource. The pages hold no data at all: the
 * data reaches them only as the result of a tool call made for the signed-in
 * company. So the HTML is the same for every company and a shared cache may
 * keep it.
 */
export function registerWidgets(server: McpServer): void {
  for (const widget of Object.values(WIDGET_RESOURCES)) {
    // ext-apps' config type predates the SDK's cacheHint, but
    // registerAppResource passes the whole config on to registerResource, so
    // the hint still arrives. Typed as a variable to say so explicitly.
    const config: McpUiAppResourceConfig & { cacheHint: CacheHint } = {
      title: widget.title,
      description: widget.description,
      mimeType: RESOURCE_MIME_TYPE,
      cacheHint: { ttlMs: 60_000, cacheScope: "public" },
      // No csp domains: the page loads nothing from outside (everything is
      // inlined) and fetches nothing; data comes only through the host.
      _meta: { ui: { prefersBorder: true } },
    };
    registerAppResource(
      server,
      widget.name,
      widget.uri,
      config,
      async () => ({
        contents: [{ uri: widget.uri, mimeType: RESOURCE_MIME_TYPE, text: widget.html, _meta: { ui: { prefersBorder: true } } }],
      }),
    );
  }
}
