import { env } from "cloudflare:workers";
import { vi } from "vitest";

// Step 15: every path that saves an order sends one "publish" message to the
// events queue after its commit. In the tests that would start the real
// queue consumer in the background for every order in every file, opening
// extra Neon connections that slow the other tests down. So by default the
// message is CAPTURED and dropped here; the step 15 tests replace this with
// their own capture and hand messages to the queue() handler themselves.
vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
