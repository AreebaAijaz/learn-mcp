// The Worker's bindings (env.SETTINGS). createMcpHandler doesn't pass env to the
// server factory, and this import reads the same bindings without holding data.
import { env } from "cloudflare:workers";
import { z } from "zod";
import { forTenant } from "./db";
import { tenantKey, type TenantContext } from "./tenant";

/**
 * Per-company settings (book lesson 19.11): stored in Neon (company_settings,
 * db/migrations/0009) under row-level security, in the company's own tenant
 * database, and cached in Workers KV under tenantKey(ctx, "settings"), which
 * is "org:<orgId>:settings". The company always comes from `ctx`.
 *
 * The cache: a read tries KV first, then Neon, and writes what it found back
 * to KV for CACHE_TTL_SECONDS. An update writes Neon, then DELETES the key, so
 * the next read reloads it. KV is eventually consistent, so another location
 * may serve the old value for up to about a minute, and a read racing an
 * update can put the old value back until the TTL ends. That is acceptable
 * for these settings; nothing that moves money may be read from this cache.
 */

const CACHE_TTL_SECONDS = 300;

export const Settings = z
  .object({
    currency: z.string().regex(/^[A-Z]{3}$/).describe("ISO 4217 currency code, e.g. PKR."),
    fiscal_year_start: z.number().int().min(1).max(12).describe("The month the fiscal year starts, 1 (January) to 12 (December)."),
    sales_threshold: z
      .string()
      .regex(/^\d{1,12}\.\d{2}$/)
      .describe("Orders worth at least this much count as large orders, as text with two decimals; 0.00 means none do."),
    updated_at: z.string().nullable().describe("When an admin last changed them (ISO 8601 UTC), or null if never."),
  })
  .strict();
export type Settings = z.infer<typeof Settings>;

/** What a company starts with, until an admin changes something. */
export const DEFAULT_SETTINGS: Settings = { currency: "PKR", fiscal_year_start: 7, sales_threshold: "0.00", updated_at: null };

export interface SettingsPatch {
  currency?: string | undefined;
  fiscal_year_start?: number | undefined;
  sales_threshold?: number | undefined;
}

const SELECT_SQL = `
  SELECT currency, fiscal_year_start, sales_threshold::text AS sales_threshold,
         to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at
    FROM public.company_settings
   WHERE org_id = $1`;

/** The caller's company's settings, and where they came from. */
export async function getCompanySettings(ctx: TenantContext): Promise<{ settings: Settings; cached: boolean }> {
  const key = tenantKey(ctx, "settings");
  const hit = await env.SETTINGS.get(key, "json");
  if (hit !== null) {
    // A cache entry that doesn't parse is ignored, never trusted.
    const parsed = Settings.safeParse(hit);
    if (parsed.success) return { settings: parsed.data, cached: true };
  }
  const rows = await forTenant(ctx, (db) => db.query<Settings>(SELECT_SQL, [ctx.orgId]), { readOnly: true });
  const settings = rows[0] ? Settings.parse(rows[0]) : DEFAULT_SETTINGS;
  await env.SETTINGS.put(key, JSON.stringify(settings), { expirationTtl: CACHE_TTL_SECONDS });
  return { settings, cached: false };
}

/**
 * Changes the caller's company's settings. The caller has already checked the
 * admin role; this only writes. Fields left out keep their current value.
 */
export async function updateCompanySettings(ctx: TenantContext, patch: SettingsPatch): Promise<Settings> {
  const rows = await forTenant(ctx, (db) =>
    db.query<Settings>(
      `INSERT INTO public.company_settings AS s (org_id, currency, fiscal_year_start, sales_threshold, updated_by)
       VALUES ($1, COALESCE($2, 'PKR'), COALESCE($3::smallint, 7), COALESCE($4::numeric, 0), $5)
       ON CONFLICT (org_id) DO UPDATE SET
         currency          = COALESCE($2, s.currency),
         fiscal_year_start = COALESCE($3::smallint, s.fiscal_year_start),
         sales_threshold   = COALESCE($4::numeric, s.sales_threshold),
         updated_by        = $5,
         updated_at        = now()
       RETURNING currency, fiscal_year_start, sales_threshold::text AS sales_threshold,
                 to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at`,
      [ctx.orgId, patch.currency ?? null, patch.fiscal_year_start ?? null, patch.sales_threshold ?? null, ctx.userId],
    ),
  );
  // Clear the cache only after the write committed, so the next read reloads it.
  await env.SETTINGS.delete(tenantKey(ctx, "settings"));
  return Settings.parse(rows[0]);
}
