// Sets BETTER_AUTH_SECRET on the deployed learn-mcp-step-21 Workers (production
// AND staging) by copying
// it from step 17's .dev.vars, without ever printing it.
//
// Why copy instead of generating a new one: step 19 shares step 13's D1
// database (users, companies, and Better Auth's signing keys, which are
// encrypted with this secret) with steps 13 to 18, so it must be the SAME value.
//
// The value goes to `wrangler secret put` on its standard input, never on the
// command line (which other processes can see) and never to the terminal.
// Run it yourself: npm run set-auth-secret
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";

const SOURCE = "../step-17-testing-and-observability/.dev.vars";
const WORKERS = ["learn-mcp-step-21", "learn-mcp-step-21-staging"];

if (!existsSync(SOURCE)) {
  console.error(`Cannot find ${SOURCE}. Run this from step-21-capstone-mcp-app/.`);
  process.exit(2);
}
const secret = parseEnv(readFileSync(SOURCE, "utf8")).BETTER_AUTH_SECRET;
if (!secret) {
  console.error(`BETTER_AUTH_SECRET is not set in ${SOURCE}. Nothing was changed.`);
  process.exit(2);
}

// One Worker after the other, each from its own standard input.
for (const worker of WORKERS) {
  const code = await new Promise<number>((resolve) => {
    const child = spawn("npx", ["wrangler", "secret", "put", "BETTER_AUTH_SECRET", "--name", worker], {
      stdio: ["pipe", "inherit", "inherit"],
      shell: process.platform === "win32", // npx is npx.cmd on Windows
    });
    child.stdin.end(secret);
    child.on("exit", (c) => resolve(c ?? 1));
  });
  if (code !== 0) process.exit(code);
  console.log(`BETTER_AUTH_SECRET set on ${worker} (copied from step 17, length ${secret.length}; value not shown).`);
}
