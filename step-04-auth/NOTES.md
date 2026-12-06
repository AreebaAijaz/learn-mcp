Live MCP URL: https://learn-mcp-step-04.muhammadaijaz3333.workers.dev/mcp

Sign-in: OAuth with Better Auth (email and password). Each user sees only their own notes, and only company admins can list members.

Project defence video: TODO, paste your link here

# Step 04: Auth

## What was built
The step 3 notes server, now behind OAuth sign-in:
- **Better Auth** on Cloudflare D1 (`learn-mcp-step-04-auth`, bound as `AUTH_DB`, auth data only). Plugins: `mcp()` (the OAuth server), `jwt()` (signing keys), `cimd()` (Client ID Metadata Documents) and `organization()` (companies and roles, with `creatorRole: "admin"`).
- **A company for every user.** Signing up creates a personal company with the new user as admin. If you belong to one company it's picked automatically. If you belong to several, a picker asks which company to connect for. The choice goes into the access token as `org_id`.
- **`/mcp` is protected.** A request with no valid token gets `401` with `WWW-Authenticate: Bearer resource_metadata=...`, so Claude and ChatGPT can find the sign-in server by themselves (RFC 9728 and RFC 8414 discovery).
- **Identity in every tool.** The user ID and company come only from the verified token, never from a tool argument. The role is looked up in the `member` table on **every** request, so a demotion takes effect on the next call.
- **Per-user notes.** Every KV key starts with `org:<orgId>:user:<userId>:`, both `note:<id>` and the `index:` keys, and listing reads only that prefix. `note://` resources use the same store, and `resources/list` is marked `cacheScope: "private"`.
- **`list_company_members`** (admins only). It's listed for everyone, but the handler checks the role on every call and answers members with a clear `Forbidden (403)` error.
- **Plain HTML pages** for sign-in, the company picker and consent, with a strict Content-Security-Policy. The consent and picker pages show "Signed in as … Not you? Use another account".
- **`preview_urls: false`**, so sign-in only happens on the main URL that tokens are issued for.

New files: `src/auth.ts`, `src/auth-instance.ts`, `src/cimd-fetch.ts`, `src/identity.ts`, `src/pages.ts`, `auth.schema.ts`, `migrations/0001_better_auth.sql`, and the tests below.

## How clients register
- **CIMD first:** the client's ID is an HTTPS URL to its own metadata document (ChatGPT uses `https://chatgpt.com/oauth/client.json`). Both Claude and ChatGPT registered this way.
- **DCR as a fallback**, for clients that don't support CIMD yet.
- **The CIMD fetcher is SSRF-safe:** HTTPS only, no redirects, a size and time limit, and it refuses private and local addresses (localhost, 127.x, 10.x, 172.16–31.x, 192.168.x, link-local 169.254.x, IPv6 loopback, unique-local and link-local, and IPv4-mapped forms), checking the resolved IP and not just the name.

## Security decisions
- `.dev.vars` is git-ignored, and Claude Code was given a deny rule so it can't read it. `BETTER_AUTH_SECRET` was generated straight into `.dev.vars` and into Wrangler (`wrangler secret put`) without being shown.
- Sign-in attempts are rate-limited (stored in D1), keyed by `cf-connecting-ip`.
- Tokens are bound to the `/mcp` resource, so a token issued for anything else is refused.

## Tests
`npm run typecheck` and `npm test` pass (83 tests in 7 files). The tests run the real OAuth flow (register, authorize with PKCE, sign up, consent, token), with no shortcuts:
- `cimd-fetch.test.ts`: one test for each refused address type, plus redirects, size and HTTPS.
- `auth-discovery.test.ts` and `mcp-auth.test.ts`: the 401 with discovery info, metadata endpoints, wrong or missing tokens.
- `isolation.test.ts`: another company's user **and** a colleague in the same company can't read, delete or list another user's note; KV keys and `index:` keys carry the owner prefix; a replayed cursor doesn't leak; `note://` list and read are scoped; a member gets 403 from `list_company_members`; promoting and demoting with the same token changes the answer.
- `switch-account.test.ts`: "Not you?" signs the first account out and finishes the connection as the second.
- The step 3 tests (`stateless`, `resources-and-prompts`) now send a token.

## Client testing (6–7 December 2026)
- **Claude (claude.ai):** added the connector, signed up, approved consent, then asked "Who am I signed in as?", "List my notes" and "List my company's members". All three worked as admin (`claude.png`).
- **ChatGPT:** at first ChatGPT reused the account still signed in from Claude's sign-in in the same browser, without asking. I added the "Signed in as … Not you? Use another account" line to the consent and picker pages, then connected ChatGPT from another browser with a second account. It sees only its own company and its own note (`chatgpt.png`).

## Reflection
What I learned: Claude and ChatGPT find the sign-in page by themselves from the 401 answer on /mcp, and then identify themselves with CIMD (a URL to their own metadata). Both used CIMD on my server, and DCR is only the fallback for clients that don't support CIMD.
What was hard and how I got past it: After testing in Claude, I found ChatGPT had signed me in with the same account without asking, because both apps used the same browser. I connected ChatGPT from another browser and signed up with a second account.
What I will learn next on my own: How companies and roles are stored in the database (the organization and member tables).
