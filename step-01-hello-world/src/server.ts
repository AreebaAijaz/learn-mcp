import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// One Zod schema per input and output: it gives the TypeScript type, the
// runtime check and the JSON Schema the model reads.
const GreetInput = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .describe("The name of the person to greet, for example \"Areeba\"."),
});

const GreetOutput = z.object({
  greeting: z.string().describe("The greeting text."),
});

const GetTimeInput = z.object({
  timezone: z
    .string()
    .max(64)
    .optional()
    .describe(
      "An IANA timezone name such as \"Asia/Karachi\" or \"Europe/London\". Leave it out for UTC.",
    ),
});

const GetTimeOutput = z.object({
  timezone: z.string().describe("The IANA timezone the time is shown in."),
  iso: z.string().describe("The current moment as an ISO 8601 UTC timestamp."),
  local: z.string().describe("The current date and time in that timezone, human-readable."),
});

/** True if the runtime knows this IANA timezone name. */
function isValidTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

/**
 * The factory. createMcpHandler calls this on EVERY request, so each request
 * gets its own McpServer and nothing is shared between requests or users.
 */
export function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-01", version: "0.1.0" });

  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Say a friendly hello to a person by name. Use this when the user asks you to greet, welcome or say hello to someone.",
      inputSchema: GreetInput,
      outputSchema: GreetOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ name }) => {
      const output = { greeting: `Hello, ${name}! Welcome to Stockroom.` };
      return {
        content: [{ type: "text", text: output.greeting }],
        structuredContent: output,
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Get the current date and time, in UTC or in a given IANA timezone. Use this when the user asks what time or date it is, anywhere in the world.",
      inputSchema: GetTimeInput,
      outputSchema: GetTimeOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ timezone }) => {
      const zone = timezone ?? "UTC";

      // A recoverable error: tell the model what was wrong and how to fix it.
      if (!isValidTimezone(zone)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `"${zone}" is not a known IANA timezone. Use a name like "Asia/Karachi", "America/New_York" or "UTC".`,
            },
          ],
        };
      }

      const now = new Date();
      const output = {
        timezone: zone,
        iso: now.toISOString(),
        local: new Intl.DateTimeFormat("en-GB", {
          timeZone: zone,
          dateStyle: "full",
          timeStyle: "long",
        }).format(now),
      };
      // The local string already ends in "UTC", so only add the zone name for others.
      const text = zone === "UTC" ? `It is ${output.local}.` : `It is ${output.local} (${zone}).`;
      return {
        content: [{ type: "text", text }],
        structuredContent: output,
      };
    },
  );

  return server;
}
