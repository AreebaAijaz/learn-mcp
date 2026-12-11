import type { McpServer } from "@modelcontextprotocol/server";
import { auditResultOf, recordAudit } from "./audit";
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
 *     result and the request ID, written after the tool answered.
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

  // The callback, plus one audit row per call. A thrown error is recorded and
  // re-thrown unchanged, so the client sees exactly what it saw before.
  const audited =
    (tool: string, cb: (...args: any[]) => any) =>
    async (...args: any[]) => {
      try {
        const result = await cb(...args);
        recordAudit(tenant, { actor: tenant.userId, tool, result: auditResultOf(result) });
        return result;
      } catch (err) {
        recordAudit(tenant, { actor: tenant.userId, tool, result: "error" });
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
