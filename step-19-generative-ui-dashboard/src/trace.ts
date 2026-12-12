import { tracing } from "cloudflare:workers";

// STEP 17: custom spans (Workers traces, wrangler.jsonc observability.traces).
//
// Cloudflare already traces fetch, KV, D1, Durable Object, queue and Workflow
// binding calls on its own. These spans add OUR names around the three things
// a slow or failed tool call usually comes down to: a database transaction
// (db.transaction), a queue send (queue.send) and a Workflow start
// (workflow.create). Each span carries only safe labels: the company ID, the
// request ID where we have it, and counts. Never SQL, rows, arguments, names,
// emails or tokens.
//
// enterSpan ends the span by itself when the callback's promise settles, and
// makes it the parent of everything inside, so the automatic spans of the
// calls inside (Hyperdrive's socket, the queue binding) nest under it.

/** What a span may carry: short IDs and counts, never personal data. */
export type SpanAttributes = Record<string, string | number | boolean | undefined>;

/**
 * Runs fn inside a span named `name`. If the runtime has no tracing API (an
 * older workerd), fn simply runs: tracing must never break a tool call.
 */
export function inSpan<T>(name: string, attributes: SpanAttributes, fn: () => Promise<T>): Promise<T> {
  const api = tracing as Tracing | undefined;
  if (!api?.enterSpan) return fn();
  return api.enterSpan(name, async (span) => {
    span.setAttributes(attributes);
    try {
      return await fn();
    } catch (err) {
      // The error's type only (DatabaseUnavailableError, ...), never its message,
      // which might quote a value.
      span.setStatus({ code: "error", message: err instanceof Error ? err.name : "unknown" });
      throw err;
    }
  });
}
