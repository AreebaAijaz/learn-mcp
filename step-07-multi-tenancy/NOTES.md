# Step 07 notes: multi-tenancy

**Live server:** https://learn-mcp-step-07.muhammadaijaz3333.workers.dev/mcp

## What I built and why

- Most companies share one schema, protected by row-level security. An enterprise tier gets its own Neon database: a separate free project, because my main project was at its branch limit. Details are in [TENANCY.md](TENANCY.md).
- The company and role come only from the sign-in token, checked on every request. No tool accepts a company or user ID.
- A tenant router sends each company to its own database, and refuses the call if that database isn't set up. Query caching is off on both Hyperdrive configs.
- New tools: `list_my_companies`, `get_company_settings`, `update_company_settings`, `invite_member`, `remove_member`.

## How to run

`npm install`, `npm run dev`, `npm test`. `npm run db:migrate:all` migrates both databases.

## Evidence

263 tests pass, including 16 cross-tenant tests. Five planted leak bugs were each caught (see TENANCY.md). In the screenshots, a shared-tier company (`claude.png`) and a dedicated-tier company (`chatgpt.png`) each see only their own orders, and the server rejects a request for another company's `org_id`.

## Reflection

- **What I learned:** Every company's data is confidential, so no one outside the company should ever be able to see it.
- **What was hard and how I got past it:** My Neon project was at its branch limit, so I created a new free project for the enterprise database.
- **What I will learn next on my own:** pgvector, for the next step.