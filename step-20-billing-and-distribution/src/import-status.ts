import type { Db } from "./db";
import type { ReasonCode } from "./imports";

// get_import_status: what happened to an import, read from Neon. Progress is
// counted from import_rows, so it is always the rows' own truth. The caller
// runs this inside forTenant, so row-level security limits every query to
// the caller's company; the org_id filters say the same thing explicitly.

/** At most this many failed rows are listed one by one; the rest are counted by reason. */
export const MAX_LISTED_FAILURES = 20;
/** Without an import ID, the tool lists this many recent imports. */
export const RECENT_IMPORTS = 5;

export type ImportState = "queued" | "running" | "finished" | "refused";

export interface ImportSummary {
  import_id: string;
  status: ImportState;
  finished: boolean;
  started_at: string;
  total_rows: number;
  rows_imported: number;
  rows_failed: number;
  rows_waiting: number;
  refused_reason: string | null;
}

export interface ImportDetail extends ImportSummary {
  failures_by_reason: Array<{ reason_code: ReasonCode; rows: number }>;
  failed_rows: Array<{ row: number; reason_code: ReasonCode; reason: string }>;
  more_failed_rows: number;
}

type SummaryRow = Omit<ImportSummary, "status" | "finished" | "rows_waiting">;

function summarise(r: SummaryRow): ImportSummary {
  const waiting = Math.max(0, r.total_rows - r.rows_imported - r.rows_failed);
  const status: ImportState = r.refused_reason ? "refused" : waiting === 0 ? "finished" : r.rows_imported + r.rows_failed > 0 ? "running" : "queued";
  // A refused import is finished once every row has an outcome.
  return { ...r, status, finished: waiting === 0, rows_waiting: waiting };
}

/**
 * Who may see an import: the user who started it, or any admin of the
 * company. Only admins can start imports, so a member sees only the imports
 * they started while they were an admin.
 */
const VISIBLE = "i.org_id = $1 AND (i.created_by = $2 OR $3::boolean)";

const SUMMARY_SQL = `
  SELECT i.import_id::text AS import_id,
         to_char(i.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS started_at,
         i.total_rows,
         count(r.row_number) FILTER (WHERE r.status = 'imported')::int AS rows_imported,
         count(r.row_number) FILTER (WHERE r.status = 'failed')::int AS rows_failed,
         i.refused_reason
    FROM imports i
    LEFT JOIN import_rows r ON r.org_id = i.org_id AND r.import_id = i.import_id`;

export interface Viewer {
  orgId: string;
  userId: string;
  isAdmin: boolean;
}

/** The caller's most recent imports, newest first. */
export async function recentImports(db: Db, who: Viewer): Promise<ImportSummary[]> {
  const rows = await db.query<SummaryRow>(
    `${SUMMARY_SQL}
     WHERE ${VISIBLE}
     GROUP BY i.org_id, i.import_id
     ORDER BY i.created_at DESC
     LIMIT ${RECENT_IMPORTS}`,
    [who.orgId, who.userId, who.isAdmin],
  );
  return rows.map(summarise);
}

/** One import with its failures, or null if the caller can't see it (or it doesn't exist). */
export async function importDetail(db: Db, who: Viewer, importId: string): Promise<ImportDetail | null> {
  const [row] = await db.query<SummaryRow>(
    `${SUMMARY_SQL}
     WHERE ${VISIBLE} AND i.import_id = $4::uuid
     GROUP BY i.org_id, i.import_id`,
    [who.orgId, who.userId, who.isAdmin, importId],
  );
  if (!row) return null;
  const byReason = await db.query<{ reason_code: ReasonCode; rows: number }>(
    `SELECT reason_code, count(*)::int AS rows FROM import_rows
      WHERE org_id = $1 AND import_id = $2::uuid AND status = 'failed'
      GROUP BY reason_code ORDER BY count(*) DESC, reason_code`,
    [who.orgId, importId],
  );
  const failed = await db.query<{ row: number; reason_code: ReasonCode; reason: string }>(
    `SELECT row_number AS row, reason_code, coalesce(reason, '') AS reason FROM import_rows
      WHERE org_id = $1 AND import_id = $2::uuid AND status = 'failed'
      ORDER BY row_number LIMIT ${MAX_LISTED_FAILURES}`,
    [who.orgId, importId],
  );
  const summary = summarise(row);
  return { ...summary, failures_by_reason: byReason, failed_rows: failed, more_failed_rows: Math.max(0, summary.rows_failed - failed.length) };
}
