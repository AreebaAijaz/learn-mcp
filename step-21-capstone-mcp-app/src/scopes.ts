import { requireScopes, type ScopeChallengeHandler, type ToolAnnotations } from "@modelcontextprotocol/server";

/**
 * Step 16: OAuth scopes, least privilege per tool.
 *
 * A scope is what the APP was allowed when the user consented. It is checked
 * by the SDK before a tool runs (requireScopes, 403 insufficient_scope). What
 * the PERSON may do is a separate, independent guard: the role re-read from D1
 * on every request, and row-level security in Neon. Two guards for every rule
 * that matters (SECURITY.md, section 5).
 */
export const SCOPES = {
  /** Read the company's data: every read-only tool, every resource and prompt. */
  read: "stockroom:read",
  /** Change the company's data: every tool that is not read-only. */
  write: "stockroom:write",
} as const;

/** What Better Auth may issue, and gives a client that asks for no scope. */
export const ISSUED_SCOPES = ["openid", "profile", "email", "offline_access", SCOPES.read, SCOPES.write];

/** The scopes this resource publishes in scopes_supported and its 401 challenge. */
export const RESOURCE_SCOPES = [SCOPES.read, SCOPES.write] as const;

/** The SDK's check, built once: read for read-only tools, write for everything else. */
const READ = requireScopes(SCOPES.read);
const WRITE = requireScopes(SCOPES.write);

/** The scope a tool needs, from its annotations. A tool with no annotations is treated as a write. */
export function scopeForTool(annotations: ToolAnnotations | undefined): ScopeChallengeHandler {
  return annotations?.readOnlyHint === true ? READ : WRITE;
}

/** Resources and prompts only read. */
export const scopeForRead: ScopeChallengeHandler = READ;

/** For handlers the SDK hook doesn't cover (tasks/update, tasks/cancel). */
export function hasScope(scopes: readonly string[] | undefined, scope: string): boolean {
  return scopes?.includes(scope) ?? false;
}
