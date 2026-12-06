Live MCP URL: https://learn-mcp-step-02.muhammadaijaz3333.workers.dev/mcp

# Step 02: Designing Good Tools

## What was built
A notes toolset for Stockroom's sales reps, stored in Cloudflare Workers KV (namespace `learn-mcp-step-02-notes`, bound as `NOTES`):
- `list_notes`: a page of short summaries (account, title, tag, date), newest first across pages, with a cursor for the next page.
- `get_note`: one note in full, by ID.
- `create_note`: saves a note with an account, title, body and tag (`call`, `meeting`, `follow_up`, `order` or `general`).
- `delete_note`: permanently deletes one note by ID.

## Choices
- Notes live in KV, not in the Worker's memory. Many copies of the Worker answer calls, so memory would lose notes between calls.
- Each note is stored under two keys: `note:<id>` for reading and deleting by ID, and `index:<newest-first number>:<id>` so KV's sorted listing returns the newest notes first on every page.
- Tight Zod schemas (required fields, length limits, an enum for tags) with error messages that say how to fix a bad call.
- Every tool returns `structuredContent` plus a short text summary. Note text is labelled as user data, not instructions.
- Annotations: `list_notes` and `get_note` are read-only; `delete_note` is destructive.
- Errors are returned with `isError` and a next step (for example "call list_notes to find the right ID"), never thrown.
- A deliberately bad tool (`src/bad-design.ts`, never registered) is compared with `create_note` in `tool-design-comparison.md`.

## Run, test and deploy
Run these inside `step-02-tool-design/`:
- `npm install`
- `npm run dev` (local server at `http://localhost:8787/mcp`)
- `npm run typecheck`
- `npm test` (6 tests: create, read, list and delete; not-found and invalid-input errors; annotations; newest first across pages; 20 concurrent creates)
- `npm run deploy`

## Tool selection testing
Five prompts, each in a new chat, without naming any tool:
1. "I just got off the phone with Ali at Karachi Foods. He wants the new price list before Friday. Can you write that down so I don't forget?" → `create_note`
2. "What have I written down about my customers lately?" → `list_notes`
3. "Show me everything in my note about the Karachi Foods price list." → `list_notes`, then `get_note`
4. "Log a meeting with Lahore Traders: they want to order 200 cartons next month." → `create_note`
5. "I don't need the Karachi Foods price list reminder any more, please get rid of it." → `list_notes`, then `delete_note`

**Claude:** with memory on, only 2 of 5 worked. Claude's own memory took prompt 1 ("write that down so I don't forget"), so no note was saved and prompts 3 and 5 failed too. With memory off, 5 of 5 worked. In Auto mode Claude deleted without asking, even with "Needs approval", so I set `delete_note` to "Always ask". Claude's permissions page sorted my tools into read-only and write/delete groups, which shows the annotations work.

**ChatGPT:** 4 of 5 worked. Prompt 5 went to ChatGPT's own automations because of the word "reminder". I added "reminder" and "get rid of" to the `list_notes` and `delete_note` descriptions and redeployed, but ChatGPT still chose its automations. With the Stockroom Step 02 connector selected in the chat, it called `delete_note` correctly.

**Finding:** tool names and descriptions are search keys, and a host's built-in features (Claude's memory, ChatGPT's automations) compete with my tools for the same words. Good descriptions help, but they can't always beat a built-in feature.

## Reflection
What I learned: When I deleted a note in one app, the change showed up in the other app too, because Claude and ChatGPT both use the same server and the same KV store.
What was hard and how I got past it: The apps' built-in features (Claude's memory, ChatGPT's automations) took over instead of my tools. Switching off memory fixed Claude; in ChatGPT, selecting the Stockroom connector in the chat fixed it.
What I will learn next on my own: I will revise the Agent Factory book's lessons on this topic (17.2 on how the model picks a tool, and 17.3 on errors).
