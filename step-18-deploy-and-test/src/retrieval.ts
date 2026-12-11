// RETRIEVAL RULES (book lessons 19.13 to 19.16) shared by the Worker's tools,
// npm run embed and npm run eval:retrieval, so the measured search and the
// served search split documents, compose texts and abstain the same way.
// No Worker-only imports: Node runs this file too.
import { EMBEDDING_MODEL, TEST_EMBEDDING_MODEL, type EmbeddingModel } from "./embedding.ts";

/**
 * THE THRESHOLD: the lowest cosine similarity a passage needs to be offered.
 * Below it the search ABSTAINS, so the model says the policies don't cover the
 * question instead of quoting the closest wrong rule (lesson 19.15).
 *
 * Each model has its own scale, so each has its own threshold. Tune the
 * bge-m3 one with `npm run eval:retrieval` (it prints the similarities that
 * separate answerable questions from off-topic ones) and record your choice
 * in NOTES.md.
 */
export const POLICY_THRESHOLDS: Record<EmbeddingModel, number> = {
  [EMBEDDING_MODEL]: 0.5,
  [TEST_EMBEDDING_MODEL]: 0.2,
};

/** The same idea for find_products, whose short queries score lower against descriptions. */
export const PRODUCT_THRESHOLDS: Record<EmbeddingModel, number> = {
  [EMBEDDING_MODEL]: 0.45,
  [TEST_EMBEDDING_MODEL]: 0.15,
};

/** search_sales_policy returns at most this many passages. */
export const POLICY_TOP_K = 3;

// --- Splitting a document into passages -----------------------------------------

/** Limits for one document, so one call can't flood the database or the embedder. */
export const MAX_DOCUMENT_CHARS = 20_000;
export const MAX_RULES = 60;
export const MAX_RULE_CHARS = 500;

/** A document that can't be split: the message says what to fix. */
export class PolicyDocumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PolicyDocumentError";
  }
}

export interface PolicyRule {
  /** The rule's line number in the document as written: the citation. */
  line: number;
  /** The rule's text, without its number or bullet. */
  content: string;
}

export interface SplitDocument {
  title: string;
  rules: PolicyRule[];
}

/** discounts.md, credit-terms.md: lowercase words joined by '-', ending in .md. */
export const DOCUMENT_ID = /^[a-z0-9][a-z0-9-]{0,58}\.md$/;

const HEADING = /^\s{0,3}#{1,6}\s+(.*\S)\s*$/;
/** "1. ...", "2) ...", "- ..." or "* ...": one rule per line. */
const RULE = /^\s*(?:\d{1,3}[.)]|[-*])\s+(.*\S)\s*$/;

/**
 * ONE PASSAGE PER RULE: each numbered or bulleted line becomes one passage,
 * with its line number in the document, so every answer can cite exactly the
 * rule it came from. The first heading is the title; other lines (blank
 * lines, headings, prose) are not rules and are not searched.
 */
export function splitDocument(documentId: string, text: string): SplitDocument {
  if (!DOCUMENT_ID.test(documentId)) {
    throw new PolicyDocumentError("document_id must be lowercase letters, digits and '-', ending in .md, like discounts.md.");
  }
  if (text.length > MAX_DOCUMENT_CHARS) {
    throw new PolicyDocumentError(
      `The document is ${text.length} characters, more than the ${MAX_DOCUMENT_CHARS} allowed. Split it into smaller documents, such as one per topic.`,
    );
  }
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let title: string | undefined;
  const rules: PolicyRule[] = [];
  lines.forEach((raw, i) => {
    const heading = HEADING.exec(raw);
    if (heading) {
      title ??= heading[1]!;
      return;
    }
    const rule = RULE.exec(raw);
    if (!rule) return;
    const content = rule[1]!;
    if (content.length > MAX_RULE_CHARS) {
      throw new PolicyDocumentError(`The rule on line ${i + 1} is ${content.length} characters, more than the ${MAX_RULE_CHARS} allowed. Split it into shorter rules.`);
    }
    rules.push({ line: i + 1, content });
  });
  if (rules.length === 0) {
    throw new PolicyDocumentError('The document has no rules. Write one rule per line, numbered ("1. ...") or bulleted ("- ...").');
  }
  if (rules.length > MAX_RULES) {
    throw new PolicyDocumentError(`The document has ${rules.length} rules, more than the ${MAX_RULES} allowed. Split it into smaller documents.`);
  }
  return { title: (title ?? titleFromId(documentId)).slice(0, 200), rules };
}

/** credit-terms.md -> "Credit terms" */
function titleFromId(documentId: string): string {
  const words = documentId.replace(/\.md$/, "").replaceAll("-", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * What gets EMBEDDED for a rule: the document's title, then the rule. The
 * title gives a short rule its topic ("Returns: Every return needs the
 * original invoice number."). Only the rule itself is stored and cited.
 */
export const passageText = (title: string, content: string) => `${title}: ${content}`;

/** What gets embedded for a product: its name, then its description. */
export const productText = (name: string, description: string) => `${name}: ${description}`;

// --- Cite or abstain ------------------------------------------------------------------

export interface Scored {
  similarity: number;
}

/**
 * Keeps the nearest passages at or above the threshold. An empty result means
 * ABSTAIN. The served search (SQL, pgvector) and the measured one (the eval,
 * in memory) both end here, so they abstain on exactly the same rule.
 */
export function aboveThreshold<T extends Scored>(nearest: readonly T[], threshold: number, k: number): T[] {
  return nearest.filter((p) => p.similarity >= threshold).slice(0, k);
}

/** A similarity rounded for people: three decimals. */
export const roundSimilarity = (s: number) => Math.round(s * 1000) / 1000;
