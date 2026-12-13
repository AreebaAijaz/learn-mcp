// What every widget shares: connecting to the host, following its theme, and
// receiving the tool's result. The visual pieces live in lib.tsx (step 19). Only the standard MCP Apps SDK
// (@modelcontextprotocol/ext-apps) is used, nothing Claude- or ChatGPT-only,
// so the same page works in both.
//
// Safety rule for every widget: data from the server (customer names, product
// names) is shown as TEXT through React's normal rendering, which escapes it.
// Never use dangerouslySetInnerHTML: a customer named
// <img src=x onerror=...> must appear as those characters, not run (lesson 20.7).
import { useApp, useHostStyles, type App } from "@modelcontextprotocol/ext-apps/react";
import { StrictMode, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";

/** A tool result as the widget sees it. */
export type ToolResult<T> =
  | { state: "waiting" } // connected, the tool hasn't answered yet
  | { state: "ok"; data: T; text: string }
  | { state: "error"; message: string };

/**
 * Connects to the host and keeps the latest result of the tool this widget
 * belongs to. The host sends the result through ontoolresult; the widget reads
 * structuredContent (the same object the outputSchema describes), and keeps
 * the text summary for screen readers and error messages.
 */
export function useToolResult<T>(name: string): {
  app: App | null;
  result: ToolResult<T>;
  /** The arguments the model called the tool with (for follow-up calls with the same filters). */
  input: Record<string, unknown>;
  connectError: Error | null;
} {
  const [result, setResult] = useState<ToolResult<T>>({ state: "waiting" });
  const [input, setInput] = useState<Record<string, unknown>>({});
  const { app, error } = useApp({
    appInfo: { name, version: "0.20.0" },
    capabilities: {},
    // The iframe's height follows the content, so no scrollbar inside the chat.
    autoResize: true,
    onAppCreated: (created) => {
      // Set before connect(), so the first result is never missed.
      created.ontoolinput = (params) => {
        setInput(params.arguments ?? {});
        setResult({ state: "waiting" });
      };
      created.ontoolresult = (r) => {
        const text = r.content?.find((c) => c.type === "text")?.text ?? "";
        if (r.isError || !r.structuredContent) {
          setResult({ state: "error", message: text || "The tool returned no data." });
        } else {
          setResult({ state: "ok", data: r.structuredContent as T, text });
        }
      };
      created.ontoolcancelled = () => setResult({ state: "error", message: "The request was cancelled." });
    },
  });
  // The host's colours, fonts and light/dark theme, applied as CSS variables
  // and data-theme on <html> (styles.css reads them, with fallbacks).
  useHostStyles(app, app?.getHostContext());
  return { app, result, input, connectError: error };
}

/** The frame around every widget: a title, then loading, error or content. */
export function Shell<T>({
  title,
  result,
  connectError,
  children,
}: {
  title: string;
  result: ToolResult<T>;
  connectError: Error | null;
  children: (data: T) => ReactNode;
}) {
  return (
    <main className="widget">
      <h1>{title}</h1>
      {connectError ? (
        <p className="notice error" role="alert">
          Could not connect to the chat app: {connectError.message}
        </p>
      ) : result.state === "waiting" ? (
        <p className="notice" aria-live="polite">
          Loading…
        </p>
      ) : result.state === "error" ? (
        <p className="notice error" role="alert">
          {result.message}
        </p>
      ) : (
        children(result.data)
      )}
    </main>
  );
}

// pkr() moved to the widget library (lib.tsx); re-exported so older imports still work.
export { pkr } from "./lib";

/**
 * Calls one of this server's tools from inside the widget. The call goes
 * widget -> host -> server as an ordinary tools/call, carrying the signed-in
 * user's own token, so the server checks the token, re-reads the membership
 * and sets the company exactly as for a call the model makes. The widget never
 * names a company: it cannot reach another company's data.
 * Returns the structured result, or throws with the tool's error text.
 */
export async function callTool<T>(app: App, name: string, args: Record<string, unknown>): Promise<{ data: T; text: string }> {
  const r = await app.callServerTool({ name, arguments: args });
  const text = r.content?.find((c) => c.type === "text")?.text ?? "";
  if (r.isError || !r.structuredContent) throw new Error(text || `${name} returned no data.`);
  return { data: r.structuredContent as T, text };
}

/** Mounts a widget's root component into #root. */
export function mount(node: ReactNode): void {
  createRoot(document.getElementById("root")!).render(<StrictMode>{node}</StrictMode>);
}
