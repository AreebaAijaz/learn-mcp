// bge-m3 over the Workers AI REST API, for scripts that run on your machine
// (npm run embed, npm run eval:retrieval). The Worker itself uses its AI
// binding instead and needs no token.
//
// The token is WORKERS_AI_API_TOKEN, read from the git-ignored .env.workers-ai.
// Not CLOUDFLARE_API_TOKEN: Wrangler picks that name up from the environment
// for deploys too, and this token should only be able to run Workers AI.
import { checkVectors, EMBED_BATCH, EMBEDDING_MODEL, inBatches, type Embedder } from "../src/embedding.ts";

export function restEmbedder(env: NodeJS.ProcessEnv = process.env): Embedder {
  const token = env.WORKERS_AI_API_TOKEN;
  const account = env.WORKERS_AI_ACCOUNT_ID;
  if (!token || !account) {
    throw new Error(
      "WORKERS_AI_API_TOKEN and WORKERS_AI_ACCOUNT_ID are not set. Put them in .env.workers-ai (git-ignored; see .env.example), or use --embedder test.",
    );
  }
  if (!/^[0-9a-f]{32}$/.test(account)) throw new Error("WORKERS_AI_ACCOUNT_ID must be your 32-character Cloudflare account ID.");
  const url = `https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${EMBEDDING_MODEL}`;
  return {
    model: EMBEDDING_MODEL,
    async embed(texts) {
      return inBatches(texts, EMBED_BATCH, async (batch) => {
        const response = await fetch(url, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ text: batch }),
        });
        // Never print the token; the status and Cloudflare's error codes are enough.
        const body = (await response.json().catch(() => null)) as { success?: boolean; result?: { data?: unknown }; errors?: { code: number; message: string }[] } | null;
        if (!response.ok || !body?.success) {
          const why = body?.errors?.map((e) => `${e.code} ${e.message}`).join("; ") ?? "no details";
          throw new Error(`Workers AI refused the request (HTTP ${response.status}: ${why}). Check the token has Workers AI permission.`);
        }
        return checkVectors(body.result?.data, batch.length, EMBEDDING_MODEL);
      });
    },
  };
}
