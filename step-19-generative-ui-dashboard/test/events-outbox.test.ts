import { env } from "cloudflare:workers";
import { Client } from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { createOrder } from "../src/create-order";
import { forTenant } from "../src/db";
import { OrderCreatedData, recentEvents, ThresholdReachedData } from "../src/events";
import { seedCompany } from "./helpers/mcp";
import { asOwner, asOwnerFor } from "./helpers/owner";

// STEP 15, stages 1 to 3: the events outbox (db/migrations/0018) under
// row-level security, and the events createOrder() writes into it IN THE SAME
// TRANSACTION as the order. Everything runs as the connector role through the
// HYPERDRIVE binding, the way the Worker reaches Neon.

const A = `org_evt_a_${crypto.randomUUID().slice(0, 8)}`;
const B = `org_evt_b_${crypto.randomUUID().slice(0, 8)}`;
const T = `org_evt_t_${crypto.randomUUID().slice(0, 8)}`;
const scope = (orgId: string) => ({ orgId, database: "HYPERDRIVE" as const });
const codeOf = (p: Promise<unknown>) => p.then(() => undefined, (e: { code?: string }) => e.code);
const today = () => new Date().toISOString().slice(0, 10);
const order = (orgId: string, customer = "Indus Grocers", quantity = 1, orderDate = today()) =>
  forTenant(scope(orgId), (db) => createOrder(db, orgId, "user-evt", { customer, orderDate, items: [{ product: "Sugar 1kg", quantity }] }));
const eventsOf = (orgId: string) => forTenant(scope(orgId), (db) => recentEvents(db, orgId, 50), { readOnly: true });

beforeAll(async () => {
  await Promise.all([seedCompany(A), seedCompany(B), seedCompany(T)]);
});

describe("the outbox table, from the catalog", () => {
  it("has row-level security forced, one policy on app.tenant_id in USING and WITH CHECK", async () => {
    const [t] = await asOwner(`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'public.event_outbox'::regclass`);
    expect(t).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    const policies = await asOwner(`SELECT qual, with_check FROM pg_policies WHERE schemaname = 'public' AND tablename = 'event_outbox'`);
    expect(policies).toEqual([
      { qual: "(org_id = current_setting('app.tenant_id'::text, true))", with_check: "(org_id = current_setting('app.tenant_id'::text, true))" },
    ]);
  });

  it("lets the connector role read and add events, update only published_at, and never delete or truncate", async () => {
    const [r] = await asOwner(
      `SELECT has_table_privilege('stockroom_app', 'public.event_outbox', 'SELECT') AS s,
              has_table_privilege('stockroom_app', 'public.event_outbox', 'INSERT') AS i,
              has_table_privilege('stockroom_app', 'public.event_outbox', 'DELETE') AS d,
              has_table_privilege('stockroom_app', 'public.event_outbox', 'TRUNCATE') AS tr,
              has_column_privilege('stockroom_app', 'public.event_outbox', 'published_at', 'UPDATE') AS u_published,
              has_column_privilege('stockroom_app', 'public.event_outbox', 'payload', 'UPDATE') AS u_payload,
              has_column_privilege('stockroom_app', 'public.event_outbox', 'org_id', 'UPDATE') AS u_org`,
    );
    expect(r).toEqual({ s: true, i: true, d: false, tr: false, u_published: true, u_payload: false, u_org: false });
  });
});

describe("createOrder writes its events in the order's own transaction", () => {
  it("writes one order.created with the order's number, the tenant envelope, a unique ID and no personal data", async () => {
    const created = await order(A);
    const events = (await eventsOf(A)).filter((e) => e.type === "order.created" && e.payload.order_id === created.order_id);
    expect(events).toHaveLength(1);
    const e = events[0]!;
    expect(e.event_id).toMatch(/^evt_[0-9A-Z]{20}$/);
    expect(e.published_at).toBeNull();
    expect(e.payload).toEqual({ orgId: A, order_id: created.order_id, order_date: created.order_date, customer: "Indus Grocers", total: created.total, currency: "PKR", line_count: 1 });
    expect(OrderCreatedData.safeParse(e.payload).success).toBe(true);
    // No personal data: none of the customer's other fields appear anywhere in it.
    const [c] = await asOwnerFor(A, (q) => q("SELECT email, city FROM customers WHERE org_id = $1 AND name = 'Indus Grocers'", [A]));
    const text = JSON.stringify(e.payload).toLowerCase();
    for (const value of Object.values(c as Record<string, string>)) if (value) expect(text).not.toContain(String(value).toLowerCase());
    for (const key of ["email", "phone", "address", "city", "notes", "created_by", "userId"]) expect(Object.keys(e.payload)).not.toContain(key);
  });

  it("gives every event its own ID", async () => {
    await order(A);
    await order(A);
    const ids = (await eventsOf(A)).map((e) => e.event_id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("writes no event for an order that rolls back", async () => {
    const before = (await eventsOf(A)).length;
    let orderId = "";
    const failed = await forTenant(scope(A), async (db) => {
      const o = await createOrder(db, A, "user-evt", { customer: "Indus Grocers", orderDate: today(), items: [{ product: "Sugar 1kg", quantity: 1 }] });
      orderId = o.order_id;
      throw new Error("something after the order failed");
    }).catch((e: Error) => e);
    expect(failed).toBeInstanceOf(Error);
    expect(orderId).toMatch(/^SO-/);
    const after = await eventsOf(A);
    expect(after.length).toBe(before);
    expect(after.some((e) => e.payload.order_id === orderId)).toBe(false);
    const [{ n }] = (await asOwnerFor(A, (q) => q("SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND order_id = $2", [A, orderId]))) as [{ n: number }];
    expect(n).toBe(0);
  });
});

describe("the outbox under row-level security, as the connector role", () => {
  it("never shows company B company A's events, and B's read is the same as for an unknown company", async () => {
    await order(A);
    expect((await eventsOf(A)).length).toBeGreaterThan(0);
    const asB = await forTenant(scope(B), (db) => db.query("SELECT event_id FROM event_outbox WHERE org_id = $1", [A]), { readOnly: true });
    const asNobody = await forTenant(scope("org_nobody_x"), (db) => db.query("SELECT event_id FROM event_outbox WHERE org_id = $1", [A]), { readOnly: true });
    expect(asB).toEqual([]);
    expect(asNobody).toEqual([]);
  });

  it("refuses an event written for another company, a changed payload, a delete and a truncate", async () => {
    const ins = forTenant(scope(B), (db) =>
      db.query(`INSERT INTO event_outbox (org_id, event_id, type, payload) VALUES ($1, 'evt_AAAAAAAAAAAAAAAAAAAA', 'order.created', '{}'::jsonb)`, [A]),
    );
    expect(await codeOf(ins)).toBe("42501");
    expect(await codeOf(forTenant(scope(A), (db) => db.query(`UPDATE event_outbox SET payload = '{}'::jsonb WHERE org_id = $1`, [A])))).toBe("42501");
    expect(await codeOf(forTenant(scope(A), (db) => db.query(`DELETE FROM event_outbox WHERE org_id = $1`, [A])))).toBe("42501");
    expect(await codeOf(forTenant(scope(A), (db) => db.query(`TRUNCATE event_outbox`)))).toBe("42501");
  });

  it("shows nothing on a connection with no company set", async () => {
    const client = new Client({ connectionString: env.HYPERDRIVE.connectionString });
    client.on("error", () => {});
    await client.connect();
    try {
      expect((await client.query("SELECT count(*)::int AS n FROM event_outbox")).rows[0].n).toBe(0);
    } finally {
      await client.end();
    }
  });
});

describe("sales.threshold_reached", () => {
  const month = today().slice(0, 7);
  const monthTotal = async (orgId: string) => {
    const [r] = await asOwnerFor(orgId, (q) =>
      q(`SELECT coalesce(sum(i.quantity * i.unit_price), 0)::numeric(14,2)::text AS t FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
          WHERE o.org_id = $1 AND to_char(o.order_date, 'YYYY-MM') = $2`, [orgId, month]),
    );
    return Number((r as { t: string }).t);
  };
  const setThreshold = (orgId: string, value: number) =>
    forTenant(scope(orgId), (db) =>
      db.query(
        `INSERT INTO company_settings (org_id, monthly_sales_threshold, updated_by) VALUES ($1, $2::numeric, 'admin')
         ON CONFLICT (org_id) DO UPDATE SET monthly_sales_threshold = $2::numeric`,
        [orgId, value.toFixed(2)],
      ),
    );
  const thresholdEvents = async (orgId: string) => (await eventsOf(orgId)).filter((e) => e.type === "sales.threshold_reached");

  it("fires once when an order crosses the month's threshold, and never again for the same threshold", async () => {
    const threshold = (await monthTotal(T)) + 1;
    await setThreshold(T, threshold);
    expect(await thresholdEvents(T)).toHaveLength(0);
    const crossing = await order(T); // Sugar 1kg costs more than 1 rupee
    const fired = await thresholdEvents(T);
    expect(fired).toHaveLength(1);
    expect(fired[0]!.payload).toEqual({ orgId: T, month, total: expect.any(String), threshold: threshold.toFixed(2), currency: "PKR", order_id: crossing.order_id });
    expect(ThresholdReachedData.safeParse(fired[0]!.payload).success).toBe(true);
    // More orders the same month: already above, so nothing more.
    await order(T);
    await setThreshold(T, threshold); // the same threshold again
    await order(T);
    expect(await thresholdEvents(T)).toHaveLength(1);
  });

  it("does not fire for an order that stays below the threshold, and fires once more for a higher threshold", async () => {
    const total = await monthTotal(T);
    await setThreshold(T, total + 1_000_000);
    await order(T);
    expect(await thresholdEvents(T)).toHaveLength(1);
    const higher = (await monthTotal(T)) + 1;
    await setThreshold(T, higher);
    await order(T);
    const fired = await thresholdEvents(T);
    expect(fired).toHaveLength(2);
    expect(fired.map((e) => e.payload.threshold)).toContain(higher.toFixed(2));
  });

  it("never fires for a company with no threshold set", async () => {
    await order(B);
    expect(await thresholdEvents(B)).toHaveLength(0);
  });
});
