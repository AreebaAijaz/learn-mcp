import { describe, expect, it } from "vitest";
import { workersAiEmbedder } from "../src/embedder";
import { checkVectors, cosineSimilarity, EMBEDDING_DIMENSIONS, EmbeddingError, testEmbedder, TEST_EMBEDDING_MODEL } from "../src/embedding";
import { aboveThreshold, MAX_DOCUMENT_CHARS, passageText, PolicyDocumentError, splitDocument } from "../src/retrieval";

// No database and no network: the pieces search by meaning is built from.

describe("the dimension check", () => {
  const good = () => new Array(EMBEDDING_DIMENSIONS).fill(0.01);

  it("accepts one 1,024-number vector per text", () => {
    expect(checkVectors([good(), good()], 2, "m")).toHaveLength(2);
  });

  it("fails loudly on a wrong length, a missing vector or a value that isn't a number", () => {
    expect(() => checkVectors([new Array(768).fill(0)], 1, "m")).toThrow(/768 numbers for text 1, not 1024/);
    expect(() => checkVectors([good()], 2, "m")).toThrow(/1 vectors for 2 texts/);
    expect(() => checkVectors({ data: [] }, 1, "m")).toThrow(EmbeddingError);
    expect(() => checkVectors([[...good().slice(1), Number.NaN]], 1, "m")).toThrow(/not a finite number/);
  });
});

describe("bge-m3 through the AI binding", () => {
  /** A stand-in AI binding that returns `vectors`, so no call leaves the test. */
  const fakeAi = (make: (n: number) => unknown) =>
    ({ run: async (_model: string, input: { text: string[] }) => make(input.text.length) }) as unknown as Ai;

  it("returns the model's vectors when every one has 1,024 numbers", async () => {
    const embedder = workersAiEmbedder(fakeAi((n) => ({ data: Array.from({ length: n }, () => new Array(1024).fill(0.5)) })));
    expect(embedder.model).toBe("@cf/baai/bge-m3");
    const vectors = await embedder.embed(Array.from({ length: 45 }, (_, i) => `text ${i}`));
    expect(vectors).toHaveLength(45); // three batches of at most 20
  });

  it("throws if the model answers with the wrong dimensions or no vectors", async () => {
    await expect(workersAiEmbedder(fakeAi((n) => ({ data: Array.from({ length: n }, () => [1, 2, 3]) }))).embed(["a"])).rejects.toThrow(/3 numbers/);
    await expect(workersAiEmbedder(fakeAi(() => ({ response: "nope" }))).embed(["a"])).rejects.toThrow(/no vectors/);
  });
});

describe("the test embedder", () => {
  it("is deterministic and gives unit-length 1,024-number vectors", async () => {
    const [x, y] = await testEmbedder.embed(["Returns within 14 days", "Returns within 14 days"]);
    expect(testEmbedder.model).toBe(TEST_EMBEDDING_MODEL);
    expect(x).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(x).toEqual(y);
    expect(Math.hypot(...x!)).toBeCloseTo(1, 6);
  });

  it("scores texts that share words above texts that share none", async () => {
    const [q, near, far] = await testEmbedder.embed(["discount for a new customer", "A new customer may get 5% discount", "Fridges have a warranty"]);
    expect(cosineSimilarity(q!, near!)).toBeGreaterThan(cosineSimilarity(q!, far!));
  });

  it("gives an empty text a direction, so its cosine is defined", async () => {
    const [v] = await testEmbedder.embed([""]);
    expect(v!.some((x) => x !== 0)).toBe(true);
  });
});

describe("one passage per rule", () => {
  it("keeps each numbered or bulleted rule with its line number, and the heading as title", () => {
    const doc = splitDocument("returns.md", "# Returns\n\nSome prose.\n1. First rule.\n\n2) Second rule.\n- Third rule.\n## Sub heading\n");
    expect(doc).toEqual({
      title: "Returns",
      rules: [
        { line: 4, content: "First rule." },
        { line: 6, content: "Second rule." },
        { line: 7, content: "Third rule." },
      ],
    });
    expect(passageText(doc.title, doc.rules[0]!.content)).toBe("Returns: First rule.");
  });

  it("names a document without a heading from its file name", () => {
    expect(splitDocument("credit-terms.md", "1. Pay in 30 days.").title).toBe("Credit terms");
  });

  it("refuses documents that are too large, too long per rule, ruleless or badly named", () => {
    expect(() => splitDocument("a.md", "1. x".padEnd(MAX_DOCUMENT_CHARS + 1, "x"))).toThrow(PolicyDocumentError);
    expect(() => splitDocument("a.md", `1. ${"y".repeat(501)}`)).toThrow(/line 1 is 501 characters/);
    expect(() => splitDocument("a.md", "No rules here.")).toThrow(/has no rules/);
    expect(() => splitDocument("a.md", Array.from({ length: 61 }, (_, i) => `${i + 1}. Rule.`).join("\n"))).toThrow(/61 rules/);
    expect(() => splitDocument("Discounts.MD", "1. x")).toThrow(/document_id/);
  });
});

describe("the threshold", () => {
  it("keeps at most k passages at or above it, and none below", () => {
    // Nearest first, as the search returns them.
    const nearest = [{ similarity: 0.9 }, { similarity: 0.8 }, { similarity: 0.5 }, { similarity: 0.49 }];
    expect(aboveThreshold(nearest, 0.5, 3)).toEqual([{ similarity: 0.9 }, { similarity: 0.8 }, { similarity: 0.5 }]);
    expect(aboveThreshold(nearest, 0.5, 2)).toEqual([{ similarity: 0.9 }, { similarity: 0.8 }]);
    expect(aboveThreshold([{ similarity: 0.2 }], 0.5, 3)).toEqual([]);
  });
});
