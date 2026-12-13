import type { McpServer } from "@modelcontextprotocol/server";
import { skillEntry, SkillsExtension, type SkillReadResult, type SkillSource } from "@modelcontextprotocol/server/ext/skills";
import { DatabaseUnavailableError, forTenant } from "./db";
import { getReorderPlaybook } from "./inventory";
import { PLAYBOOK_SKILL_NAME, renderPlaybookSkill } from "./playbook";
import type { TenantContext } from "./tenant";
// The shared skill's files, bundled into the Worker as text by the "Text"
// module rule for *.md in wrangler.jsonc. They live in skills/, versioned in
// git next to the tools they describe; SKILL.md's metadata.version says which
// edition this is.
import reviewSkill from "../skills/weekly-reorder-review/SKILL.md";
import reviewChecklist from "../skills/weekly-reorder-review/references/review-checklist.md";

// Skills over MCP (book lessons 20.11 and 20.12). The SDK's SkillsExtension
// (@modelcontextprotocol/server/ext/skills) does the protocol for us:
//   - declares the io.modelcontextprotocol/skills capability;
//   - answers skills/list and skills/get with each skill's entry: the URI of
//     its SKILL.md, its frontmatter, and every file with a SHA-256 digest and
//     size, which is what a client's approval is bound to;
//   - serves every file through resources/read under one skill:// template;
//   - checks each entry we hand it (name matches the folder, description
//     length, digests well formed) before a client sees it.
// What WE decide: which skills THIS caller may see (from the tenant context,
// never from input), what each file says, and the cache scope (below).

/** Every skill URI starts with this: skill://stockroom/<skill>/<file>. */
export const SKILL_BASE_URI = "skill://stockroom/";

/**
 * Caller-dependent answers are never shared: ttlMs 0 (don't keep them) and
 * cacheScope "private" (only for this caller). It covers skills/list,
 * skills/get and every skill file read. The shared skill's files are the same
 * for everyone, but the LIST they appear in is per company, and one template
 * serves all files, so the whole extension stays private.
 */
export const SKILL_CACHE_HINT = { ttlMs: 0, cacheScope: "private" } as const;

/** One skill this caller may see: its folder name and how to build its files. */
interface SkillDefinition {
  /** The folder under skill://stockroom/, equal to the frontmatter name. */
  readonly name: string;
  /**
   * Its files for THIS caller, keyed by path inside the folder ("SKILL.md",
   * "references/x.md"), or null when this caller has no such skill.
   */
  files(tenant: TenantContext): Promise<Record<string, string> | null>;
}

/**
 * Git on Windows may check text files out with CRLF line endings. The skill
 * parser needs "---\n" at the start, and the digests must not depend on how a
 * file was checked out, so every file is served with LF endings.
 */
const lf = (text: string) => text.replace(/\r\n/g, "\n");

/** The shared weekly-reorder-review skill: the same for every company, holding no company's data. */
export const WEEKLY_REORDER_REVIEW: SkillDefinition = {
  name: "weekly-reorder-review",
  files: async () => ({ "SKILL.md": lf(reviewSkill), "references/review-checklist.md": lf(reviewChecklist) }),
};

/**
 * The reorder-playbook skill, built for the CALLER'S company from its row in
 * inventory.reorder_playbook (src/playbook.ts). The company is tenant.orgId,
 * from the verified token; nothing in any request can name another company.
 * A company with no playbook has no such skill.
 */
export const REORDER_PLAYBOOK: SkillDefinition = {
  name: PLAYBOOK_SKILL_NAME,
  files: async (tenant) => {
    const playbook = await forTenant(tenant, (db) => getReorderPlaybook(db, tenant.orgId), { readOnly: true });
    return playbook ? { "SKILL.md": renderPlaybookSkill(playbook) } : null;
  },
};

/** Every skill this server knows. Each one decides from the tenant whether, and what, this caller sees. */
const SKILLS: readonly SkillDefinition[] = [WEEKLY_REORDER_REVIEW, REORDER_PLAYBOOK];

/** The skill:// URI of a file in a skill's folder. */
const fileUri = (skill: string, path: string) => `${SKILL_BASE_URI}${skill}/${path}`;

/**
 * A SkillSource for ONE request. createServer builds a new one per request
 * with that request's tenant, so a skill can only be built for the caller's
 * own company, and nothing is kept between requests: every call rebuilds the
 * entries from the files (and the playbook from Neon), so the digests always
 * match what resources/read returns.
 */
function sourceFor(tenant: TenantContext): SkillSource {
  /** The definition whose folder contains `uri`, and the path inside it. */
  const locate = (uri: string) => {
    const def = SKILLS.find((d) => uri.startsWith(`${SKILL_BASE_URI}${d.name}/`));
    return def ? { def, path: uri.slice(`${SKILL_BASE_URI}${def.name}/`.length) } : undefined;
  };
  /** One skill's entry (frontmatter, digests, sizes) for this caller, or undefined if they have none. */
  const entryOf = async (def: SkillDefinition) => {
    const files = await def.files(tenant);
    return files ? skillEntry(def.name, files, { baseUri: SKILL_BASE_URI }) : undefined;
  };

  return {
    async list() {
      const entries = await Promise.all(
        SKILLS.map(async (def) => {
          try {
            return await entryOf(def);
          } catch (err) {
            // If Neon is briefly unreachable, still list the shared skill;
            // the playbook comes back on the next list (ttlMs is 0).
            if (err instanceof DatabaseUnavailableError) {
              console.error("skill left out of skills/list", { skill: def.name, reason: err.reason });
              return undefined;
            }
            throw err;
          }
        }),
      );
      return { skills: entries.filter((e) => e !== undefined) };
    },
    async get(uri) {
      const found = locate(uri);
      if (!found || found.path !== "SKILL.md") return undefined;
      return entryOf(found.def);
    },
    async read(uri): Promise<SkillReadResult | undefined> {
      const found = locate(uri);
      if (!found) return undefined;
      const text = (await found.def.files(tenant))?.[found.path];
      return text === undefined ? undefined : { text, mimeType: "text/markdown" };
    },
  };
}

/** Serves this caller's skills on `server`. Called once per request, before the server connects. */
export function registerSkills(server: McpServer, tenant: TenantContext): void {
  new SkillsExtension({ source: sourceFor(tenant), baseUri: SKILL_BASE_URI, cacheHint: SKILL_CACHE_HINT }).attach(server);
}

