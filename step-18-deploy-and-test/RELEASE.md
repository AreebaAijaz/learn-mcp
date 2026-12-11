# Release checklist: learn-mcp-step-18

How a change reaches production safely. CI (`.github/workflows/step-18-ci.yml`) does steps 2 to 4 and 7; the rest are by hand.

## 1. Version and changelog

- **Version.** `package.json` `version` and the server version in `src/server.ts` (and `widgets/shared.tsx`) move together: `0.18.x`. Patch for fixes, minor for new tools or fields. A tool rename, a removed field or a changed schema is a breaking change for clients that cache tool lists: keep the old name or field for a while and announce it, don't swap it in one release.
- **Changelog.** Add a dated entry to the "Releases" section of `NOTES.md`: version, what changed, any migration, and the Cloudflare version ID after the deploy.

## 2. Checks before anything ships

- `npm run check:release` (architecture check + typecheck), and the full `npm test` in CI.
- The isolation suite (`npm run test:isolation`) passes. It is its own CI job, and both deploys need it.

## 3. Staging

- Push to `main` → CI deploys **staging** (`npm run deploy:staging`) and runs `scripts/smoke-check.sh` on it.
- Run the cross-client test plan (`TEST-PLAN.md`) on staging for anything that changed.

## 4. Eval gate and approval

- Run the workflow by hand (**Actions → step-18 CI/CD → Run workflow** on `main`). With `ANTHROPIC_API_KEY` (and `EVAL_MCP_TOKEN`) set, `npm run evals` runs against staging and the release is blocked if the pass rate is below `evals/release-gate.json` (0.93). Without the key the gate is skipped with a notice.
- The production job then waits for the required reviewer on the GitHub Environment `production`. Approve only after the staging checks above.

## 5. Migration plus code: migration first, additive only

1. Write the migration so the **current** code still works with it (expand): new tables, new nullable columns, new indexes. Never rename or drop in the same release.
2. Run it on every tenant database (`npm run db:migrate:all`) **before** the code deploys. Note: staging and production share the same Neon branches (see NOTES.md), so a migration reaches both at once; this is why only additive migrations are allowed.
3. Deploy the code that uses the new parts.
4. Only in a later release, once nothing reads the old parts, remove them (contract).

## 6. Gradual rollout (optional, for risky changes)

```powershell
npx wrangler versions upload
```

```powershell
npx wrangler versions deploy <new-version-id>@10% <current-version-id>@90%
```

Watch for the time in section 8, then raise it (`<new>@50% <old>@50%`, then `<new>@100%`) or roll back. Clients keep one sign-in across both versions because both use the same URL and secret. (Wrangler has no separate "deploy a prebuilt bundle" command like `cf deploy --prebuilt`; `versions upload` then `versions deploy` is the build-once equivalent.)

## 7. Smoke check after the deploy

```powershell
bash scripts/smoke-check.sh https://learn-mcp-step-18.muhammadaijaz3333.workers.dev
```

Unsigned `/mcp` must answer 401 with the scope challenge, and both metadata endpoints 200. Then one signed-in read call (`whoami`) in Claude.

## 8. Watch for one hour

In **Workers & Pages → learn-mcp-step-18 → Observability** (or `npx wrangler tail`), see `OBSERVABILITY.md`:

- **Errors:** the error rate and 5xx count against the hour before; any `tool_call` line with `outcome` other than `ok` (group by `tool` and `errorType`).
- **Auth:** a jump in 401s from signed-in clients (a broken token audience or secret).
- **Duration:** `durationMs` per tool, and `db.transaction` spans: slower than before means a query or Hyperdrive problem.
- **Background work:** queue consumer errors, messages in the dead-letter queues, failed Workflow instances.
- **Isolation:** any refusal from the tenant checks or row-level security in the logs.

If any of these moves the wrong way, roll back first and investigate after.

## 9. Rollback

```powershell
npx wrangler deployments list
```

```powershell
npx wrangler rollback <previous-version-id> --message "why"
```

Staging: add `--env staging`. A rollback changes the code only: it does **not** undo a database migration (which is why migrations are additive) or a secret change after that version. Run the smoke check again, then fix the bug through the pipeline.
