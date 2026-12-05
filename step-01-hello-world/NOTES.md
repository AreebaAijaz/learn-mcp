Live MCP URL: https://learn-mcp-step-01.muhammadaijaz3333.workers.dev/mcp

# Step 01: Hello World MCP Server

## What was built
A remote MCP server on Cloudflare Workers with two read-only tools:
- `greet`: takes a name (1 to 100 characters) and returns a greeting.
- `get_time`: returns the current time in UTC, or in a given IANA timezone such as `Asia/Karachi`. An unknown timezone returns a clear error.

## Choices
- The handler (`createMcpHandler`) is created once. A new `McpServer` is built for every request, so requests share no state.
- Zod schemas validate tool inputs and describe outputs.
- No sign-in yet. The URL is public and the tools expose no private data.

## Run, test and deploy
Run these inside `step-01-hello-world/`:
- `npm install`
- `npm run dev` (local server at `http://localhost:8787/mcp`)
- `npm run typecheck`
- `npm test` (sends 20 concurrent `greet` calls and checks that names never mix)
- `npm run deploy`

To inspect it locally: `npx @modelcontextprotocol/inspector`

## Reflection
What I learned: How to build MCP servers and make them live.
What was hard and how I got past it: Everything seemed easy because documentation was available.
What I will learn next on my own: The topics in the next steps.
