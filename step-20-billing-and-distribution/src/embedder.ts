import { env } from "cloudflare:workers";
import { z } from "zod";
import { checkVectors, EMBED_BATCH, EMBEDDING_MODEL, inBatches, testEmbedder, type Embedder } from "./embedding";

/** What bge-m3 returns for { text: [...] }: one vector per text in `data`. */
const BgeM3Output = z.object({ data: z.array(z.array(z.number())) });

/**
 * bge-m3 through the Worker's AI binding (wrangler.jsonc "ai"). No API token:
 * the binding is the Worker's own permission. Every reply is checked: exactly
 * one vector per text, each with 1,024 finite numbers, or it throws.
 */
export function workersAiEmbedder(ai: Ai): Embedder {
  return {
    model: EMBEDDING_MODEL,
    async embed(texts) {
      return inBatches(texts, EMBED_BATCH, async (batch) => {
        const reply = BgeM3Output.safeParse(await ai.run(EMBEDDING_MODEL, { text: batch }));
        if (!reply.success) throw new Error(`${EMBEDDING_MODEL} returned no vectors.`);
        return checkVectors(reply.data.data, batch.length, EMBEDDING_MODEL);
      });
    },
  };
}

/**
 * The embedder for this Worker. EMBEDDER=test is set only by vitest.config.ts,
 * so the tests run offline; a deployed Worker has no EMBEDDER and always uses
 * bge-m3. The choice can't mix models: every stored vector names its model,
 * and searches compare only vectors from the model they used.
 */
export function workerEmbedder(): Embedder {
  return env.EMBEDDER === "test" ? testEmbedder : workersAiEmbedder(env.AI);
}
