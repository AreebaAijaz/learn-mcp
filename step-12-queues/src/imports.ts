import { z } from "zod";
import { isBlank, parseCsv } from "./csv";
import { TenantEnvelopeSchema, type TenantEnvelope } from "./tenant";

// Bulk order imports (step 12): the parts shared by the producer (the
// bulk_import_orders tool) and the consumers (src/import-consumer.ts).
//
// One CSV row is one order with one line:
//   customer,order_date,product,quantity
//   Rawal Retail,2026-03-01,Sugar 1kg,5
// The columns may come in any order, with any capitals. A row is numbered
// from 1, the first row after the header, so "row 3" is the third order row.

/** The columns every import CSV must have, each exactly once. */
export const IMPORT_COLUMNS = ["customer", "order_date", "product", "quantity"] as const;
type Column = (typeof IMPORT_COLUMNS)[number];

/**
 * The CSV travels as text inside the tool call, so it passes through the
 * model's context: keep it small. About 2,000 short rows fit in 200,000
 * characters. Bigger files wait for MCP file uploads (see NOTES.md).
 */
export const MAX_CSV_CHARS = 200_000;
export const MAX_IMPORT_ROWS = 2_000;
/** Rows per queue message: one message is one batch of work for the consumer. */
export const ROWS_PER_MESSAGE = 50;
/** Longest value a cell may hold; customer and product names are at most 200 in the tools too. */
export const MAX_CELL_CHARS = 200;
export const MAX_IMPORT_QUANTITY = 10_000;

/** One CSV row as it travels on the queue: raw text, checked by the consumer. */
export const ImportRowSchema = z
  .object({
    row: z.number().int().min(1).max(MAX_IMPORT_ROWS),
    customer: z.string().max(MAX_CELL_CHARS),
    order_date: z.string().max(MAX_CELL_CHARS),
    product: z.string().max(MAX_CELL_CHARS),
    quantity: z.string().max(MAX_CELL_CHARS),
    /** Set by the producer when the row couldn't be read (wrong number of values, a cell too long). */
    problem: z.string().max(300).optional(),
  })
  .strict();
export type ImportRow = z.infer<typeof ImportRowSchema>;

/**
 * One queue message: one batch of up to 50 rows of one import, wrapped in the
 * step 7 tenant envelope (the company and user from the verified token of the
 * request that started the import, and that request's ID). The consumer
 * trusts nothing in it: it re-reads the import from Neon under row-level
 * security for that company, and re-checks the user's membership and role.
 */
export const ImportMessageSchema = z
  .object({
    kind: z.literal("order_import_batch"),
    tenant: TenantEnvelopeSchema,
    importId: z.uuid(),
    rows: z.array(ImportRowSchema).min(1).max(ROWS_PER_MESSAGE),
  })
  .strict();
export type ImportMessage = z.infer<typeof ImportMessageSchema>;

export type PreparedImport = { ok: true; rows: ImportRow[] } | { ok: false; message: string };

/**
 * Checks the CSV's size and header and turns it into rows. A problem with
 * the WHOLE file (too big, wrong header, no rows) refuses the import; a
 * problem with ONE row is kept on that row, so the consumer records it as a
 * failed row and the rest are still imported.
 */
export function prepareImport(csv: string): PreparedImport {
  if (csv.length > MAX_CSV_CHARS) {
    return {
      ok: false,
      message: `The CSV is ${csv.length.toLocaleString("en-US")} characters; the limit is ${MAX_CSV_CHARS.toLocaleString("en-US")} (about ${MAX_IMPORT_ROWS.toLocaleString("en-US")} rows). Nothing was imported. Split the file into smaller parts and import each one.`,
    };
  }
  let records;
  try {
    records = parseCsv(csv).filter((r) => !isBlank(r));
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : "The CSV could not be read. Nothing was imported." };
  }
  const header = records.shift();
  if (!header) return { ok: false, message: `The CSV is empty. Nothing was imported. Send a header line (${IMPORT_COLUMNS.join(",")}) and one line per order.` };

  const names = header.fields.map((f) => f.trim().toLowerCase());
  const unknown = names.filter((n) => !(IMPORT_COLUMNS as readonly string[]).includes(n));
  const missing = IMPORT_COLUMNS.filter((c) => !names.includes(c));
  const repeated = IMPORT_COLUMNS.filter((c) => names.filter((n) => n === c).length > 1);
  if (unknown.length > 0 || missing.length > 0 || repeated.length > 0) {
    const problems = [
      missing.length ? `missing ${missing.join(", ")}` : "",
      unknown.length ? `unknown ${unknown.map((u) => `"${u.slice(0, 40)}"`).join(", ")}` : "",
      repeated.length ? `repeated ${repeated.join(", ")}` : "",
    ].filter(Boolean);
    return {
      ok: false,
      message: `The CSV header must have exactly these columns, in any order: ${IMPORT_COLUMNS.join(",")}. This one has ${problems.join("; ")}. Nothing was imported. Fix the first line and try again.`,
    };
  }
  if (records.length === 0) return { ok: false, message: "The CSV has a header but no order rows. Nothing was imported." };
  if (records.length > MAX_IMPORT_ROWS) {
    return {
      ok: false,
      message: `The CSV has ${records.length.toLocaleString("en-US")} order rows; the limit is ${MAX_IMPORT_ROWS.toLocaleString("en-US")} per import. Nothing was imported. Split it into smaller files and import each one.`,
    };
  }

  const at = Object.fromEntries(IMPORT_COLUMNS.map((c) => [c, names.indexOf(c)])) as Record<Column, number>;
  const rows = records.map((record, i): ImportRow => {
    const cell = (c: Column) => (record.fields[at[c]] ?? "").trim();
    const row: ImportRow = {
      row: i + 1,
      customer: cell("customer").slice(0, MAX_CELL_CHARS),
      order_date: cell("order_date").slice(0, MAX_CELL_CHARS),
      product: cell("product").slice(0, MAX_CELL_CHARS),
      quantity: cell("quantity").slice(0, MAX_CELL_CHARS),
    };
    if (record.fields.length !== names.length) {
      row.problem = `The row (line ${record.line} of the CSV) has ${record.fields.length} values; the header has ${names.length}. Check for a missing value or an unquoted comma.`;
    } else {
      const long = IMPORT_COLUMNS.find((c) => cell(c).length > MAX_CELL_CHARS);
      if (long) row.problem = `${long} is longer than ${MAX_CELL_CHARS} characters.`;
    }
    return row;
  });
  return { ok: true, rows };
}

/** Splits the rows into queue messages of up to ROWS_PER_MESSAGE rows each. */
export function importMessages(tenant: TenantEnvelope, importId: string, rows: ImportRow[]): ImportMessage[] {
  const messages: ImportMessage[] = [];
  for (let i = 0; i < rows.length; i += ROWS_PER_MESSAGE) {
    messages.push({ kind: "order_import_batch", tenant, importId, rows: rows.slice(i, i + ROWS_PER_MESSAGE) });
  }
  return messages;
}

/** A row's values, checked. A reason string means the row is refused (recorded as failed, never retried). */
export type CheckedRow = { ok: true; customer: string; orderDate: string; product: string; quantity: number } | { ok: false; reason: string };

/** A real calendar day as YYYY-MM-DD (2026-02-30 is refused). */
const DATE = z.iso.date();

/** Checks one row's values the way create_order checks its input. `today` is YYYY-MM-DD in UTC. */
export function checkRow(row: ImportRow, today: string): CheckedRow {
  if (row.problem) return { ok: false, reason: row.problem };
  if (!row.customer) return { ok: false, reason: "customer is empty." };
  if (!row.product) return { ok: false, reason: "product is empty." };
  if (!DATE.safeParse(row.order_date).success) return { ok: false, reason: `order_date "${row.order_date.slice(0, 40)}" is not a date like 2026-03-01 (YYYY-MM-DD).` };
  if (row.order_date > today) return { ok: false, reason: `order_date ${row.order_date} is in the future.` };
  if (row.order_date < "2000-01-01") return { ok: false, reason: `order_date ${row.order_date} is before 2000-01-01, the earliest date an order may have.` };
  if (!/^\d+$/.test(row.quantity)) return { ok: false, reason: `quantity "${row.quantity.slice(0, 40)}" is not a whole number.` };
  const quantity = Number(row.quantity);
  if (quantity < 1 || quantity > MAX_IMPORT_QUANTITY) return { ok: false, reason: `quantity ${row.quantity} must be from 1 to ${MAX_IMPORT_QUANTITY}.` };
  return { ok: true, customer: row.customer, orderDate: row.order_date, product: row.product, quantity };
}

/**
 * Why a row failed, in a word, so get_import_status can summarise many
 * failures in a few lines. The full reason is kept with each row.
 */
export const REASON_CODES = ["invalid_value", "unknown_name", "rejected_by_database", "refused", "gave_up", "not_queued"] as const;
export type ReasonCode = (typeof REASON_CODES)[number];

/** Seconds to wait before the queue tries a message again: 10 s, 40 s, 90 s, ... capped at 5 minutes. */
export function retryDelaySeconds(attempts: number): number {
  return Math.min(300, 10 * Math.max(1, attempts) ** 2);
}
