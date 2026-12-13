# Distribution: listing Stockroom in the Claude and ChatGPT directories

This is a readiness file, not a submission. **We are not submitting.** It records what a listing would need, what the server already does, and what is still missing.

Sources (checked 2026-12-13):

- Claude: [Submit to the Connectors Directory](https://claude.com/docs/connectors/building/submission), [Review criteria](https://claude.com/docs/connectors/building/review-criteria), [Directory or custom connector](https://claude.com/docs/connectors/building/directory-vs-custom)
- ChatGPT: [Plugin guidelines](https://developers.openai.com/plugins/plugin-guidelines) (section 5.1, Commerce and monetization), [Plugin submission](https://developers.openai.com/plugins/deploy/submission)
- The vendored `.claude/skills/build-mcp-app/references/directory-checklist.md`

## 1. Directory checklist (build-mcp-app)

| Item | Status | Evidence |
| --- | --- | --- |
| Remote server over HTTPS, Streamable HTTP at `/mcp` | Done | `https://learn-mcp-step-20.muhammadaijaz3333.workers.dev/mcp` |
| OAuth 2.0 for user data (no API keys, no fixed bearer tokens) | Done | Better Auth OAuth provider (step 4), CIMD preferred over DCR |
| Every tool has a `title` | Done | `src/server.ts`, checked by `test/tool-schemas.test.ts` |
| Every tool sets `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint` explicitly | Done | Shared annotation sets in `src/server.ts`; `upgrade_plan` is `openWorldHint: true` because it opens Stripe |
| Separate read and write tools; no catch-all tool | Done | 41 narrow tools, no freeform query tool |
| Tool names 64 characters or fewer, snake_case, no "mcp" in the brand | Done | Longest is `unsubscribe_event_webhook` |
| Descriptions narrow and accurate, no instructions to call other tools, no promotion | Done, review again before submitting | `upgrade_plan` and `get_my_plan` say what they do and nothing more |
| Clear, recoverable errors, never a bare "Internal Server Error" | Done | Usage limit, missing role and Stripe outage all return plain sentences |
| Responses sized to the task | Done | Pagination and summaries from step 6; widget payloads small |
| Widgets: transparent background, host theme, no inner scrollbar | Done | `widgets/styles.css` (`color-scheme: light dark`, transparent body), auto-height in `widgets/shared.tsx` |
| Widgets: no checkout, card form or payment inside the iframe | Done | `widgets/plan-usage.tsx` shows plan and usage only |
| External links open outside the chat | Done | Upgrade links are plain URLs or URL-mode elicitations, opened by the host |
| Allowed link URIs (Claude, for `ui/open-link`) | To list | `checkout.stripe.com` and the server's own `/billing/*` pages |
| No data beyond the task: no chat history, memory or user files | Done | The server never asks for them |
| Unsupported use cases (Claude): no moving money | Done | The server never moves money; Stripe Checkout runs on Stripe's page, entered by the user |
| Tested as a custom connector in Claude and ChatGPT | To do for step 20 | Steps 18 and 19 were; step 20 needs `claude.png` and `chatgpt.png` again |

## 2. Commerce settings per directory

Billing is the part that differs between the two directories.

**Claude.** Upgrades from the chat are allowed when they open the provider's own page. Keep `UPGRADE_LINKS = "show"`: `upgrade_plan` uses a URL-mode elicitation to Stripe Checkout, falls back to a plain link, and the plan changes only when Stripe's webhook says so.

**ChatGPT (guideline 5.1).** A listed plugin may not show subscription plans, start a subscription or link to a checkout or upgrade page. It may say that a feature needs another plan and link to an informational page. So the ChatGPT listing would be a second Worker deployment (or a second route) with:

```jsonc
// wrangler.jsonc, ChatGPT listing only
"vars": { "UPGRADE_LINKS": "hide" }
```

With `hide`:

- `upgrade_plan` is not registered, so ChatGPT never sees it.
- Usage limits still apply to every tool call, exactly as in Claude.
- The limit message says the limit is reached and when it resets, with no link and no prices.
- `get_my_plan` still shows the company's own plan and usage (an existing paid account is allowed), but the plan list and the upgrade link are left out.

Still missing for ChatGPT: the informational plans page that 5.1 allows linking to (`/plans`, no checkout), and a test that `get_my_plan` drops the price list under `hide` (today only the link is checked). Also declare commerce in the review form (`review.commerce`: none in the plugin).

## 3. Listing text (drafts)

- **Name:** Stockroom (Claude: up to 100 characters; ChatGPT `displayName`: up to 30, no "MCP" or "Plugin" suffix)
- **One-liner (ChatGPT `shortDescription`, 30 characters):** Sales answers for distributors
- **Claude one-liner (200 characters):** Ask about your company's orders, sales and stock, build reports and dashboards, and import orders, all scoped to the company you signed in with.
- **Description:** what Stockroom reads (orders, products, sales policy), what it writes (orders, settings, members, reports, imports), that an account is needed, and that each company's data is isolated. No pricing, trials or promotions in any description (ChatGPT 1.3).
- **Categories:** Business, Productivity
- **Documentation, support and privacy URLs:** not yet published (see section 7)

## 4. Privacy policy (draft)

> **Stockroom privacy policy (draft, not in force)**
>
> **What we collect.** Your name and email from sign-in; the company you belong to and your role; the business records your company stores in Stockroom (orders, products, policies, reports); a monthly count of tool calls per company; and, for paid plans, the Stripe customer and subscription IDs. We never receive or store card numbers: payment happens on Stripe's page.
>
> **What we don't collect.** Your chat history, the assistant's memory, or files you didn't send to a Stockroom tool.
>
> **Why.** To answer your questions about your company's data, to enforce your plan's limits, and to keep an audit trail of changes.
>
> **Who sees it.** Only members of your company, according to their role. Processors: Cloudflare (hosting), Neon (database), Stripe (payments), and the AI assistant you connect Stockroom to, which receives tool results you ask for.
>
> **How long.** Business records until your company deletes them or closes its account, then 30 days. Audit logs 12 months. Usage counts 3 months. Stripe event IDs 12 months.
>
> **Your controls.** Disconnect the connector at any time; ask an owner to remove you; email support to export or delete your company's data.
>
> **Contact.** support address to be added.

## 5. Terms of service (draft)

> **Stockroom terms (draft, not in force)**
>
> 1. Stockroom is provided to companies; the person who signs up a company accepts these terms for it.
> 2. Plans: Free (500 units a month), Pro (5,000), Team (25,000). One tool call uses one unit; a report uses one unit per month it covers. Unused units don't roll over. When the limit is reached, tools stop until the next month or an upgrade.
> 3. Paid plans renew monthly through Stripe and can be cancelled at any time; cancelling moves the company to Free at once and stops queued imports and reports.
> 4. You are responsible for the data you import and for checking AI-written answers before acting on them.
> 5. We may suspend a company that tries to read another company's data or abuses the service.
> 6. The service is provided as is during this test period, with no warranty.
>
> These drafts need a lawyer's review before they are published.

## 6. Reviewer test account plan

Both directories need an account a reviewer can use without sign-up, MFA or email codes (ChatGPT 1.4; Claude's Verified review may ask by email). Credentials go in the review form, never in the repo or the Claude portal.

- A separate company, **Reviewer Demo Co**, on the **Pro** plan, seeded with the step 5 sample data (products, orders over 24 months, the sales policy).
- Two users: `reviewer-admin` (owner, can upgrade and change settings) and `reviewer-member` (member, read and order only), each with a password and no second factor.
- Plan kept on Pro by a database row, not a Stripe subscription, so a reviewer cannot be charged and the account never lapses.
- Stripe stays in test mode for the reviewer: the upgrade flow can be shown with Stripe's test card.
- Five positive test cases for ChatGPT, for example: sales summary for last quarter (`get_sales_summary`), the city dashboard (`get_city_performance`), create an order (`create_order`), my plan and usage (`get_my_plan`), a 3-month report (`generate_sales_report`).
- Three negative cases: ask for another company's orders (refused, no tool can name a company); a member trying to change settings (refused by role); a request after the monthly limit (limit message, nothing run).
- Reset script to restore the demo company's data after each review.

## 7. Screenshots needed

Claude (MCP Apps only): PNG, at least 1000 px wide, 3 to 5 images cropped to the app's response, each with the prompt that produced it. No video or GIF.

1. The sales dashboard widget (step 19) for "How did each city do last quarter?"
2. The order form widget for "Start an order for 10 boxes of A4 paper."
3. The plan and usage widget for "What plan are we on and how much have we used?"
4. The usage-limit message with the upgrade link (Claude listing only).
5. The report progress widget for a 6-month report.

ChatGPT: the same set without 4, plus a demo video walkthrough (`demo_recording_url`).

## 8. Still missing

- Published privacy policy, terms, documentation and support pages on a domain we own (the `workers.dev` address is fine for testing, not for a listing).
- A custom domain for the server, so the server domain matches the service (Claude review criteria, API ownership) and ChatGPT domain verification at `/.well-known/openai-apps-challenge`.
- The `UPGRADE_LINKS = "hide"` deployment for ChatGPT, the informational `/plans` page, and a test that no prices appear under `hide`.
- The reviewer company, its users and the reset script.
- Screenshots, a demo video, and an icon (square, at least 48 px for ChatGPT).
- Stripe in live mode, a business account and tax settings: out of scope for this bootcamp, which runs test mode only.
- A staging environment to test the listing build before review.
- Retention jobs that match the privacy draft (deleting old usage counts, audit rows and Stripe event IDs); today only the usage meter trims itself to 3 months.
- Company details for the portals (legal name, website, primary contact) and the policy attestations.
