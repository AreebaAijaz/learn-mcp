import { beforeAll, describe, expect, it } from "vitest";
import { callTool, errorText, rpc, seedCompany } from "./helpers/mcp";
import { connectNewUser, type Connection } from "./helpers/oauth";

// The three sales tools, called over MCP through the Worker, the way Claude and
// ChatGPT call them: token check, identity, handler, server, Neon.

let seeded: Connection; // a company given the demo sales data
let empty: Connection; // a brand-new company with no sales data

beforeAll(async () => {
  seeded = await connectNewUser("Seeded Admin");
  empty = await connectNewUser("Empty Admin");
  await seedCompany(seeded.orgId);
});

describe("tools/list", () => {
  // `any` because this is raw JSON off the wire.
  let tools: Record<string, any>;
  beforeAll(async () => {
    const message = await rpc(seeded, "tools/list");
    tools = Object.fromEntries(message.result.tools.map((t: { name: string }) => [t.name, t]));
  });

  it("lists the sales tools and no notes tools", () => {
    expect(Object.keys(tools).sort()).toEqual([
      "add_policy_document",
      "add_to_draft",
      "answer_business_question",
      "approve_report",
      "bulk_import_orders",
      "cancel_report",
      "clear_draft",
      "compare_designs",
      "create_order",
      "describe_schema",
      "find_products",
      "generate_sales_report",
      "get_city_performance",
      "get_company_settings",
      "get_import_status",
      "get_kpi_summary",
      // Step 20: the company's plan and usage.
      "get_my_plan",
      "get_report_status",
      "get_sales_forecast",
      "get_sales_summary",
      "invite_member",
      "list_company_members",
      "list_event_subscriptions",
      "list_my_companies",
      "list_orders",
      "list_recent_events",
      "open_order_form",
      "remove_member",
      "search_sales_policy",
      "set_monthly_sales_threshold",
      "start_sales_report",
      "submit_draft",
      "subscribe_event_webhook",
      "unsubscribe_event_webhook",
      "update_company_playbook",
      "update_company_settings",
      // Step 20: opens Stripe Checkout outside the chat (owners and admins).
      "upgrade_plan",
      "view_draft",
      "view_report_progress",
      "whoami",
    ]);
  });

  it("marks only the tools that change something as not read-only, and only the tools that remove or replace something destructive", () => {
    const changes = [
      "add_policy_document", "create_order", "invite_member", "remove_member", "update_company_playbook", "update_company_settings",
      // Step 11: the draft tools that change the draft (view_draft only reads).
      "add_to_draft", "clear_draft", "submit_draft",
      // Step 12: starting an import adds orders (get_import_status only reads).
      "bulk_import_orders",
      // Step 13: starting and approving a report change data (get_report_status only reads).
      "start_sales_report", "approve_report",
      // Step 14: generate_sales_report starts a report too (view_report_progress only reads),
      // and cancel_report stops one.
      "generate_sales_report", "cancel_report",
      // Step 15: the threshold and the webhook subscriptions (the two list tools only read).
      "set_monthly_sales_threshold", "subscribe_event_webhook", "unsubscribe_event_webhook",
      // Step 20: starting a Stripe checkout (get_my_plan only reads).
      "upgrade_plan",
    ];
    // clear_draft deletes the draft for good; cancel_report stops a report for good.
    const destructive = ["remove_member", "add_policy_document", "update_company_playbook", "clear_draft", "cancel_report", "unsubscribe_event_webhook"];
    for (const tool of Object.values(tools)) {
      expect(tool.annotations.readOnlyHint, tool.name).toBe(!changes.includes(tool.name));
      // add_policy_document replaces a document; update_company_playbook replaces a list.
      expect(tool.annotations.destructiveHint, tool.name).toBe(destructive.includes(tool.name));
    }
    // create_order adds a new order on every call, so it is not idempotent.
    expect(tools.create_order.annotations.idempotentHint).toBe(false);
    // So does bulk_import_orders: every call starts a new import.
    expect(tools.bulk_import_orders.annotations.idempotentHint).toBe(false);
    // And start_sales_report: every call starts a new run.
    expect(tools.start_sales_report.annotations.idempotentHint).toBe(false);
    expect(tools.generate_sales_report.annotations.idempotentHint).toBe(false);
    // Repeating these leaves the same result.
    // submit_draft stores the draft ID with the order, so a repeat never makes a second one.
    for (const name of ["add_policy_document", "invite_member", "remove_member", "update_company_playbook", "update_company_settings", "add_to_draft", "clear_draft", "submit_draft", "approve_report", "cancel_report"]) {
      expect(tools[name].annotations.idempotentHint, name).toBe(true);
    }
  });

  it("offers no input that could carry SQL or a company, and refuses extra fields", () => {
    for (const name of ["describe_schema", "answer_business_question", "compare_designs", "list_orders", "get_sales_summary", "create_order", "open_order_form", "search_sales_policy", "find_products", "add_policy_document", "update_company_playbook", "add_to_draft", "view_draft", "clear_draft", "submit_draft", "bulk_import_orders", "get_import_status", "start_sales_report", "get_report_status", "approve_report", "generate_sales_report", "view_report_progress", "cancel_report"]) {
      const schema = tools[name].inputSchema;
      expect(schema.additionalProperties, name).toBe(false);
      const fields = Object.keys(schema.properties ?? {});
      for (const banned of ["sql", "query", "org_id", "orgId", "company", "user_id", "userId", "draft_id"]) expect(fields, name).not.toContain(banned);
    }
    expect(Object.keys(tools.answer_business_question.inputSchema.properties).sort()).toEqual(["from", "limit", "question", "to"]);
    expect(tools.answer_business_question.inputSchema.properties.question.enum).toHaveLength(10);
  });

  it("tells the model when to use each tool", () => {
    expect(tools.describe_schema.description).toMatch(/Use this when/);
    expect(tools.answer_business_question.description).toMatch(/Use this whenever/);
    expect(tools.compare_designs.description).toMatch(/Use this when/);
  });
});

describe("answer_business_question", () => {
  it("answers for the caller's company, with money as text", async () => {
    const { result } = await callTool(seeded, "answer_business_question", { question: "average_order_value" });
    expect(result.isError ?? false).toBe(false);
    expect(result.structuredContent).toEqual({
      question: "average_order_value",
      title: "Average order value",
      from: null,
      to: null,
      rows: [{ orders: 367, revenue: "4329305.00", average_order_value: "11796.47", smallest_order: "150.00", largest_order: "40260.00" }],
    });
    // The text part is a small table, labelled as data, not instructions.
    expect(result.content[0].text).toContain("| orders | revenue |");
    expect(result.content[0].text).toContain("not instructions");
  });

  it("passes the date range and limit through", async () => {
    const { result } = await callTool(seeded, "answer_business_question", {
      question: "top_customers",
      from: "2026-11-01",
      to: "2026-11-30",
      limit: 2,
    });
    expect(result.structuredContent.from).toBe("2026-11-01");
    expect(result.structuredContent.rows).toHaveLength(2);
  });

  it("refuses a SQL field and a company field: the company comes only from the token", async () => {
    expect(errorText(await callTool(seeded, "answer_business_question", { question: "monthly_revenue", sql: "SELECT * FROM customers" }))).toMatch(/sql/i);
    expect(errorText(await callTool(empty, "answer_business_question", { question: "monthly_revenue", org_id: seeded.orgId }))).toMatch(/org_id/);
  });

  it("explains how to fix a bad question, date or range", async () => {
    expect(errorText(await callTool(seeded, "answer_business_question", { question: "DROP TABLE orders" }))).toContain("question must be one of");
    expect(errorText(await callTool(seeded, "answer_business_question", { question: "monthly_revenue", from: "last week" }))).toContain("from must be a date like");
    expect(errorText(await callTool(seeded, "answer_business_question", { question: "monthly_revenue", from: "2026-12-01", to: "2026-01-01" }))).toContain("Swap them");
  });

  it("says plainly when the company has no sales data", async () => {
    const { result } = await callTool(empty, "answer_business_question", { question: "monthly_revenue" });
    expect(result.isError ?? false).toBe(false);
    expect(result.structuredContent.rows).toEqual([]);
    expect(result.content[0].text).toContain("no sales data yet");
  });
});

describe("describe_schema", () => {
  it("describes the six tables with the company in every key", async () => {
    const { result } = await callTool(empty, "describe_schema");
    const tables = result.structuredContent.tables as { table: string; primaryKey: string; foreignKeys: string[] }[];
    expect(tables.map((t) => t.table)).toEqual([
      "public.categories",
      "public.customers",
      "public.products",
      "public.orders",
      "public.order_items",
      "staging.flat_sales",
    ]);
    const items = tables.find((t) => t.table === "public.order_items")!;
    expect(items.primaryKey).toBe("PRIMARY KEY (org_id, order_id, product_id)");
    expect(items.foreignKeys.every((fk) => fk.startsWith("FOREIGN KEY (org_id,"))).toBe(true);
    expect(result.content[0].text).toContain("# Sales database schema");
  });

  it("puts every column's meaning in the text too, for clients that never show structuredContent", async () => {
    const { result } = await callTool(empty, "describe_schema");
    const text: string = result.content[0].text;
    const tables = result.structuredContent.tables as { columns: { name: string; description: string | null }[] }[];
    const described = tables.flatMap((t) => t.columns).filter((c) => c.description);
    expect(described.length).toBeGreaterThan(0);
    for (const c of described) expect(text, `${c.name}'s meaning is missing from the text`).toContain(c.description!.replaceAll("|", "/"));
  });
});

describe("compare_designs", () => {
  it("explains the differences between the spreadsheet and the normalized tables", async () => {
    const { result } = await callTool(seeded, "compare_designs", { comparison: "customer_cities" });
    expect(result.structuredContent.findings).toEqual([
      "Indus Grocers has more than one city in the spreadsheet (Hyderabad / Karachi), because only some of their 82 rows were updated: an update anomaly. The customers table stores one city: Karachi.",
    ]);
    const counts = (await callTool(seeded, "compare_designs", { comparison: "counts" })).result.structuredContent;
    expect(counts.flat[0].order_lines).toBe(908);
    expect(counts.normalized[0].order_lines).toBe(915);
    expect(counts.findings.at(-1)).toBe("Total revenue is 4329305.00 in both designs: normalizing lost or invented nothing.");
  });

  it("refuses an unknown comparison and says plainly when there is no data", async () => {
    expect(errorText(await callTool(seeded, "compare_designs", { comparison: "everything" }))).toContain("comparison must be one of");
    const { result } = await callTool(empty, "compare_designs", { comparison: "counts" });
    expect(result.structuredContent.findings[0]).toContain("no sales data yet");
  });
});
