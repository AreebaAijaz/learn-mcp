# Distribution: a directory submission pack for Stockroom Inventory

Extra 3 (NOTES.md). This is a readiness pack, not a submission. **We are not submitting.** It reuses step 20's pack and records what a listing of Stockroom Inventory would need, what the server already does, and what is still missing. Stockroom Inventory is invoiced per client (NOTES.md, Price), so it has no in-chat billing, and step 20's commerce section no longer applies.

Sources (checked 2026-12-13):

- Claude: [Submit to the Connectors Directory](https://claude.com/docs/connectors/building/submission), [Review criteria](https://claude.com/docs/connectors/building/review-criteria), [Directory or custom connector](https://claude.com/docs/connectors/building/directory-vs-custom)
- ChatGPT: [Plugin guidelines](https://developers.openai.com/plugins/plugin-guidelines), [Plugin submission](https://developers.openai.com/plugins/deploy/submission)
- The vendored `.claude/skills/build-mcp-app/references/directory-checklist.md`

## 1. Directory checklist (build-mcp-app)

| Item | Status | Evidence |
| --- | --- | --- |
| Remote server over HTTPS, Streamable HTTP at `/mcp` | Done | `https://learn-mcp-step-21.muhammadaijaz3333.workers.dev/mcp` |
| OAuth 2.0 for user data (no API keys, no fixed bearer tokens) | Done | Better Auth OAuth provider (step 4), CIMD preferred over DCR |
| Every tool has a `title` | Done | `src/server.ts` |
| Every tool sets `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint` explicitly | Done | Five shared annotation sets in `src/server.ts`; `test/inventory-tools.test.ts` checks each tool has annotations |
| Separate read and write tools; no catch-all tool | Done | 12 narrow tools, no freeform query tool |
| Tool names 64 characters or fewer, snake_case | Done | Longest is `record_stock_adjustment` |
| Descriptions narrow and accurate, no promotion | Done, review again before submitting | `src/server.ts` |
| Clear, recoverable errors | Done | Unknown SKU, wrong supplier, staff approving, below zero: plain sentences that say what to do next |
| Responses sized to the task | Done | Lists capped (stock 200 rows, products 100, orders 50); widgets get only what they draw |
| Widgets: transparent background, host theme, no inner scrollbar | Done | `widgets/styles.css`, auto-height in `widgets/shared.tsx` |
| Widgets render data as text, never HTML | Done | React only; `widgets/widget-library.node.ts` |
| Destructive actions confirmed | Done | Negative stock adjustment and order cancellation ask first (form elicitation, two-call fallback) |
| No data beyond the task: no chat history, memory or user files | Done | The server never asks for them |
| Unsupported use cases: no moving money | Done | Purchase orders are records; nothing is paid or sent to a supplier |
| Tested as a custom connector in Claude and ChatGPT | To do | `claude.png`, `chatgpt.png`, `evals/inventory-manual-results.md` |

## 2. Listing text (drafts)

- **Name:** Stockroom Inventory (ChatGPT `displayName` up to 30 characters, no "MCP" or "Plugin")
- **Short description (30 characters):** Stock and reorders for traders
- **Claude one-liner (200 characters):** See what's low, draft purchase orders for your suppliers, approve them as a manager, and record stock adjustments, all scoped to the company you signed in with.
- **Description:** what it reads (stock from a movement ledger, products, suppliers, purchase orders), what it writes (draft and approve purchase orders, stock adjustments), that a company account is needed and is set up by Stockroom, that each company's data is isolated, and that it sends nothing to suppliers. No pricing in any description.
- **Categories:** Business, Productivity

## 3. Privacy policy (draft, not in force)

> **What we collect.** Your name and email from sign-in; your company and role; the inventory records your company keeps in Stockroom Inventory (suppliers and their contacts, products, stock movements, purchase orders, your reorder playbook); an audit row per tool call (who, which tool, when, outcome).
>
> **What we don't collect.** Your chat history, the assistant's memory, files you didn't send to a tool, or any payment details.
>
> **Who sees it.** Only members of your company, by role. Processors: Cloudflare (hosting), Neon (database), and the AI assistant you connect, which receives the tool results you ask for.
>
> **How long.** Inventory records for the length of the contract, then 30 days. Audit rows 12 months.
>
> **Your controls.** Disconnect the connector at any time; ask a manager to remove you; ask us to export or delete your company's data.

## 4. Terms (draft, not in force)

> 1. Stockroom Inventory is provided to a company under a signed proposal (CLIENT.md), invoiced monthly.
> 2. Purchase orders created here are records for the company's own use; Stockroom sends nothing to suppliers and moves no money.
> 3. You are responsible for checking AI-written answers and orders before acting on them; a manager approves every order.
> 4. Provided as is during the pilot, with no warranty.
>
> Both drafts need a lawyer's review before they are published.

## 5. Reviewer test account plan

- A separate company, **Reviewer Inventory Co**, seeded with dataset a (`npm run db:seed:inventory -- --org <id> --dataset a`).
- Two users, without a second factor: `reviewer-manager` (Better Auth admin) and `reviewer-staff` (member). Credentials go in the review form only, never in the repo.
- Positive cases: what's running low (`get_stock_levels`, stock table); the KPI overview (`get_inventory_kpis`); restock from a supplier (`open_reorder_form`, then `create_purchase_order`); approve the draft as manager (`approve_purchase_order`); add found stock (`record_stock_adjustment`).
- Negative cases: staff approving an order (refused by role); asking for another company's suppliers (no tool can name a company); writing off more stock than exists (refused, nothing written).
- A reset: delete and re-seed the reviewer company as the owner role after each review.

## 6. Screenshots needed

Claude: PNG, at least 1000 px wide, 3 to 5 images cropped to the response, each with its prompt.

1. Stock table for "What's running low?"
2. Reorder form for "Restock from Pak Cables."
3. Purchase-order card with Approve and Cancel, as a manager.
4. KPI dashboard for "How is our inventory doing?"

ChatGPT: the same set, plus a demo video (`demo_recording_url`).

## 7. Still missing

- Published privacy, terms, documentation and support pages on a domain we own; a custom domain for the server (and ChatGPT domain verification).
- The reviewer company, its users and the reset script.
- Screenshots, demo video, icon.
- A separate staging database, so reviewers and staging tests never touch a client's rows (NOTES.md, Deviations).
- Company details for the portals and the policy attestations.
