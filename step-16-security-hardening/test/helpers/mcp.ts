import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { exports } from "cloudflare:workers";
import { expect } from "vitest";
import { copyDemoCompany } from "../../scripts/seed-core";
import type { Connection } from "./oauth";
import { ownerClientFor, type TestDatabase } from "./owner";

const ORIGIN = "http://localhost:8787"; // BETTER_AUTH_URL in vitest.config.ts
const PROTOCOL_VERSION = "2026-07-28";
const META = {
  "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};
let nextId = 1;

/** Sends one JSON-RPC request to the Worker's /mcp as `who` and returns the JSON-RPC message. */
// `any` because this is raw JSON off the wire; the tests check its shape.
export async function rpc(
  who: Connection,
  method: string,
  params: Record<string, unknown> = {},
  name?: string,
  // Step 11: what the client says it can do, e.g. { elicitation: { form: {} } }.
  clientCapabilities: Record<string, unknown> = {},): Promise<any> {
  const response = await exports.default.fetch(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: {
      // A direct call to the Worker has no Host header unless we set one, and
      // the handler rejects requests without it (DNS-rebinding protection).
      host: "localhost:8787",
      authorization: `Bearer ${who.token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      // 2026-07-28 repeats the method and name in headers, so load balancers
      // can route a request without reading its body.
      "mcp-method": method,
      ...(name ? { "mcp-name": name } : {}),    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method,
      params: { ...params, _meta: { ...META, "io.modelcontextprotocol/clientCapabilities": clientCapabilities } },
    }),
  });
  const text = await response.text();
  if (response.headers.get("content-type")?.includes("text/event-stream")) {
    const data = text
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .find((line) => line.length > 0);
    return JSON.parse(data ?? "null");
  }
  return JSON.parse(text);
}

/** Calls a tool and returns the JSON-RPC message (result or error). */
export const callTool = (who: Connection, name: string, args: Record<string, unknown> = {}) =>
  rpc(who, "tools/call", { name, arguments: args }, name);

/**
 * Calls a tool as a client that can show forms (elicitation), optionally
 * retrying with the user's answer and the server's requestState, the way a
 * 2026-07-28 client completes a multi round-trip request.
 */
export const callToolEliciting = (who: Connection, name: string, args: Record<string, unknown> = {}, retry: Record<string, unknown> = {}) =>
  rpc(who, "tools/call", { name, arguments: args, ...retry }, name, { elicitation: { form: {} } });

/**
 * Step 16: calls a tool the way a client WITHOUT forms completes a destructive
 * action after the user agreed: the first call; then, if the server answered
 * confirmation_needed, the second call with the returned confirmation_code.
 * For a call that needs no confirmation, or fails, it is just callTool.
 */
// `any` because it reads raw JSON-RPC messages.
export async function callConfirmed(who: Connection, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const first = await callTool(who, name, args);
  const code = first?.result?.structuredContent?.confirmation_code;
  if (first?.result?.isError || typeof code !== "string") return first;
  return callTool(who, name, { ...args, confirmation_code: code });
}

/** The text of a tool error, whether the SDK returned it as a result or a JSON-RPC error. */
// `any` because it reads raw JSON-RPC messages.
export function errorText(message: any): string {
  if (message.error) return JSON.stringify(message.error);
  expect(message.result.isError).toBe(true);
  return message.result.content[0].text;
}

/**
 * A real MCP client (the SDK's Client and Streamable HTTP transport), signed
 * in as `who`, talking to the Worker. Its requests go through the same token
 * check and handler as Claude's or ChatGPT's would.
 */
export async function mcpClient(who: Connection): Promise<Client> {
  const client = new Client({ name: "vitest-client", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${who.token}` } },
    // Send each request into the Worker instead of over the network.
    fetch: (url, init) => {
      const headers = new Headers(init?.headers);
      headers.set("host", "localhost:8787");
      return exports.default.fetch(String(url), { ...init, headers });
    },
  });
  await client.connect(transport);
  return client;
}

/**
 * Gives a company the demo sales data (COMMITTED to this run's test database,
 * which is dropped at the end). With `until`, it keeps only orders up to that
 * day, so two companies can hold different numbers. A dedicated-tier company
 * is seeded in the "enterprise" database, where the router sends it.
 */
export async function seedCompany(orgId: string, until?: string, database: TestDatabase = "shared"): Promise<void> {
  const client = await ownerClientFor(database);
  try {
    await client.query("BEGIN");
    await copyDemoCompany(client, orgId);
    if (until) {
      // Deleting an order deletes its lines too (ON DELETE CASCADE).
      await client.query("DELETE FROM orders WHERE org_id = $1 AND order_date > $2", [orgId, until]);
      await client.query("DELETE FROM staging.flat_sales WHERE org_id = $1 AND order_date > $2", [orgId, until]);
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    await client.end();
  }
}
