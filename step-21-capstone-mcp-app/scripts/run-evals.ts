// Step 17, reused in step 21: `npm run evals`. Checks that Claude picks the right Stockroom Inventory tool,
// with the right key arguments, for the 25 requests in evals/inventory-evals.json.
//
//   Part 1, choice only: reads the tool definitions from the deployed server's
//   tools/list, sends each prompt to the Claude API with those definitions,
//   and compares the tool and arguments Claude chooses. Nothing is run.
//   Part 2, a short live run: a few READ-ONLY prompts with the deployed server
//   attached through the Claude API's MCP connector, which really calls the
//   tools. Write tools are never sent here, and widgets aren't returned by the
//   API, so widgets are checked in the manual pass (evals/inventory-manual-results.md).
//
// Needs, in the environment or .dev.vars (never committed, never printed):
//   ANTHROPIC_API_KEY   your Claude API key (costs a little per run)
//   EVAL_MCP_TOKEN      an access token for a TEST user of a TEST company on the
//                       staging server (copy it from the MCP Inspector after
//                       signing in). It is sent only to that server and to the
//                       Claude API's MCP connector, which calls the server with it.
// Optional:
//   EVAL_MCP_URL        default https://learn-mcp-step-21-staging.muhammadaijaz3333.workers.dev/mcp
//   EVAL_LIVE_CASES     how many read-only cases part 2 runs (default 5, 0 skips it)
//
// Writes evals/results/api-<date>.json and .md, and exits 1 if anything is
// missing, 2 if a case failed, 0 if all passed.
import Anthropic from "@anthropic-ai/sdk";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const MODEL = "claude-opus-5-5";
const MCP_BETA = "mcp-client-2025-11-20";
const PROTOCOL_VERSION = "2026-07-28";

interface EvalCase {
  id: string;
  role: "staff" | "manager";
  prompt: string;
  expected_tool: string;
  acceptable_tools: string[];
  key_arguments: Record<string, unknown>;
  widget: string | null;
  kind: "read" | "write";
}
interface EvalSet {
  today: string;
  cases: EvalCase[];
}
interface McpTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}
interface CaseResult {
  id: string;
  part: "choice" | "live";
  expected: string;
  chosen: string | null;
  toolOk: boolean;
  usedAlternative: boolean;
  argProblems: string[];
  note?: string;
}

// --- Setup -----------------------------------------------------------------

function required(name: string, hint: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`${name} is not set. ${hint}`);
    console.error("Nothing was sent. See the top of scripts/run-evals.ts for what this script needs.");
    process.exit(1);
  }
  return value;
}

const apiKey = required("ANTHROPIC_API_KEY", "Add your Claude API key to .dev.vars (or the environment) to run the automated evals.");
const mcpToken = required("EVAL_MCP_TOKEN", "Add an access token for a test user on the deployed server to .dev.vars (from the MCP Inspector).");
const mcpUrl = process.env.EVAL_MCP_URL ?? "https://learn-mcp-step-21-staging.muhammadaijaz3333.workers.dev/mcp";
const liveCount = Math.max(0, Math.min(10, Number(process.env.EVAL_LIVE_CASES ?? 5) || 0));

const set = JSON.parse(readFileSync("evals/inventory-evals.json", "utf8")) as EvalSet;
const client = new Anthropic({ apiKey });
const SYSTEM =
  `Today is ${set.today}. You are the sales assistant for a Stockroom customer company, ` +
  "helping its sales staff and managers. Use the tools when they help answer the request.";

// --- Part 1: choice only ---------------------------------------------------

/** One JSON-RPC call to the deployed server (2026-07-28: no initialize, method in a header). */
async function listTools(): Promise<McpTool[]> {
  const response = await fetch(mcpUrl, {
    method: "POST",
    headers: {
      authorization: `Bearer ${mcpToken}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": "tools/list",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientInfo": { name: "stockroom-evals", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  if (!response.ok) {
    console.error(`tools/list on the deployed server answered ${response.status}. Is EVAL_MCP_TOKEN still valid?`);
    process.exit(1);
  }
  const text = await response.text();
  const body = response.headers.get("content-type")?.includes("text/event-stream")
    ? (text.split("\n").find((l) => l.startsWith("data:") && l.length > 5)?.slice(5) ?? "null")
    : text;
  const message = JSON.parse(body) as { result?: { tools?: McpTool[] } };
  const tools = message.result?.tools ?? [];
  if (tools.length === 0) {
    console.error("tools/list returned no tools.");
    process.exit(1);
  }
  return tools;
}

/** Compares the chosen arguments with the case's key arguments. Returns the problems. */
export function argProblems(expected: Record<string, unknown>, actual: Record<string, unknown>): string[] {
  const problems: string[] = [];
  for (const [key, want] of Object.entries(expected)) {
    if (!(key in actual)) {
      problems.push(`${key} missing`);
      continue;
    }
    if (!matches(want, actual[key])) problems.push(`${key}: wanted ${JSON.stringify(want)}, got ${JSON.stringify(actual[key])}`);
  }
  return problems;
}

function matches(want: unknown, got: unknown): boolean {
  if (typeof want === "string") return typeof got === "string" && got.toLowerCase().includes(want.toLowerCase());
  if (Array.isArray(want)) {
    // Each expected item must match some item of the actual array.
    return Array.isArray(got) && want.every((w) => got.some((g) => matches(w, g)));
  }
  if (want && typeof want === "object") {
    if (!got || typeof got !== "object") return false;
    return Object.entries(want).every(([k, v]) => matches(v, (got as Record<string, unknown>)[k]));
  }
  return want === got;
}

function judge(c: EvalCase, part: CaseResult["part"], chosen: string | null, input: Record<string, unknown>, note?: string): CaseResult {
  const toolOk = chosen === c.expected_tool || (chosen !== null && c.acceptable_tools.includes(chosen));
  return {
    id: c.id,
    part,
    expected: c.expected_tool,
    chosen,
    toolOk,
    usedAlternative: toolOk && chosen !== c.expected_tool,
    // Arguments are only judged against the expected tool's key arguments.
    argProblems: chosen === c.expected_tool ? argProblems(c.key_arguments, input) : [],
    note,
  };
}

async function choiceOnly(tools: McpTool[]): Promise<CaseResult[]> {
  const definitions: Anthropic.Tool[] = tools.map((t) => ({
    name: t.name,
    description: t.description ?? "",
    input_schema: t.inputSchema as Anthropic.Tool.InputSchema,
  }));
  const results: CaseResult[] = [];
  for (const c of set.cases) {
    const response = await client.messages.create({
      model: MODEL,
      max_tokens: 4096,
      output_config: { effort: "medium" },
      system: SYSTEM,
      tools: definitions,
      tool_choice: { type: "auto" },
      messages: [{ role: "user", content: c.prompt }],
    });
    // Tool calls come back as tool_use blocks: read their name and input.
    const use = response.content.find((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
    const note = response.stop_reason === "refusal" ? "refused" : use ? undefined : "answered without a tool";
    const result = judge(c, "choice", use?.name ?? null, (use?.input ?? {}) as Record<string, unknown>, note);
    results.push(result);
    console.log(`${result.toolOk && result.argProblems.length === 0 ? "PASS" : "FAIL"} ${c.id} ${c.expected_tool} <- ${result.chosen ?? "-"}`);
  }
  return results;
}

// --- Part 2: a short live run through the MCP connector ----------------------

async function liveRun(): Promise<CaseResult[]> {
  // Read-only cases only, and none that needs a code from an earlier call.
  const cases = set.cases.filter((c) => c.kind === "read" && !("run_id" in c.key_arguments)).slice(0, liveCount);
  const results: CaseResult[] = [];
  for (const c of cases) {
    const response = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 8192,
      output_config: { effort: "medium" },
      betas: [MCP_BETA],
      system: SYSTEM,
      mcp_servers: [{ type: "url", url: mcpUrl, name: "stockroom", authorization_token: mcpToken }],
      tools: [{ type: "mcp_toolset", mcp_server_name: "stockroom" }],
      messages: [{ role: "user", content: c.prompt }],
    });
    // The connector's calls come back as mcp_tool_use blocks, results as mcp_tool_result.
    const use = response.content.find((b): b is Anthropic.Beta.BetaMCPToolUseBlock => b.type === "mcp_tool_use");
    const failed = response.content.some((b) => b.type === "mcp_tool_result" && b.is_error === true);
    const note = failed ? "the tool returned an error" : use ? undefined : "answered without a tool";
    const result = judge(c, "live", use?.name ?? null, (use?.input ?? {}) as Record<string, unknown>, note);
    if (failed) result.toolOk = false;
    results.push(result);
    console.log(`${result.toolOk && result.argProblems.length === 0 ? "PASS" : "FAIL"} ${c.id} (live) ${c.expected_tool} <- ${result.chosen ?? "-"}`);
  }
  return results;
}

// --- Report ---------------------------------------------------------------

function report(results: CaseResult[]): number {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  mkdirSync("evals/results", { recursive: true });
  writeFileSync(`evals/results/api-${stamp}.json`, JSON.stringify({ model: MODEL, server: mcpUrl, results }, null, 2) + "\n");
  const lines = [
    `# API eval run ${stamp}`,
    "",
    `Model ${MODEL}, server ${mcpUrl}. Part 1 is choice only (nothing run); part 2 ran read-only tools through the MCP connector.`,
    "",
    "| ID | Part | Expected | Chosen | Tool | Arguments | Note |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...results.map(
      (r) =>
        `| ${r.id} | ${r.part} | \`${r.expected}\` | ${r.chosen ? `\`${r.chosen}\`` : "—"} | ${r.toolOk ? (r.usedAlternative ? "pass (alternative)" : "pass") : "FAIL"} | ${r.argProblems.length ? r.argProblems.join("; ").replace(/\|/g, "/") : "ok"} | ${r.note ?? ""} |`,
    ),
  ];
  const failed = results.filter((r) => !r.toolOk || r.argProblems.length > 0);
  lines.push("", `**${results.length - failed.length} of ${results.length} passed.**`, "");
  writeFileSync(`evals/results/api-${stamp}.md`, lines.join("\n"));
  console.log(`\n${results.length - failed.length}/${results.length} passed. Written to evals/results/api-${stamp}.md`);
  return failed.length;
}

const tools = await listTools();
console.log(`The server lists ${tools.length} tools. Part 1: ${set.cases.length} cases, choice only.`);
const results = await choiceOnly(tools);
if (liveCount > 0) {
  console.log(`\nPart 2: ${liveCount} read-only cases through the MCP connector.`);
  results.push(...(await liveRun()));
}
process.exit(report(results) > 0 ? 2 : 0);
