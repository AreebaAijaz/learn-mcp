import { createExecutionContext, createMessageBatch, getQueueResult, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { IMPORT_DLQ, IMPORT_QUEUE } from "../src/import-consumer";
import { sendGroups } from "../src/import-producer";
import { importMessages, MAX_CSV_CHARS, MAX_IMPORT_ROWS, prepareImport, retryDelaySeconds, type ImportMessage } from "../src/imports";
import { parseCsv } from "../src/csv";
import { userStateFor, WRITE_LIMIT, type UserState } from "../src/user-state";
import { callTool, errorText, seedCompany } from "./helpers/mcp";
import { connectNewUser, type Connection } from "./helpers/oauth";
import { asOwnerFor } from "./helpers/owner";

// STEP 12: bulk order imports through Cloudflare Queues.
//
// The tool's messages are CAPTURED (sendBatch is replaced for each test), not
// sent, so no background consumer races the test. Each test then hands the
// captured messages to the Worker's own queue() handler, exactly as the queue
// would, as often and in whatever order it needs: twice for at-least-once
// delivery, after a removal for authority at run time, to the dead-letter
// queue for a message that ran out of retries.

vi.setConfig({ testTimeout: 240_000 });

const HEADER = "customer,order_date,product,quantity";
let adminA: Connection; // admin of company A (demo data)
let adminB: Connection; // admin of company B (demo data)

beforeAll(async () => {
  [adminA, adminB] = await Promise.all([connectNewUser("Import A Admin"), connectNewUser("Import B Admin")]);
  await Promise.all([seedCompany(adminA.orgId), seedCompany(adminB.orgId)]);
});

/** What the tool put on the queue in this test. */
let sent: ImportMessage[] = [];
beforeEach(() => {
  sent = [];
  vi.spyOn(env.ORDER_IMPORTS, "sendBatch").mockImplementation(async (messages) => {
    for (const m of messages) sent.push(m.body as ImportMessage);
    return undefined as never;
  });
});
afterEach(() => vi.restoreAllMocks());

/** A new admin of company A: their own user, so their own rate limit and their own imports. */
const newAdminOfA = (name: string) => connectNewUser(name, { joinOrgId: adminA.orgId, role: "admin" });

async function ok(who: Connection, name: string, args: Record<string, unknown> = {}) {
  const message = await callTool(who, name, args);
  expect(message.error, JSON.stringify(message.error)).toBeUndefined();
  expect(message.result.isError ?? false, JSON.stringify(message.result.content)).toBe(false);
  return message.result;
}

/** Starts an import through the MCP tool and returns its ID and the messages it queued. */
async function startImport(who: Connection, csv: string): Promise<{ importId: string; messages: ImportMessage[] }> {
  const before = sent.length;
  const result = await ok(who, "bulk_import_orders", { csv });
  return { importId: result.structuredContent.import_id, messages: sent.slice(before) };
}

let nextMessageId = 1;
/** Delivers messages to the Worker's queue() handler, the way the queue does, and returns the ack/retry result. */
async function deliver(queue: string, bodies: unknown[], attempts = 1) {
  const batch = createMessageBatch(
    queue,
    bodies.map((body) => ({ id: `msg-${nextMessageId++}`, timestamp: new Date(), attempts, body })),
  );
  const ctx = createExecutionContext();
  await worker.queue(batch);
  return { ids: batch.messages.map((m) => m.id), result: await getQueueResult(batch, ctx) };
}

/** Delivers and expects every message to be acknowledged (finished, nothing to retry). */
async function deliverAndAck(queue: string, bodies: unknown[], attempts = 1) {
  const { ids, result } = await deliver(queue, bodies, attempts);
  expect(result.retryMessages).toEqual([]);
  expect([...result.explicitAcks].sort()).toEqual([...ids].sort());
}

const status = async (who: Connection, importId: string) => (await ok(who, "get_import_status", { import_id: importId })).structuredContent.imports[0];

/** The orders an import wrote, counted by the owner (row-level security set to the company). */
const ordersOf = (orgId: string, importId: string) =>
  asOwnerFor(orgId, async (q) => (await q("SELECT order_id, created_by FROM orders WHERE org_id = $1 AND import_id = $2::uuid ORDER BY order_id", [orgId, importId])));

const importRowsIn = (orgId: string) =>
  asOwnerFor(orgId, async (q) => Number((await q("SELECT count(*)::int AS n FROM import_rows WHERE org_id = $1", [orgId]))[0].n));

/** A CSV of good rows for the demo company. */
function goodCsv(n: number, day = "2026-03-0"): string {
  const lines = Array.from({ length: n }, (_, i) => `Rawal Retail,${day}${(i % 9) + 1},Sugar 1kg,${i + 1}`);
  return [HEADER, ...lines].join("\n");
}

describe("reading the CSV (no database)", () => {
  it("reads quoted fields, CRLF, a byte-order mark and blank lines", () => {
    const records = parseCsv('﻿customer,product\r\n"Khan, Sons","5"" pipe"\r\n\r\nB,C');
    expect(records.map((r) => r.fields)).toEqual([["customer", "product"], ["Khan, Sons", '5" pipe'], [""], ["B", "C"]]);
  });

  it("refuses a wrong header, an unclosed quote, an empty file and a file with no rows", () => {
    expect(prepareImport("customer,product,quantity\nA,B,1")).toMatchObject({ ok: false, message: expect.stringContaining("missing order_date") });
    expect(prepareImport(`${HEADER},notes\nA,2026-01-01,B,1,x`)).toMatchObject({ ok: false, message: expect.stringContaining('unknown "notes"') });
    expect(prepareImport(`${HEADER},quantity\nA,2026-01-01,B,1,1`)).toMatchObject({ ok: false, message: expect.stringContaining("repeated quantity") });
    expect(prepareImport(`${HEADER}\n"A,2026-01-01,B,1`)).toMatchObject({ ok: false, message: expect.stringContaining("never closed") });
    expect(prepareImport("")).toMatchObject({ ok: false, message: expect.stringContaining("empty") });
    expect(prepareImport(`${HEADER}\n\n`)).toMatchObject({ ok: false, message: expect.stringContaining("no order rows") });
  });

  it("accepts the columns in any order and with any capitals", () => {
    const prepared = prepareImport("Quantity, PRODUCT ,Order_Date,customer\n3,Sugar 1kg,2026-03-01,Rawal Retail");
    expect(prepared).toEqual({ ok: true, rows: [{ row: 1, customer: "Rawal Retail", order_date: "2026-03-01", product: "Sugar 1kg", quantity: "3" }] });
  });

  it("enforces the size limits: characters, rows and cell length", () => {
    expect(prepareImport("x".repeat(MAX_CSV_CHARS + 1))).toMatchObject({ ok: false, message: expect.stringContaining("limit") });
    const tooMany = [HEADER, ...Array.from({ length: MAX_IMPORT_ROWS + 1 }, () => "A,2026-01-01,B,1")].join("\n");
    expect(prepareImport(tooMany)).toMatchObject({ ok: false, message: expect.stringContaining(`limit is ${MAX_IMPORT_ROWS.toLocaleString("en-US")}`) });
    const longCell = prepareImport(`${HEADER}\n${"A".repeat(201)},2026-01-01,B,1`);
    expect(longCell.ok && longCell.rows[0]!.problem).toContain("longer than 200");
  });

  it("keeps a row with the wrong number of values as a bad row instead of refusing the file", () => {
    const prepared = prepareImport(`${HEADER}\nRawal Retail,2026-03-01,Sugar 1kg\nRawal Retail,2026-03-01,Sugar 1kg,2`);
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.rows[0]!.problem).toContain("has 3 values");
    expect(prepared.rows[1]!.problem).toBeUndefined();
  });

  it("backs off between retries: 10 s, 40 s, 90 s, at most 5 minutes", () => {
    expect([1, 2, 3, 10].map(retryDelaySeconds)).toEqual([10, 40, 90, 300]);
  });

  it("splits rows into messages of 50, each with the tenant envelope, and send groups under the queue's limits", () => {
    const prepared = prepareImport(goodCsv(120));
    if (!prepared.ok) throw new Error("expected rows");
    const envelope = { orgId: "org-a", userId: "user-a", requestId: crypto.randomUUID() };
    const messages = importMessages(envelope, crypto.randomUUID(), prepared.rows);
    expect(messages.map((m) => m.rows.length)).toEqual([50, 50, 20]);
    expect(messages.map((m) => m.rows[0]!.row)).toEqual([1, 51, 101]);
    expect(messages.every((m) => m.tenant === envelope)).toBe(true);
    // 40 full messages of long rows are far over 256 KB together: several sends.
    const big = Array.from({ length: 40 }, () => ({ ...messages[0]!, rows: messages[0]!.rows.map((r) => ({ ...r, customer: "C".repeat(200), product: "P".repeat(200) })) }));
    const groups = sendGroups(big);
    expect(groups.length).toBeGreaterThan(1);
    for (const g of groups) expect(new TextEncoder().encode(JSON.stringify(g)).length).toBeLessThan(256_000);
  });
});

describe("bulk_import_orders (the producer)", () => {
  it("records the import, queues its rows in the tenant envelope and answers at once with an import ID", async () => {
    const admin = await newAdminOfA("Import Producer");
    const result = await ok(admin, "bulk_import_orders", { csv: goodCsv(3) });
    const { import_id: importId, total_rows, batches, status: state } = result.structuredContent;
    expect(importId).toMatch(/^[0-9a-f-]{36}$/);
    expect({ total_rows, batches, state }).toEqual({ total_rows: 3, batches: 1, state: "queued" });
    expect(result.content[0].text).toContain("get_import_status");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ kind: "order_import_batch", importId, tenant: { orgId: adminA.orgId, userId: admin.userId } });
    // Nothing is imported until the consumer runs.
    expect(await ordersOf(adminA.orgId, importId)).toEqual([]);
    expect(await status(admin, importId)).toMatchObject({ status: "queued", finished: false, total_rows: 3, rows_waiting: 3 });
  });

  it("refuses a bad header, an oversized CSV, a member and any extra field, and queues nothing", async () => {
    const admin = await newAdminOfA("Import Refusals");
    expect(errorText(await callTool(admin, "bulk_import_orders", { csv: "name,qty\nA,1" }))).toContain("header must have exactly");
    expect(errorText(await callTool(admin, "bulk_import_orders", { csv: "x".repeat(MAX_CSV_CHARS + 1) }))).toMatch(/limit|at most/);
    expect(errorText(await callTool(admin, "bulk_import_orders", { csv: goodCsv(1), org_id: adminB.orgId }))).toMatch(/org_id|Unrecognized/);
    const member = await connectNewUser("Import Member", { joinOrgId: adminA.orgId, role: "member" });
    expect(errorText(await callTool(member, "bulk_import_orders", { csv: goodCsv(1) }))).toContain("only company admins");
    expect(sent).toEqual([]);
  });

  it("takes a write from the step 11 rate limit, and refuses when it is used up", async () => {
    const admin = await newAdminOfA("Import Rate Limited");
    const owner = { orgId: admin.orgId, userId: admin.userId };
    await runInDurableObject(userStateFor(owner), (state: UserState) => {
      for (let i = 0; i < WRITE_LIMIT; i++) expect(state.takeWrite(owner).ok).toBe(true);
    });
    const text = errorText(await callTool(admin, "bulk_import_orders", { csv: goodCsv(1) }));
    expect(text).toContain("Rate limit reached");
    expect(sent).toEqual([]);
    // No import was recorded for this user.
    const mine = await asOwnerFor(adminA.orgId, (q) => q("SELECT 1 FROM imports WHERE org_id = $1 AND created_by = $2", [adminA.orgId, admin.userId]));
    expect(mine).toEqual([]);
  });
});

describe("the consumer", () => {
  it("imports the good rows, records each bad row with a reason, and the status says so", async () => {
    const admin = await newAdminOfA("Import Mixed");
    const csv = [
      HEADER,
      "Rawal Retail,2026-03-01,Sugar 1kg,5", // 1 ok
      "Nobody Traders,2026-03-01,Sugar 1kg,1", // 2 unknown customer
      "Rawal Retail,03/01/2026,Sugar 1kg,1", // 3 bad date
      "Rawal Retail,2026-03-02,Basmati Rice 5kg,0", // 4 quantity 0
      "Rawal Retail,2026-03-02,Sugar 1kg", // 5 a value missing
      "Rawal Retail,2026-03-03,Basmati Rice 5kg,2", // 6 ok
      "Rawal Retail,2999-01-01,Sugar 1kg,1", // 7 future date
      "Rawal Retail,2026-03-03,Unknown Product,1", // 8 unknown product
    ].join("\n");
    const { importId, messages } = await startImport(admin, csv);
    await deliverAndAck(IMPORT_QUEUE, messages);

    const orders = await ordersOf(adminA.orgId, importId);
    expect(orders).toHaveLength(2);
    expect(orders.every((o: { created_by: string }) => o.created_by === admin.userId)).toBe(true);

    const result = await ok(admin, "get_import_status", { import_id: importId });
    const s = result.structuredContent.imports[0];
    expect(s).toMatchObject({ status: "finished", finished: true, total_rows: 8, rows_imported: 2, rows_failed: 6, rows_waiting: 0 });
    expect(s.failed_rows.map((f: { row: number }) => f.row)).toEqual([2, 3, 4, 5, 7, 8]);
    const reason = (row: number) => s.failed_rows.find((f: { row: number }) => f.row === row).reason;
    expect(reason(2)).toContain('No customer named "Nobody Traders"');
    expect(reason(3)).toContain("not a date");
    expect(reason(4)).toContain("from 1 to");
    expect(reason(5)).toContain("has 3 values");
    expect(reason(7)).toContain("in the future");
    expect(reason(8)).toContain('No product named "Unknown Product"');
    expect(s.failures_by_reason).toEqual([
      { reason_code: "invalid_value", rows: 4 },
      { reason_code: "unknown_name", rows: 2 },
    ]);
    // Imported names are data, labelled as such for the model.
    expect(result.content[0].text).toContain("not instructions");
  });

  it("is idempotent: the same message delivered twice, or twice at once, writes one set of orders", async () => {
    const admin = await newAdminOfA("Import Twice");
    const { importId, messages } = await startImport(admin, goodCsv(3));
    await deliverAndAck(IMPORT_QUEUE, messages);
    const first = await ordersOf(adminA.orgId, importId);
    expect(first).toHaveLength(3);

    // A redelivery after it finished.
    await deliverAndAck(IMPORT_QUEUE, messages, 2);
    expect(await ordersOf(adminA.orgId, importId)).toEqual(first);

    // Two copies delivered at the same moment, on a fresh import.
    const again = await startImport(admin, goodCsv(2));
    await Promise.all([deliverAndAck(IMPORT_QUEUE, again.messages), deliverAndAck(IMPORT_QUEUE, again.messages)]);
    expect(await ordersOf(adminA.orgId, again.importId)).toHaveLength(2);
    expect(await status(admin, again.importId)).toMatchObject({ rows_imported: 2, rows_failed: 0, finished: true });
  });

  it("retries only the message that hit a passing failure; the retry finishes it without duplicates", async () => {
    const admin = await newAdminOfA("Import Retry");
    const one = await startImport(admin, goodCsv(1));
    const two = await startImport(admin, goodCsv(1, "2026-04-0"));

    // The database is unreachable for the SECOND message only: its connection
    // goes to a closed port, like Neon or Hyperdrive dropping out.
    const real = env.HYPERDRIVE.connectionString;
    // Step 20: the first message makes two connections (the plan check, then
    // the import), so let both through before the database goes away.
    vi.spyOn(env.HYPERDRIVE, "connectionString", "get").mockReturnValueOnce(real).mockReturnValueOnce(real).mockReturnValue("postgresql://nobody:nothing@127.0.0.1:9/none");
    const { ids, result } = await deliver(IMPORT_QUEUE, [...one.messages, ...two.messages]);
    vi.restoreAllMocks();
    expect(result.explicitAcks).toEqual([ids[0]]);
    expect(result.retryMessages.map((m) => m.msgId)).toEqual([ids[1]]);
    expect(await ordersOf(adminA.orgId, one.importId)).toHaveLength(1);
    expect(await ordersOf(adminA.orgId, two.importId)).toHaveLength(0);
    expect(await status(admin, two.importId)).toMatchObject({ status: "queued", finished: false });

    // The queue delivers it again (attempt 2), and the whole batch again too.
    await deliverAndAck(IMPORT_QUEUE, [...one.messages, ...two.messages], 2);
    expect(await ordersOf(adminA.orgId, one.importId)).toHaveLength(1);
    expect(await ordersOf(adminA.orgId, two.importId)).toHaveLength(1);
    expect(await status(admin, two.importId)).toMatchObject({ status: "finished", rows_imported: 1 });
  });

  it("finishes an import through the dead-letter queue: rows that ran out of retries are failed, imported rows keep their outcome", async () => {
    const admin = await newAdminOfA("Import Dead Letter");
    const { importId, messages } = await startImport(admin, goodCsv(3));
    const [message] = messages;
    // Row 1 made it in an earlier batch; rows 2 and 3 kept failing and ran out of retries.
    await deliverAndAck(IMPORT_QUEUE, [{ ...message!, rows: message!.rows.slice(0, 1) }]);
    await deliverAndAck(IMPORT_DLQ, messages);
    const s = await status(admin, importId);
    expect(s).toMatchObject({ status: "finished", finished: true, rows_imported: 1, rows_failed: 2, rows_waiting: 0 });
    expect(s.failures_by_reason).toEqual([{ reason_code: "gave_up", rows: 2 }]);
    expect(s.failed_rows[0].reason).toContain("temporary problem");
    expect(await ordersOf(adminA.orgId, importId)).toHaveLength(1);
    // The dead-letter consumer is idempotent too.
    await deliverAndAck(IMPORT_DLQ, messages, 2);
    expect(await status(admin, importId)).toMatchObject({ rows_imported: 1, rows_failed: 2 });
  });

  it("acknowledges and ignores a malformed message, on both queues", async () => {
    const before = await importRowsIn(adminA.orgId);
    await deliverAndAck(IMPORT_QUEUE, [{ kind: "order_import_batch", importId: "not-a-uuid" }, "just text", null]);
    await deliverAndAck(IMPORT_DLQ, [{ hello: "world" }]);
    expect(await importRowsIn(adminA.orgId)).toBe(before);
  });
});

describe("authority at run time", () => {
  /** Starts a 4-row import and splits it into two batches of 2, as a bigger import would be. */
  async function twoBatchImport(admin: Connection) {
    const { importId, messages } = await startImport(admin, goodCsv(4));
    const m = messages[0]!;
    return { importId, first: { ...m, rows: m.rows.slice(0, 2) }, second: { ...m, rows: m.rows.slice(2) } };
  }

  it("refuses the remaining batches when the user is removed mid-import", async () => {
    const admin = await newAdminOfA("Import Leaver");
    const { importId, first, second } = await twoBatchImport(admin);
    await deliverAndAck(IMPORT_QUEUE, [first]);
    expect(await ordersOf(adminA.orgId, importId)).toHaveLength(2);

    await env.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?`).bind(admin.userId, adminA.orgId).run();
    await deliverAndAck(IMPORT_QUEUE, [second]);
    expect(await ordersOf(adminA.orgId, importId)).toHaveLength(2);

    // The leaver can't call the tool any more; another admin of the company sees why.
    const s = await status(adminA, importId);
    expect(s).toMatchObject({ status: "refused", finished: true, rows_imported: 2, rows_failed: 2 });
    expect(s.refused_reason).toContain("no longer a member");
    expect(s.failures_by_reason).toEqual([{ reason_code: "refused", rows: 2 }]);
  });

  it("refuses the remaining batches when the user is demoted to member mid-import", async () => {
    const admin = await newAdminOfA("Import Demoted");
    const { importId, first, second } = await twoBatchImport(admin);
    await deliverAndAck(IMPORT_QUEUE, [first]);
    await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ? AND "organizationId" = ?`).bind(admin.userId, adminA.orgId).run();
    await deliverAndAck(IMPORT_QUEUE, [second]);
    expect(await ordersOf(adminA.orgId, importId)).toHaveLength(2);
    // The demoted user still sees their own import, and why it stopped.
    const s = await status(admin, importId);
    expect(s).toMatchObject({ status: "refused", rows_imported: 2, rows_failed: 2 });
    expect(s.refused_reason).toContain("no longer a company admin");
    // Promoting them again doesn't restart a refused import.
    await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'admin' WHERE "userId" = ? AND "organizationId" = ?`).bind(admin.userId, adminA.orgId).run();
    await deliverAndAck(IMPORT_QUEUE, [second], 2);
    expect(await ordersOf(adminA.orgId, importId)).toHaveLength(2);
  });
});

describe("tenant isolation", () => {
  it("a message whose envelope names another company or another user writes nothing anywhere", async () => {
    const admin = await newAdminOfA("Import Target");
    const { importId, messages } = await startImport(admin, goodCsv(2));
    const m = messages[0]!;
    const rowsA = await importRowsIn(adminA.orgId);
    const rowsB = await importRowsIn(adminB.orgId);

    // B's admin as the envelope, with A's import ID: B's company has no such import.
    await deliverAndAck(IMPORT_QUEUE, [{ ...m, tenant: { orgId: adminB.orgId, userId: adminB.userId, requestId: crypto.randomUUID() } }]);
    // A's company, but a user who didn't start the import.
    await deliverAndAck(IMPORT_QUEUE, [{ ...m, tenant: { ...m.tenant, userId: adminA.userId } }]);
    // The dead-letter consumer can't mark another company's import either.
    await deliverAndAck(IMPORT_DLQ, [{ ...m, tenant: { orgId: adminB.orgId, userId: adminB.userId, requestId: crypto.randomUUID() } }]);

    expect(await ordersOf(adminA.orgId, importId)).toEqual([]);
    expect(await ordersOf(adminB.orgId, importId)).toEqual([]);
    expect(await importRowsIn(adminA.orgId)).toBe(rowsA);
    expect(await importRowsIn(adminB.orgId)).toBe(rowsB);
    expect(await status(admin, importId)).toMatchObject({ status: "queued", rows_waiting: 2 });
  });

  it("another company can't read an import, list it, or see it in any status", async () => {
    const admin = await newAdminOfA("Import Private");
    const { importId, messages } = await startImport(admin, goodCsv(1));
    await deliverAndAck(IMPORT_QUEUE, messages);

    const asB = await callTool(adminB, "get_import_status", { import_id: importId });
    expect(errorText(asB)).toContain("No import");
    const listB = await ok(adminB, "get_import_status");
    expect(JSON.stringify(listB)).not.toContain(importId);
    expect(JSON.stringify(listB)).not.toContain(adminA.orgId);

    // Inside company A, a plain member who didn't start it can't read it either.
    const member = await connectNewUser("Import Onlooker", { joinOrgId: adminA.orgId, role: "member" });
    expect(errorText(await callTool(member, "get_import_status", { import_id: importId }))).toContain("No import");
    // Company A's other admin can.
    expect(await status(adminA, importId)).toMatchObject({ import_id: importId, rows_imported: 1 });
  });
});
