import { createNotesHandler } from "./handler";

// Built once, when the Worker starts (see handler.ts for why that is safe).
const handler = createNotesHandler();

// Export an object with fetch(), not the handler itself: Wrangler treats a
// function default export as a WorkerEntrypoint class.
export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
