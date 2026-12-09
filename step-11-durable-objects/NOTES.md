https://learn-mcp-step-11.muhammadaijaz3333.workers.dev/mcp

# Step 11: Per-User State with Durable Objects (NOTES)

Live server: `learn-mcp-step-11` on Cloudflare Workers, version `a21afec4-05f2-4797-a37f-ea8fa269bf7b`. Tested in Claude and in ChatGPT. Screenshots: `claude.png` and `chatgpt.png` in this folder (a draft order built over several messages and submitted, plus the rate-limit error).

## How I built it

- **Where the state lives.** The `/mcp` handler stays stateless: `createMcpHandler` builds a fresh server for every request and keeps nothing in memory. State that must be exact and survive between messages lives in a `UserState` Durable Object (`src/user-state.ts`), one per signed-in user per company. This is application state behind a verified user, not an MCP session. The old `McpAgent` pattern kept one Durable Object per session; this server keeps no sessions at all.
- **Naming.** Each object is named `org:<orgId>:user:<userId>` with the step 7 helper `tenantObjectName`, from the verified token only (`userStateFor(tenant)`). No tool has an input that could pick another object. The same person connected for two companies gets two separate objects. The object also checks every call against its own name and the owner it recorded, as a second guard.
- **Draft order tools.** `add_to_draft` (set the customer, the date or a product's quantity; 0 removes a product), `view_draft`, `clear_draft` and `submit_draft`. The draft has an ID and a version that goes up with every change.
- **Confirmations.** `clear_draft` and `submit_draft` ask the user first. A client that can show forms gets an elicitation (`input_required` with a `requestState`). Other clients, such as ChatGPT, get a two-call fallback: a short confirmation code the model may pass back only after the user says yes in the chat. The code (`src/confirm.ts`) is an HMAC-SHA256 over the company, the user, the tool, the draft's ID and version, and a 10-minute expiry. It looks like `LQ9ZK3T-7F2M…`: only the expiry and the MAC travel in it, because the server already knows everything else when the code comes back and recomputes the MAC.
- **Saving the order safely.** `submit_draft` locks the draft (`beginSubmit`), saves it in Neon through the existing `createOrder` in one tenant transaction, and clears the draft (`finishSubmit`) only after the save has committed. If the save fails, `abortSubmit` releases the draft so it can be fixed. The draft's ID is stored with the order (`orders.draft_id`, migration `0013`, unique per company). A retry after a crash between the save and the clear finds the saved order instead of making a second one.
- **Rate limit.** Every write tool (`create_order`, `add_policy_document`, `update_company_settings`, `update_company_playbook`, `invite_member`, `remove_member`, `add_to_draft`, `clear_draft`, `submit_draft`) first takes one write from the user's allowance: 20 per rolling minute, counted in the user's object. The object handles one call at a time with synchronous storage, so simultaneous calls can't both slip past. When the limit is hit, the tool says how many seconds to wait and that retrying sooner won't work. If the object can't be reached, nothing is written.
- **Alarm.** Every change to the draft sets an alarm for 24 hours later. When it fires, a draft untouched for 24 hours is deleted; a draft touched since is rescheduled. An idle object is evicted from memory, but its storage and alarm survive, and the runtime wakes it for the alarm.
- **Why not KV or Neon.** KV can be up to a minute out of date, so two calls could both read 19 and pass a limit of 20. Neon is for business records; drafts and counters are short-lived per-user state.
- **Tenant isolation.** Objects are named only from the verified company and user, never from tool input. The cross-tenant suite has two new step 11 tests: company B's draft is never visible to company A's admin or member (or to a user who belongs to both), and A's burst of writes doesn't use up B's limit.
- **Secrets.** Nothing secret is committed. `.dev.vars.example` and `.env.example` hold placeholders only; `BETTER_AUTH_SECRET` is a Wrangler secret.

## Tests

- `test/user-state.test.ts`: naming, the same user ID in two companies, the owner check, exactly 20 of 50 truly simultaneous writes pass, the rolling window, the alarm.
- `test/drafts.test.ts`: the tools end to end, both confirmation paths, the confirmation code's shape (no dots, no `eyJ`, no IDs), stale, forged and future-dated codes refused, crash-then-retry making no second order, two submits at once making one order, 20 of 25 simultaneous calls over MCP, every write tool rate limited, draft isolation.
- `test/tool-schemas.test.ts`: no tool schema publishes a regex pattern other clients can't compile (`\p{...}`).
- `test/tenancy/cross-tenant.test.ts`: the full cross-tenant suite, with the two step 11 tests.
- Full suite result on version `a21afec4` (with `--retry=2`): 32 files, 364 of 364 tests passed, and no test needed a retry.

## Problems I hit and how I fixed them

1. **Test database login failed (`28P01`).** The `TEST_DATABASE_URL` for the empty `step-11-test` Neon branch was copied wrong. I copied it again from the Neon console.
2. **Hyperdrive limit.** My Cloudflare account is at the free plan's limit of 10 Hyperdrive configs, so I couldn't create `learn-mcp-step-11-enterprise`. Step 11 uses step 10's enterprise config instead (see the note below).
3. **Hyperdrive caching was on.** The new `learn-mcp-step-11` config was created with query caching on, which this bootcamp forbids (a cached answer could be served across companies). I turned it off with `wrangler hyperdrive update … --caching-disabled` and checked that it says disabled.
4. **The secret didn't save.** `wrangler secret put BETTER_AUTH_SECRET` failed silently because the Worker didn't exist yet. I set it again after the first deploy and checked it with `wrangler secret list`.
5. **ChatGPT showed no tools at all** (step 10 too; step 9 worked; Claude worked). My first guess was the Skills over MCP extension, so I tried hiding skills from ChatGPT by its User-Agent. That didn't help. Comparing step 9's and step 11's answers to ChatGPT's exact requests showed only one real difference: the regex `^[^\p{Cc}]*$` in the `update_company_playbook` schema. `\p{...}` works in JavaScript but not in many other regex engines, and one pattern ChatGPT couldn't compile broke its whole tool list. I replaced it with `^[^\x00-\x1F\x7F-\x9F]*$`, which matches exactly the same characters, added a test, and removed the skills workaround. Every client gets the same server again.
6. **ChatGPT blocked the second `submit_draft` call** ("blocked by OpenAI's safety checks") and labelled the parameter "access token". The parameter name was fine; the value wasn't. The old confirmation code looked like a JWT (`c1.eyJ….<signature>`: dots, base64 JSON, and the IDs readable inside). I changed it to a short plain code (expiry plus a 128-bit HMAC, no dots, no IDs). It keeps every security property: the same bindings, the 10-minute expiry, a constant-time check.
7. **Flaky test database.** Some full-suite runs failed a different few database-heavy tests each time, with "The sales database could not be reached" and `ECONNRESET`: the connection to the `step-11-test` branch kept dropping. I ran the final suite with `--retry=2` and recorded which tests needed a retry: none did, and all 364 passed.

## Note: the enterprise database is shared with step 10

Because of the 10-Hyperdrive limit, step 11's `HYPERDRIVE_ENTERPRISE` binding uses step 10's `learn-mcp-step-10-enterprise` config (caching off), so steps 10 and 11 share the enterprise company's database (the enterprise project's `step-10` branch). That is safe because step 11's only new migration, `0013_order_draft_id`, is additive: a nullable `orders.draft_id` column and a partial unique index, which step 10's code never reads or writes. The shared tier is not shared: step 11 has its own `learn-mcp-step-11` config on the main project's `step-11` branch, also with caching off.

## How to run it

```powershell
cd step-11-durable-objects
npm install
npm run typecheck
npm test          # needs TEST_DATABASE_URL (the empty step-11-test branch) in .dev.vars
npm run dev       # local Worker at http://localhost:8787/mcp
npm run deploy    # learn-mcp-step-11
```

Before the first deploy: two Hyperdrive configs with caching off (shared and enterprise), `BETTER_AUTH_SECRET` as a Wrangler secret, and `npm run db:migrate:all` for migration 0013. To give a new company sample data: `npm run db:seed -- --org <orgId>` (get the orgId from the `whoami` tool).

Prompts to try in Claude and ChatGPT:
- "Start an order for Rawal Retail." Then "Add 5 Sugar 1kg." Then "Make that 3, and add 2 Basmati Rice 5kg." Then "Show my draft." Then "Submit it."
- Rate limit: "Add these 25 products to my draft one at a time, each with its own add_to_draft call: Test 1, Test 2, … Test 25." Then "Clear my draft."

## Practice

Practice:

## Reflection

What I learned: A Durable Object gives each user and company one small, strongly consistent piece of state, so a draft can build up over many messages and a rate limit holds even when calls arrive at the same moment, while the MCP server itself stays stateless. I also learned that "works in Claude" doesn't mean "works everywhere": each client reads my schemas and values in its own way.

What was hard and how I got past it: The hardest part was ChatGPT, which first showed no tools and later blocked the confirmation call, with no clear error either time. Guessing (hiding skills) didn't work, so I compared the working step 9 with step 11 response by response until I found the one regex ChatGPT couldn't compile, and then saw that my confirmation code looked like a JWT to its safety checks.

What I will learn next on my own: How different MCP clients validate tool schemas and tool arguments, so I write schemas and values that work in every client from the start, and how to keep tests steady when the test database connection drops.
