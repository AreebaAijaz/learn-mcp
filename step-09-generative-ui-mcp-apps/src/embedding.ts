// EMBEDDINGS (book lesson 19.13, field guide F4): text in, a list of 1,024
// numbers out, so that texts with similar meaning get similar numbers.
//
// No Worker-only imports here, so the Worker (src/embedder.ts), the Node
// scripts (npm run embed, npm run eval:retrieval) and the tests share this one
// file: one model name, one dimension check, one test embedder.
//
// WHY THE QUESTION AND THE PASSAGES MUST USE THE SAME MODEL: each model draws
// its own map of meaning. Two models can both give 1,024 numbers, yet the
// same position means different things in each, so comparing a bge-m3 vector
// with another model's vector gives random rankings. That is why every stored
// vector records its model, and every search compares only vectors from the
// model it embedded the question with.

/** The book's model: bge-m3 on Workers AI. Multilingual, 1,024 dimensions. */
export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
/** The deterministic stand-in for tests and CI (testEmbedder below). */
export const TEST_EMBEDDING_MODEL = "test-hash-v1";
/** The length of every vector. The column type is vector(1024) to match. */
export const EMBEDDING_DIMENSIONS = 1024;

export type EmbeddingModel = typeof EMBEDDING_MODEL | typeof TEST_EMBEDDING_MODEL;

export interface Embedder {
  /** Stored beside every vector this embedder makes. */
  readonly model: EmbeddingModel;
  /** One vector per text, in the same order. */
  embed(texts: readonly string[]): Promise<number[][]>;
}

/** The model returned something other than one 1,024-number vector per text. */
export class EmbeddingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmbeddingError";
  }
}

/**
 * Fails LOUDLY unless there is exactly one vector per text, each with 1,024
 * finite numbers. A wrong-length vector would be refused by the vector(1024)
 * column anyway, but only after the work was done, and a NaN would quietly
 * break every distance it touches. Better to stop here, with a clear reason.
 */
export function checkVectors(vectors: unknown, expected: number, model: string): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== expected) {
    const got = Array.isArray(vectors) ? vectors.length : typeof vectors;
    throw new EmbeddingError(`${model} returned ${got} vectors for ${expected} texts.`);
  }
  vectors.forEach((v: unknown, i) => {
    if (!Array.isArray(v) || v.length !== EMBEDDING_DIMENSIONS) {
      const got = Array.isArray(v) ? `${v.length} numbers` : typeof v;
      throw new EmbeddingError(`${model} returned ${got} for text ${i + 1}, not ${EMBEDDING_DIMENSIONS} numbers.`);
    }
    if (!v.every((x: unknown) => typeof x === "number" && Number.isFinite(x))) {
      throw new EmbeddingError(`${model} returned a vector with a value that is not a finite number (text ${i + 1}).`);
    }
  });
  return vectors as number[][];
}

/** Calls `run` on batches of at most `size` texts and joins the results in order. */
export async function inBatches(
  texts: readonly string[],
  size: number,
  run: (batch: string[]) => Promise<number[][]>,
): Promise<number[][]> {
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += size) out.push(...(await run(texts.slice(i, i + size))));
  return out;
}

/** Workers AI takes up to 100 texts per call; smaller batches keep each call quick. */
export const EMBED_BATCH = 20;

/** How pgvector reads a vector from text: [0.1,0.2,...]. Sent as a $n parameter. */
export function toPgVector(v: readonly number[]): string {
  return `[${v.join(",")}]`;
}

/** Cosine similarity, 1 - pgvector's <=> distance. Used by the eval, which ranks in memory. */
export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

// --- The test embedder ------------------------------------------------------------
//
// Deterministic, offline and free: unit tests and CI need no network, no
// Cloudflare login and no API token. It is NOT a model of meaning. It hashes
// each word (and each pair of neighbouring words) into one of the 1,024
// positions, so its similarity is roughly "how many words the two texts
// share". That is enough to test that search, citations, abstaining and
// tenant isolation work, but it misses paraphrases ("refund" vs "money back")
// that bge-m3 catches. So the measured run uses the real model, and the test
// embedder has its own threshold and its own baseline in the question set.

const STOPWORDS = new Set(
  "a an and are as at be by can do does for from get got has have how i if in is it its may me my no not of on or our so that the their them then there they this to up us was we what when which who will with you your".split(
    " ",
  ),
);

/** Lowercase words with simple endings removed ("orders" and "order" match). */
export function testTokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter((w) => w.length > 1 && !STOPWORDS.has(w))
    .map((w) => (w.length > 4 ? w.replace(/(ing|ed|es|s)$/, "") : w));
}

/** FNV-1a: a small, fixed hash, so the same word always lands in the same place. */
function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function hashedVector(text: string): number[] {
  const v = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  const words = testTokens(text);
  const add = (feature: string, weight: number) => {
    const h = fnv1a(feature);
    // The sign spreads collisions out instead of piling them up.
    v[h % EMBEDDING_DIMENSIONS]! += (h & 0x80000000 ? -1 : 1) * weight;
  };
  words.forEach((w, i) => {
    add(w, 1);
    if (i > 0) add(`${words[i - 1]} ${w}`, 0.5);
  });
  // A text with no words still needs a direction: a zero vector has no cosine.
  if (words.length === 0) add("(empty)", 1);
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return v.map((x) => x / norm);
}

/** The deterministic test embedder. Same text in, same 1,024 numbers out, on any machine. */
export const testEmbedder: Embedder = {
  model: TEST_EMBEDDING_MODEL,
  async embed(texts) {
    return checkVectors(texts.map(hashedVector), texts.length, TEST_EMBEDDING_MODEL);
  },
};
