import { spawnSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// Step 17: runs scripts/check-architecture.sh (ARCHITECTURE.md) on this step,
// and on throwaway copies with one boundary crossed each, so a rule that
// stops catching its crossing fails here, not silently in CI.

const STEP = process.cwd();
const SCRIPT = join(STEP, "scripts", "check-architecture.sh");

// On Windows, a bare "bash" from Node finds C:\Windows\System32\bash.exe (WSL)
// before PATH, which can't read D:\ paths. Use Git Bash there, as CI uses bash.
const GIT_BASH = "C:/Program Files/Git/bin/bash.exe";
const BASH = process.platform === "win32" && existsSync(GIT_BASH) ? GIT_BASH : "bash";
const posix = (path: string) => path.replace(/\\/g, "/");

function check(root: string) {
  const run = spawnSync(BASH, [posix(SCRIPT), posix(root)], { encoding: "utf8" });
  return { status: run.status, output: `${run.stdout}${run.stderr}` };
}

const copies: string[] = [];
function copyOfStep(): string {
  const root = mkdtempSync(join(tmpdir(), "arch-check-"));
  copies.push(root);
  cpSync(join(STEP, "src"), join(root, "src"), { recursive: true });
  cpSync(join(STEP, "widgets"), join(root, "widgets"), { recursive: true });
  return root;
}
afterEach(() => {
  for (const root of copies.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("architecture check", () => {
  it("passes on this step's code", () => {
    const { status, output } = check(STEP);
    expect(output).toContain("Architecture check passed");
    expect(status).toBe(0);
  });

  // One crossing per rule, each added to a file the rule does not allow.
  const crossings: Array<[rule: string, file: string, line: string]> = [
    ["R1", "src/sales.ts", 'import { Client } from "pg";'],
    ["R2", "src/orders.ts", 'const tx = "BEGIN";'],
    ["R2", "src/orders.ts", "const q = \"SELECT set_config('app.tenant_id', $1, true)\";"],
    // Step 20: the webhook's billing lookup setting belongs to db.ts alone.
    ["R2", "src/billing.ts", "const q = \"SELECT set_config('app.billing_lookup', $1, true)\";"],
    ["R3", "src/server.ts", 'const stub = env.USER_STATE.getByName("org:x:user:y");'],
    ["R4", "src/server.ts", 'const cached = env.SETTINGS.get("anything");'],
    ["R4", "src/orders.ts", "const key = `org:${orgId}:orders`;"],
    ["R5", "src/server.ts", "const ListThingsInput = z.object({ orgId: z.string() });"],
    ["R6", "src/orders.ts", "const s = env.BETTER_AUTH_SECRET;"],
    // Step 20: Stripe's key only in src/stripe.ts.
    ["R6", "src/billing.ts", "const k = env.STRIPE_SECRET_KEY;"],
    ["R3", "src/billing.ts", 'const meter = env.USAGE_METER.getByName("org:x");'],
    ["R7", "widgets/shared.tsx", 'import { forTenant } from "../src/db";'],
  ];
  it.each(crossings)("fails %s for a crossing in %s", (rule, file, line) => {
    const root = copyOfStep();
    appendFileSync(join(root, file), `\n${line}\n`);
    const { status, output } = check(root);
    expect(status).toBe(1);
    // Names the rule, the file and a line number.
    expect(output).toMatch(new RegExp(`FAIL \\[${rule}\\] ${file.replace(/\./g, "\\.")}:\\d+`));
  });

  it("fails, not passes, when a folder it must search is missing", () => {
    const root = copyOfStep();
    rmSync(join(root, "widgets"), { recursive: true });
    const { status, output } = check(root);
    expect(status).toBe(2);
    expect(output).toContain("folder 'widgets' is missing");
  });
});
