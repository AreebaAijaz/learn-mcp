import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { PolicyFile } from "./embed-core.ts";

/** The sample policy sets in policies/: one folder per company. */
export const POLICY_SETS = ["karakoram", "ravi"] as const;
export type PolicySet = (typeof POLICY_SETS)[number];

/** Reads every .md file of one policy set. Node only: the Workers runtime has no file system. */
export async function readPolicySet(set: PolicySet, root = "policies"): Promise<PolicyFile[]> {
  const dir = join(root, set);
  const files = (await readdir(dir)).filter((f) => f.endsWith(".md")).sort();
  return Promise.all(files.map(async (f) => ({ documentId: f, text: await readFile(join(dir, f), "utf8") })));
}
