import type { McpServer } from "@modelcontextprotocol/server";
import { auditResultOf, recordAudit } from "./audit";
import { meterCall } from "./billing";
import { scopeForRead, scopeForTool } from "./scopes";
import type { TenantContext } from "./tenant";

/**
 * Step 16: one place that adds the per-tool guards to EVERY tool, resource and
 * prompt this request's server registers, including the ones registered by
 * registerAppTool (widgets), skills, resources and prompts in other modules.
 * Doing it here, instead of in each registration, means a tool added later
 * can't be forgotten:
 *
 *   - the OAuth scope it needs (src/scopes.ts): read for read-only tools,
 *     resources and prompts, write for every other tool, checked by the SDK
 *     before the tool runs (403 insufficient_scope);
 *   - the audit record of the call (src/audit.ts): who, which tool, the
 *     result and the request ID, written after the tool answered;
 *   - step 20: the PLAN CHECK (src/billing.ts meterCall): before the tool
 *     runs, the company's usage this month is checked against its plan in
 *     its UsageMeter Durable Object and the call is counted. A call past the
 *     limit gets a recoverable error and the tool never runs.
 *
 * A registration may still set its own scopeChallenge; this only fills it in.
 */
export function installGuards(server: McpServer, tenant: TenantContext): void {
  // `any` because these wrap the SDK's overloaded generic signatures; the
  // wrappers pass every argument through unchanged apart from the config.
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const s = server as any;
  const registerTool = server.registerTool.bind(server) as (...args: any[]) => any;
  s.registerTool = (name: string, config: any, cb: any) =>
    registerTool(name, { ...config, scopeChallenge: config.scopeChallenge ?? scopeForTool(config.annotations) }, audited(name, cb));

  // The callback, plus one audit row and (step 17) one structured log line per
  // call. A thrown error is recorded and re-thrown unchanged, so the client
  // sees exactly what it saw before.
  const audited =
    (tool: string, cb: (...args: any[]) => any) =>
    async (...args: any[]) => {
      const started = Date.now();
      // Step 20: the plan check comes first, on EVERY tool call.
      const refused = await meterCall(tenant, tool);
      if (refused) {
        recordAudit(tenant, { actor: tenant.userId, tool, result: "error" });
        logToolCall(toolCallLine(tenant, tool, Date.now() - started, { error: "usage_limit" }));
        return refused;
      }
      try {
        const result = await cb(...args);
        const outcome = auditResultOf(result);
        recordAudit(tenant, { actor: tenant.userId, tool, result: outcome });
        logToolCall(toolCallLine(tenant, tool, Date.now() - started, outcome === "error" ? { error: "tool_error" } : { outcome }));
        return result;
      } catch (err) {
        recordAudit(tenant, { actor: tenant.userId, tool, result: "error" });
        logToolCall(toolCallLine(tenant, tool, Date.now() - started, { error: errorType(err) }));
        throw err;
      }
    };

  const registerResource = server.registerResource.bind(server) as (...args: any[]) => any;
  s.registerResource = (name: string, uri: any, config: any, cb: any) =>
    registerResource(name, uri, { ...config, scopeChallenge: config.scopeChallenge ?? scopeForRead }, cb);

  const registerPrompt = server.registerPrompt.bind(server) as (...args: any[]) => any;
  s.registerPrompt = (name: string, config: any, cb: any) => registerPrompt(name, { ...config, scopeChallenge: config.scopeChallenge ?? scopeForRead }, cb);
  /* eslint-enable @typescript-eslint/no-explicit-any */
}

// --- Step 17: the structured tool-call log ------------------------------------
//
// ONE JSON line per tool call, written to console.log, which Workers Logs
// stores and indexes field by field (wrangler.jsonc observability.logs), so
// you can filter by tool, company, outcome or request ID (OBSERVABILITY.md).
//
// Built from an allow-list: only the fields below, and every value is an ID,
// a tool name, a number or a fixed label. The tool's ARGUMENTS and RESULT
// are never passed in, so a name, an email, a CSV, a webhook secret or a
// token can't reach the log. The user and company are opaque IDs from the
// verified token, the same ones the audit log keeps.

export interface ToolCallLine {
  readonly event: "tool_call";
  readonly tool: string;
  readonly userId: string;
  readonly orgId: string;
  readonly requestId: string;
  readonly durationMs: number;
  /** ok, or input_required (a confirmation was asked for). Absent on an error. */
  readonly outcome: "ok" | "input_required" | "error";
  /** The error's TYPE only (tool_error for an isError result, else the class name). */
  readonly errorType?: string;
}

/** A short, safe label for a thrown error: its class name, never its message. */
export function errorType(err: unknown): string {
  if (err instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(err.name)) return err.name;
  return "unknown";
}

/** The log line for one call. Takes the tenant, never the call's arguments. */
export function toolCallLine(
  tenant: Pick<TenantContext, "orgId" | "userId" | "requestId">,
  tool: string,
  durationMs: number,
  result: { outcome: "ok" | "input_required" } | { error: string },
): ToolCallLine {
  return {
    event: "tool_call",
    tool,
    userId: tenant.userId,
    orgId: tenant.orgId,
    requestId: tenant.requestId,
    durationMs: Math.max(0, Math.round(durationMs)),
    ...("error" in result ? { outcome: "error" as const, errorType: result.error } : { outcome: result.outcome }),
  };
}

/** Writes the line. An object, so a test can capture what would be logged. */
export const toolLog = {
  write(line: ToolCallLine): void {
    console.log(JSON.stringify(line));
  },
};

function logToolCall(line: ToolCallLine): void {
  try {
    toolLog.write(line);
  } catch {
    // Logging must never fail the user's call.
  }
}
