import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// A 2026-07-28 request carries its protocol version and client details in
// _meta, because there is no initialize handshake and no session.
const PROTOCOL_VERSION = "2026-07-28";

function callGreet(id: number, name: string): Promise<Response> {
  return exports.default.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      // A direct call to the Worker has no Host header unless we set one, and
      // the handler rejects requests without it (DNS-rebinding protection).
      host: "localhost",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      // 2026-07-28 repeats the method and tool name in headers, so load
      // balancers can route a request without reading its body.
      "mcp-method": "tools/call",
      "mcp-name": "greet",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name: "greet",
        arguments: { name },
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
}

/** Reads a JSON-RPC message from a JSON or a single-event SSE response. */
// `any` because this is raw JSON off the wire; the expects below check its shape.
async function readMessage(response: Response): Promise<any> {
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

describe("stateless server", () => {
  it("answers 20 concurrent greet calls, each with its own name", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `User${i + 1}`);

    // Fire all 20 at once, so any shared state would show up as a mix-up.
    const responses = await Promise.all(names.map((name, i) => callGreet(i + 1, name)));

    for (const [i, response] of responses.entries()) {
      expect(response.status, await response.clone().text()).toBe(200);
      const message = await readMessage(response);
      expect(message.id).toBe(i + 1);
      expect(message.result.isError ?? false).toBe(false);
      expect(message.result.structuredContent.greeting).toContain(names[i]);
      // No other user's name appears in this reply.
      for (const other of names) {
        if (other !== names[i]) {
          expect(message.result.structuredContent.greeting).not.toMatch(new RegExp(`\\b${other}\\b`));
        }
      }
    }
  });
});
