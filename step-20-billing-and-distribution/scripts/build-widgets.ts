// Builds the MCP Apps widgets: each widgets/<name>.tsx becomes ONE
// self-contained HTML file, dist/widgets/<name>.html, with React, the ext-apps
// App class, the widget's code and the stylesheet all inlined.
//
// Why inline everything: the host renders a widget in a sandboxed iframe whose
// Content Security Policy blocks every outside origin unless the resource
// declares it (book lesson 20.6). A <script src="https://cdn..."> would be
// blocked and the widget would render blank. One file needs no allowlist.
//
// The Worker imports these files as text (Wrangler's default rule bundles
// **/*.html as a string) and serves them as ui:// resources (src/widgets.ts).
// Run with `npm run build:widgets`; dev, test and deploy run it first.
import { build } from "esbuild";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";

/** Each widget: its entry file and the <title> of its page. */
export const WIDGETS = {
  "orders-table": "Orders",
  "sales-chart": "Sales summary",
  "order-form": "New order",
  // Step 14: a sales report task's progress, then the finished report.
  "task-status": "Sales report",
  // Step 19: the dashboard widgets, built from the widget library (widgets/lib.tsx).
  "kpi-card": "Key numbers",
  "sales-forecast": "Sales forecast",
  "city-performance": "Sales by city",
  // Step 20: the company's plan and usage (get_my_plan). No checkout inside it.
  "plan-usage": "Your plan",
} as const;

/**
 * The most one widget may weigh. Hosts load the page each time it is shown, so
 * a bloated bundle slows the chat (the skill's payload guidance). The floor is
 * high: the ext-apps SDK validates every host message with zod and brings the
 * MCP client protocol code, so React + the SDK alone come to about 890 KB
 * (about 230 KB gzipped on the wire). A widget well past this has pulled in a
 * dependency it should not have.
 */
const MAX_BYTES = 1_000_000;

const css = await readFile("widgets/styles.css", "utf8");
await mkdir("dist/widgets", { recursive: true });

for (const [name, title] of Object.entries(WIDGETS)) {
  const result = await build({
    entryPoints: [`widgets/${name}.tsx`],
    bundle: true,
    write: false,
    // A classic script (not a module), so it runs without any import map or URL.
    format: "iife",
    platform: "browser",
    target: "es2022",
    minify: true,
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' },
    legalComments: "none",
    logLevel: "warning",
  });
  // A "</script" inside the code would end the <script> element early.
  const js = result.outputFiles[0]!.text.replaceAll("</script", "<\\/script");
  const html =
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<title>${title}</title><style>${css}</style></head>` +
    `<body><div id="root"></div><script>${js}</script></body></html>`;
  const bytes = Buffer.byteLength(html);
  if (bytes > MAX_BYTES) {
    throw new Error(`${name} is ${bytes} bytes, over the ${MAX_BYTES}-byte budget. Check what it imports.`);
  }
  await writeFile(`dist/widgets/${name}.html`, html);
  console.log(`dist/widgets/${name}.html  ${(bytes / 1024).toFixed(0)} KB (${(gzipSync(html).length / 1024).toFixed(0)} KB gzipped)`);
}
