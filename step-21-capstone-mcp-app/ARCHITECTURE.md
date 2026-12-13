# Architecture: learn-mcp-step-21 (Stockroom Inventory)

Coding agents write most changes to this server, and nobody reads every line. So its shape is governed by a few boundaries, and `scripts/check-architecture.sh` blocks any change that crosses one. CI runs it on every push (`.github/workflows/step-21-ci.yml`), and `test/node/architecture.node.ts` proves each rule still catches its crossing.

**Changing a rule.** A rule and the code it governs never change in the same commit. Propose the rule change on its own, with the reason, then change the code.

**Step 21's rule change:** R3 and R4 now allow no Durable Object stub and no KV binding anywhere, because Stockroom Inventory keeps all state in Neon (NOTES.md, extras left out). R6 no longer names `src/stripe.ts`, which was removed with billing.

## The modules

| Module | Owns |
| --- | --- |
| `src/index.ts` | Routing, the token check, tenant resolution, the per-user rate limit |
| `src/tenant.ts` | Whose request it is (company, user, role, request ID) and every tenant-scoped name |
| `src/db.ts` | The only door to Postgres: `forTenant()` opens one transaction and sets the company for row-level security |
| `src/inventory.ts` | Every inventory query (stock from the ledger, products, suppliers, purchase orders, adjustments, KPIs, playbook), run only inside `forTenant()` |
| `src/server.ts` | The tools: schemas, annotations, role checks, confirmations, text and structured results |
| `src/guard.ts` | Wraps every tool, resource and prompt: OAuth scope, audit row, structured log line |
| `src/resources.ts`, `src/prompts.ts` | Extra 2: supplier terms and catalog resources; weekly_stock_check and prepare_reorder prompts |
| `src/skills.ts`, `src/playbook.ts`, `skills/` | Extra 1: the shared weekly-reorder-review skill and each company's reorder-playbook skill |
| `src/widgets.ts`, `widgets/` | The four ui:// screens; React pages that get data only from tool results |

## Rules the check enforces

| Rule | Boundary | Allowed only in |
| --- | --- | --- |
| **R1** | Importing the Postgres driver (`pg`) | `src/db.ts` |
| **R2** | Opening, committing or rolling back a transaction, or setting `app.tenant_id` | `src/db.ts` |
| **R3** | Getting a Durable Object stub | Nowhere (step 21 has none) |
| **R4** | Using a KV binding; building an `org:...` name by hand | Nowhere; `src/tenant.ts` |
| **R5** | A schema field for a company or user | Output, payload and envelope schemas only, never a tool input |
| **R6** | Reading a secret from `env` | `src/auth-instance.ts`, `src/confirm.ts` |
| **R7** | A widget importing server code | Nowhere |

What the check can't catch is listed at the top of `scripts/check-architecture.sh`.

```text
npm run check:architecture
```
