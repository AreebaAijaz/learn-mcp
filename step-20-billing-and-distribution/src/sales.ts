import type { Db } from "./db";

// Every query the sales tools can run, written and reviewed here. The model
// picks a question BY NAME and may pass a date range and a limit; it never
// sends SQL, and no part of its input is pasted into a statement. Values go in
// as parameters ($1, $2, ...), and $1 is ALWAYS the company from the verified
// token, so every query reads one company's rows only.
//
// Money and dates come back as plain strings made by Postgres (to_char and
// ::text), so no driver or timezone can shift a date or round a price.

/** A value in a result row: text (money, dates, names), a whole number, or null. */
export type Cell = string | number | null;
export type Row = Record<string, Cell>;

/** The options a question may use. All optional; `orgId` is not one of them. */
export interface QuestionOptions {
  /** First day to include, YYYY-MM-DD. */
  from?: string | undefined;
  /** Last day to include, YYYY-MM-DD. */
  to?: string | undefined;
  /** How many rows a ranked question returns. */
  limit: number;
}

interface Question {
  title: string;
  /** One line for the model: what the question answers. */
  description: string;
  /** Ranked questions take $4, the limit. */
  ranked: boolean;
  sql: string;
}

// Shared pieces, also used by the list and summary tools (orders.ts).
// $1 company, $2 from, $3 to (NULL means no bound).
export const IN_RANGE = `($2::date IS NULL OR o.order_date >= $2::date) AND ($3::date IS NULL OR o.order_date <= $3::date)`;
export const LINES = `orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id`;
export const MONEY = (expr: string) => `(${expr})::numeric(14,2)::text`;
export const REVENUE = "sum(i.quantity * i.unit_price)";

export const QUESTIONS = {
  monthly_revenue: {
    title: "Revenue by month",
    description: "revenue and number of orders for each month",
    ranked: false,
    sql: `
      SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
             count(DISTINCT o.order_id)::int AS orders,
             ${MONEY(REVENUE)} AS revenue
        FROM ${LINES}
       WHERE o.org_id = $1 AND ${IN_RANGE}
       GROUP BY 1
       ORDER BY 1`,
  },
  top_products: {
    title: "Top products by revenue",
    description: "the products that brought in the most money, with units sold",
    ranked: true,
    sql: `
      SELECT p.name AS product, c.name AS category,
             sum(i.quantity)::int AS units,
             ${MONEY(REVENUE)} AS revenue
        FROM ${LINES}
        JOIN products p   ON p.org_id = i.org_id AND p.product_id = i.product_id
        JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
       WHERE o.org_id = $1 AND ${IN_RANGE}
       GROUP BY p.product_id, p.name, c.name
       ORDER BY ${REVENUE} DESC, p.name
       LIMIT $4`,
  },
  top_customers: {
    title: "Top customers by revenue",
    description: "the customers who spent the most, with their city and number of orders",
    ranked: true,
    sql: `
      SELECT cu.name AS customer, cu.city,
             count(DISTINCT o.order_id)::int AS orders,
             ${MONEY(REVENUE)} AS revenue
        FROM ${LINES}
        JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
       WHERE o.org_id = $1 AND ${IN_RANGE}
       GROUP BY cu.customer_id, cu.name, cu.city
       ORDER BY ${REVENUE} DESC, cu.name
       LIMIT $4`,
  },
  revenue_by_category: {
    title: "Revenue by product category",
    description: "revenue, units and share of total revenue for each product category",
    ranked: false,
    sql: `
      SELECT c.name AS category,
             count(DISTINCT p.product_id)::int AS products,
             sum(i.quantity)::int AS units,
             ${MONEY(REVENUE)} AS revenue,
             round(100 * ${REVENUE} / sum(${REVENUE}) OVER (), 1)::text AS percent_of_revenue
        FROM ${LINES}
        JOIN products p   ON p.org_id = i.org_id AND p.product_id = i.product_id
        JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
       WHERE o.org_id = $1 AND ${IN_RANGE}
       GROUP BY c.category_id, c.name
       ORDER BY ${REVENUE} DESC, c.name`,
  },
  revenue_by_city: {
    title: "Revenue by customer city",
    description: "revenue, customers and orders for each city customers are in",
    ranked: false,
    sql: `
      SELECT cu.city,
             count(DISTINCT cu.customer_id)::int AS customers,
             count(DISTINCT o.order_id)::int AS orders,
             ${MONEY(REVENUE)} AS revenue
        FROM ${LINES}
        JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
       WHERE o.org_id = $1 AND ${IN_RANGE}
       GROUP BY cu.city
       ORDER BY ${REVENUE} DESC, cu.city`,
  },
  average_order_value: {
    title: "Average order value",
    description: "number of orders, total revenue, and the average, smallest and largest order",
    ranked: false,
    sql: `
      SELECT count(*)::int AS orders,
             ${MONEY("sum(total)")} AS revenue,
             ${MONEY("round(avg(total), 2)")} AS average_order_value,
             ${MONEY("min(total)")} AS smallest_order,
             ${MONEY("max(total)")} AS largest_order
        FROM (SELECT o.order_id, ${REVENUE} AS total
                FROM ${LINES}
               WHERE o.org_id = $1 AND ${IN_RANGE}
               GROUP BY o.order_id) AS per_order`,
  },
  customer_last_order: {
    title: "Each customer's last order",
    description:
      "every customer's last order date and days since it (counted to the end of the range, or to the latest order), oldest first, to find customers who stopped buying",
    ranked: true,
    sql: `
      SELECT cu.name AS customer, cu.city,
             count(o.order_id)::int AS orders,
             to_char(max(o.order_date), 'YYYY-MM-DD') AS last_order,
             (ref.day - max(o.order_date))::int AS days_since_last_order
        FROM customers cu
       CROSS JOIN (SELECT coalesce($3::date, max(order_date)) AS day FROM orders WHERE org_id = $1) AS ref
        LEFT JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id AND ${IN_RANGE}
       WHERE cu.org_id = $1
       GROUP BY cu.customer_id, cu.name, cu.city, ref.day
       ORDER BY max(o.order_date) ASC NULLS FIRST, cu.name
       LIMIT $4`,
  },
  products_not_sold: {
    title: "Products with no sales",
    description: "products in the catalog that sold nothing in the date range",
    ranked: false,
    sql: `
      SELECT p.name AS product, c.name AS category, p.list_price::text AS list_price
        FROM products p
        JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
       WHERE p.org_id = $1
         AND NOT EXISTS (SELECT 1 FROM ${LINES}
                          WHERE i.org_id = p.org_id AND i.product_id = p.product_id AND ${IN_RANGE})
       ORDER BY p.name`,
  },
  price_changes: {
    title: "Products sold below or above today's price",
    description:
      "products whose order lines were sold at a price different from today's list price (for example before a price rise)",
    ranked: false,
    sql: `
      SELECT p.name AS product, p.list_price::text AS list_price,
             string_agg(DISTINCT i.unit_price::text, ', ' ORDER BY i.unit_price::text) AS prices_sold_at,
             (count(*) FILTER (WHERE i.unit_price <> p.list_price))::int AS lines_not_at_list_price
        FROM ${LINES}
        JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
       WHERE o.org_id = $1 AND ${IN_RANGE}
       GROUP BY p.product_id, p.name, p.list_price
      HAVING count(*) FILTER (WHERE i.unit_price <> p.list_price) > 0
       ORDER BY p.name`,
  },
  busiest_weekdays: {
    title: "Orders and revenue by weekday",
    description: "orders and revenue for each day of the week, Monday first",
    ranked: false,
    sql: `
      SELECT trim(to_char(o.order_date, 'Day')) AS weekday,
             count(DISTINCT o.order_id)::int AS orders,
             ${MONEY(REVENUE)} AS revenue
        FROM ${LINES}
       WHERE o.org_id = $1 AND ${IN_RANGE}
       GROUP BY extract(isodow FROM o.order_date), 1
       ORDER BY extract(isodow FROM o.order_date)`,
  },
} satisfies Record<string, Question>;

export type QuestionName = keyof typeof QUESTIONS;
export const QUESTION_NAMES = Object.keys(QUESTIONS) as [QuestionName, ...QuestionName[]];

/**
 * Runs one named question for one company. `orgId` comes from the verified
 * tenant context (server.ts), never from the model.
 */
export async function answerQuestion(db: Db, orgId: string, name: QuestionName, options: QuestionOptions): Promise<Row[]> {
  const question: Question = QUESTIONS[name];
  const params: unknown[] = [orgId, options.from ?? null, options.to ?? null];
  if (question.ranked) params.push(options.limit);
  return db.query<Row>(question.sql, params);
}

// --- compare_designs ---------------------------------------------------------

interface Comparison {
  title: string;
  description: string;
  flatSql: string;
  normalizedSql: string;
  /** Plain-English differences, worked out from both results. */
  findings(flat: Row[], normalized: Row[]): string[];
}

const str = (v: Cell | undefined) => (v === null || v === undefined ? "" : String(v));

export const COMPARISONS = {
  counts: {
    title: "Rows, customers, products, categories and revenue in each design",
    description: "how many of each thing each design holds, and whether total revenue matches",
    flatSql: `
      SELECT count(*)::int AS order_lines,
             count(DISTINCT order_id)::int AS orders,
             count(DISTINCT customer_email)::int AS customers,
             count(DISTINCT (customer_name, customer_email, customer_city))::int AS customer_versions,
             count(DISTINCT product_name)::int AS products,
             count(DISTINCT product_category)::int AS categories,
             ${MONEY("coalesce(sum(unit_price * quantity), 0)")} AS revenue
        FROM staging.flat_sales WHERE org_id = $1`,
    normalizedSql: `
      SELECT (SELECT count(*)::int FROM order_items WHERE org_id = $1) AS order_lines,
             (SELECT count(*)::int FROM orders      WHERE org_id = $1) AS orders,
             (SELECT count(*)::int FROM customers   WHERE org_id = $1) AS customers,
             (SELECT count(*)::int FROM customers   WHERE org_id = $1) AS customer_versions,
             (SELECT count(*)::int FROM products    WHERE org_id = $1) AS products,
             (SELECT count(*)::int FROM categories  WHERE org_id = $1) AS categories,
             ${MONEY("(SELECT coalesce(sum(unit_price * quantity), 0) FROM order_items WHERE org_id = $1)")} AS revenue`,
    findings(flat, normalized) {
      const f = flat[0] ?? {};
      const n = normalized[0] ?? {};
      const out: string[] = [];
      if (f.order_lines !== n.order_lines) {
        out.push(`The spreadsheet has ${f.order_lines} rows but there are ${n.order_lines} order lines: some cells listed several products at once (breaks 1NF), and each became its own line.`);
      }
      if (Number(f.customer_versions) > Number(f.customers)) {
        out.push(`${f.customers} customers appear in the spreadsheet in ${f.customer_versions} different versions (name, email and city): a detail was changed on some rows and not others (an update anomaly). The customers table keeps one row each.`);
      }
      if (Number(f.products) > Number(n.products)) {
        out.push(`The spreadsheet has ${f.products} different product names but there are ${n.products} products: the extra names are cells holding lists of products.`);
      }
      if (Number(f.categories) > Number(n.categories)) {
        out.push(`The spreadsheet has ${f.categories} different category values but there are ${n.categories} categories: the extra values are lists like "Grocery, Grocery".`);
      }
      out.push(f.revenue === n.revenue
        ? `Total revenue is ${n.revenue} in both designs: normalizing lost or invented nothing.`
        : `Total revenue differs: ${f.revenue} in the spreadsheet, ${n.revenue} in the normalized tables.`);
      return out;
    },
  },
  customer_cities: {
    title: "Each customer's city in each design",
    description: "where each customer is, by design, showing customers the spreadsheet gives two cities",
    flatSql: `
      SELECT customer_email AS email, min(customer_name) AS customer,
             string_agg(DISTINCT customer_city, ' / ' ORDER BY customer_city) AS cities,
             count(*)::int AS rows
        FROM staging.flat_sales WHERE org_id = $1
       GROUP BY customer_email
       ORDER BY 2`,
    normalizedSql: `
      SELECT email, name AS customer, city AS cities, 1 AS rows
        FROM customers WHERE org_id = $1
       ORDER BY name`,
    findings(flat, normalized) {
      const cityOf = new Map(normalized.map((r) => [str(r.email), str(r.cities)]));
      const out = flat
        .filter((r) => str(r.cities).includes(" / "))
        .map((r) => `${str(r.customer)} has more than one city in the spreadsheet (${str(r.cities)}), because only some of their ${r.rows} rows were updated: an update anomaly. The customers table stores one city: ${cityOf.get(str(r.email)) ?? "(missing)"}.`);
      return out.length ? out : ["Every customer has one city in both designs."];
    },
  },
  revenue_by_category: {
    title: "Revenue by category in each design",
    description: "revenue grouped by category, showing the made-up categories that list cells create",
    flatSql: `
      SELECT product_category AS category, count(*)::int AS rows,
             ${MONEY("sum(unit_price * quantity)")} AS revenue
        FROM staging.flat_sales WHERE org_id = $1
       GROUP BY product_category ORDER BY 1`,
    normalizedSql: `
      SELECT c.name AS category, count(*)::int AS rows,
             ${MONEY("sum(i.unit_price * i.quantity)")} AS revenue
        FROM order_items i
        JOIN products p   ON p.org_id = i.org_id AND p.product_id = i.product_id
        JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
       WHERE i.org_id = $1
       GROUP BY c.name ORDER BY 1`,
    findings(flat, normalized) {
      const real = new Map(normalized.map((r) => [str(r.category), str(r.revenue)]));
      const out: string[] = [];
      for (const r of flat) {
        const name = str(r.category);
        if (name.includes(",")) {
          out.push(`"${name}" is not a category: it is a cell listing several (breaks 1NF). Its ${r.revenue} of revenue belongs to the real categories, so the spreadsheet undercounts them.`);
        } else if (real.has(name) && real.get(name) !== str(r.revenue)) {
          out.push(`${name}: ${r.revenue} in the spreadsheet, ${real.get(name)} in the normalized tables, once list cells are split.`);
        }
      }
      return out.length ? out : ["Revenue by category is the same in both designs."];
    },
  },
  product_prices: {
    title: "Product names and prices in each design",
    description: "each product's prices, showing list cells posing as products and products sold at more than one price",
    flatSql: `
      SELECT product_name AS product, count(*)::int AS rows,
             string_agg(DISTINCT unit_price::text, ', ' ORDER BY unit_price::text) AS prices
        FROM staging.flat_sales WHERE org_id = $1
       GROUP BY product_name ORDER BY 1`,
    normalizedSql: `
      SELECT p.name AS product, count(i.*)::int AS rows,
             string_agg(DISTINCT i.unit_price::text, ', ' ORDER BY i.unit_price::text) AS prices,
             p.list_price::text AS list_price
        FROM products p
        LEFT JOIN order_items i ON i.org_id = p.org_id AND i.product_id = p.product_id
       WHERE p.org_id = $1
       GROUP BY p.product_id, p.name, p.list_price ORDER BY 1`,
    findings(flat, normalized) {
      const out: string[] = [];
      const lists = flat.filter((r) => str(r.product).includes(","));
      if (lists.length) {
        out.push(`${lists.length} spreadsheet "products" are really lists of products with one combined price (breaks 1NF), for example "${str(lists[0]!.product)}" at ${str(lists[0]!.prices)}.`);
      }
      for (const r of normalized) {
        if (str(r.prices).includes(",")) {
          out.push(`${str(r.product)} sold at ${str(r.prices)} and costs ${str(r.list_price)} today. Each order line keeps the price it sold for (a copy kept on purpose), so old orders don't change when the price does.`);
        }
      }
      return out.length ? out : ["Every product has one price in both designs."];
    },
  },
} satisfies Record<string, Comparison>;

export type ComparisonName = keyof typeof COMPARISONS;
export const COMPARISON_NAMES = Object.keys(COMPARISONS) as [ComparisonName, ...ComparisonName[]];

export interface ComparisonResult {
  flat: Row[];
  normalized: Row[];
  findings: string[];
}

/** Runs one comparison for one company (from the verified tenant context). */
export async function compareDesigns(db: Db, orgId: string, name: ComparisonName): Promise<ComparisonResult> {
  const comparison: Comparison = COMPARISONS[name];
  const flat = await db.query<Row>(comparison.flatSql, [orgId]);
  const normalized = await db.query<Row>(comparison.normalizedSql, [orgId]);
  return { flat, normalized, findings: comparison.findings(flat, normalized) };
}

// --- describe_schema -----------------------------------------------------------

/** The tables the tools may describe: the business tables and the flat spreadsheet. */
const DESCRIBED_TABLES = [
  ["public", "categories"],
  ["public", "customers"],
  ["public", "products"],
  ["public", "orders"],
  ["public", "order_items"],
  ["staging", "flat_sales"],
] as const;

export interface TableDescription {
  table: string;
  description: string | null;
  columns: Array<{ name: string; type: string; nullable: boolean; description: string | null }>;
  primaryKey: string | null;
  foreignKeys: string[];
  unique: string[];
  checks: string[];
}

/**
 * The schema, read from Postgres's own catalog, so it is always what the
 * migrations really built. The structure is the same for every company and
 * holds no company's rows.
 */
export async function describeSchema(db: Db): Promise<TableDescription[]> {
  const schemas = DESCRIBED_TABLES.map(([s]) => s);
  const tables = DESCRIBED_TABLES.map(([, t]) => t);
  const columns = await db.query<{ table_name: string; column_name: string; data_type: string; nullable: boolean; description: string | null }>(
    `SELECT c.table_schema || '.' || c.table_name AS table_name, c.column_name,
            format_type(a.atttypid, a.atttypmod) AS data_type,
            c.is_nullable = 'YES' AS nullable,
            col_description(a.attrelid, a.attnum) AS description
       FROM information_schema.columns c
       JOIN pg_attribute a ON a.attrelid = (quote_ident(c.table_schema) || '.' || quote_ident(c.table_name))::regclass
                          AND a.attname = c.column_name
       JOIN unnest($1::text[], $2::text[]) AS t (s, n) ON t.s = c.table_schema AND t.n = c.table_name
      ORDER BY c.table_schema, c.table_name, c.ordinal_position`,
    [schemas, tables],
  );
  const constraints = await db.query<{ table_name: string; kind: string; definition: string }>(
    `SELECT n.nspname || '.' || r.relname AS table_name, k.contype AS kind,
            pg_get_constraintdef(k.oid) AS definition
       FROM pg_constraint k
       JOIN pg_class r     ON r.oid = k.conrelid
       JOIN pg_namespace n ON n.oid = r.relnamespace
       JOIN unnest($1::text[], $2::text[]) AS t (s, nm) ON t.s = n.nspname AND t.nm = r.relname
      WHERE k.contype IN ('p', 'f', 'u', 'c')
      ORDER BY n.nspname, r.relname, k.contype, k.conname`,
    [schemas, tables],
  );
  const comments = await db.query<{ table_name: string; description: string | null }>(
    `SELECT t.s || '.' || t.n AS table_name, obj_description((quote_ident(t.s) || '.' || quote_ident(t.n))::regclass, 'pg_class') AS description
       FROM unnest($1::text[], $2::text[]) AS t (s, n)`,
    [schemas, tables],
  );

  return DESCRIBED_TABLES.map(([s, t]) => {
    const name = `${s}.${t}`;
    const mine = constraints.filter((k) => k.table_name === name);
    const of = (kind: string) => mine.filter((k) => k.kind === kind).map((k) => k.definition);
    return {
      table: name,
      description: comments.find((c) => c.table_name === name)?.description ?? null,
      columns: columns
        .filter((c) => c.table_name === name)
        .map((c) => ({ name: c.column_name, type: c.data_type, nullable: c.nullable, description: c.description })),
      primaryKey: of("p")[0] ?? null,
      foreignKeys: of("f"),
      unique: of("u"),
      checks: of("c"),
    };
  });
}

/** The schema as Markdown, for the schema://sales resource and tool text. */
export function schemaMarkdown(tables: TableDescription[]): string {
  const parts = [
    "# Sales database schema",
    "",
    "Every table has an `org_id` column: the company the row belongs to. It is the first column of every primary key and part of every foreign key, so rows can only point at rows of the same company. `staging.flat_sales` is the original, unnormalized spreadsheet, kept for comparison.",
  ];
  for (const t of tables) {
    parts.push("", `## ${t.table}`);
    if (t.description) parts.push("", t.description);
    // Column meanings go in the text too, not only in structuredContent, which
    // some clients never show the model. A '|' would break the table.
    parts.push("", "| Column | Type | Required | Meaning |", "| --- | --- | --- | --- |");
    for (const c of t.columns) {
      parts.push(`| ${c.name} | ${c.type} | ${c.nullable ? "no" : "yes"} | ${(c.description ?? "").replaceAll("|", "/")} |`);
    }
    parts.push("");
    if (t.primaryKey) parts.push(`- Key: ${t.primaryKey}`);
    for (const f of t.foreignKeys) parts.push(`- ${f}`);
    for (const u of t.unique) parts.push(`- ${u}`);
    for (const c of t.checks) parts.push(`- ${c}`);
  }
  return parts.join("\n");
}
