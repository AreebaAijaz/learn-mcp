Live MCP URL: https://learn-mcp-step-09.muhammadaijaz3333.workers.dev/mcp

Deployed 2026-12-08 (UTC) with a new `BETTER_AUTH_SECRET` (generated and piped straight to `wrangler secret put`, never printed). A POST to `/mcp` without a token returns 401, with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`, and that metadata URL returns 200. Step 9 has its own D1 (`learn-mcp-step-09-auth`), KV (`learn-mcp-step-09-settings`), Neon branches (`step-09` in the shared and enterprise projects, `step-09-test` for tests) and Hyperdrive configs (`learn-mcp-step-09`, `learn-mcp-step-09-enterprise`), both with query caching off. Step 8 is still live.

# Step 09 notes

In this step I gave my MCP server a face: three React widgets, built with the standard MCP Apps SDK (`@modelcontextprotocol/ext-apps`) only, that render inside the chat in Claude and ChatGPT.

## How to run

```
npm install
npm run build:widgets
npm test
npm run deploy
```

`dev`, `test` and `deploy` run `build:widgets` first, so the widget pages are always fresh.

## The widgets

| Widget | Shown with | What it does | Calls back to the server |
| --- | --- | --- | --- |
| OrdersTable | `list_orders` | Table of orders, newest first, with the matching count and total | **Show more** calls `list_orders` with the same filters and `nextCursor` |
| SalesChart | `get_sales_summary` | Columns for months, bars for products and customers, plus the totals | **By month / product / customer** calls `get_sales_summary` for the same dates |
| OrderForm | `open_order_form` (new, read-only) | Pick a customer, date and products from the company's own lists, with an estimated total | **Create order** calls `create_order` |

- **How a tool gets a screen.** Each widget is a `ui://stockroom/<name>.html` resource with the MCP App MIME type (`text/html;profile=mcp-app`), and the tool names it in `_meta.ui.resourceUri` (`src/widgets.ts`, `registerAppTool` in `src/server.ts`).
- **Build.** `scripts/build-widgets.ts` bundles each `widgets/<name>.tsx` with esbuild into one self-contained HTML file in `dist/widgets/`, with React, the SDK and the stylesheet inlined. The iframe's CSP blocks outside origins, so nothing is loaded from a CDN. Wrangler bundles the HTML into the Worker as text.
- **Size.** About 880 KB per page, 215 KB gzipped. About 540 KB of that is the official SDK, which brings zod and the MCP client code. The build fails if a page passes 1 MB.
- **Theming.** `useHostStyles` applies the host's colours, fonts and light/dark theme as CSS variables; `widgets/styles.css` reads them with fallbacks.
- **Untrusted text.** Customer and product names are rendered as text by React, never with `dangerouslySetInnerHTML`, so a name like `<img src=x onerror=...>` shows as characters and does not run.
- **No widget? Still works.** Every tool still returns its full text summary beside `structuredContent`, so a client without MCP Apps loses nothing.

## Tenant isolation

A widget's call back to the server is an ordinary `tools/call` that the host sends with the signed-in user's own token. So for every widget call the server checks the token, re-reads the membership, and takes the company from the token. The widget never sends a company or an ID. `test/widgets.test.ts` proves it:
- company B can't page through company A's orders with A's cursor;
- the same chart arguments give each company only its own totals, and an `org_id` argument is refused;
- the form's `create_order` adds an order to the caller's company only (A's order count is unchanged), and an `org_id` argument is refused;
- a user removed from the company after a widget opened is refused ("no longer a member"), and nothing is saved;
- a company with no data gets an empty form, never another company's customers.

## Letting the model choose

Each tool description says which screen it shows, when to use it, and which tool to use instead. Prompts that should each produce a different screen:

| Prompt | Expected |
| --- | --- |
| "Show me last month's orders" | Orders table |
| "Chart our sales by month this year" | Sales chart (columns) |
| "Our top 5 customers this year" | Sales chart (bars) |
| "I need to enter an order for Rawal Retail" | Order form, customer already chosen |
| "Record an order for Rawal Retail: 5 Sugar 1kg" | `create_order` directly, no form |
| "What's our average order value?" | Text answer, no screen |

## Tests

Full suite: 27 files, 308 tests passed (2026-12-08). The new `test/widgets.test.ts` checks the resources, the tool links, the text fallbacks, tenant isolation for every widget call, and the descriptions.

## Testing in the clients

Tested on the web on 2026-12-09, with a different company in each app (Claude's on the dedicated database, ChatGPT's on the shared one).

- Claude (claude.ai): the orders table, sales chart and order form rendered. Show more added the next page, By product regrouped the chart, and Create order saved SO-10368.
- ChatGPT: the same three widgets rendered, and Create order saved an order from inside the form. ChatGPT's table did not include Claude's new SO-10368.
- Differences I noticed between clients: Claude labels the widget "Unverified". ChatGPT also drew its own chart and summary under my sales widget, and after Create order it showed a "Context" chip in the message box.
- Not tested: dark mode, a narrow screen, and Claude Desktop.

Screenshots: `claude.png`, `chatgpt.png`

## Reflection

What I learned: A tool gets a screen through a ui:// resource that it names in _meta.ui.resourceUri, and when a widget calls a tool back, the server still checks my company from my token, so a widget can't reach another company's data.
What was hard and how I got past it: The tests didn't connect to the database until I fixed TEST_DATABASE_URL in .dev.vars
What I will learn next on my own: Step 10, Skills over MCP, and how the widgets behave in ChatGPT once I test them there.