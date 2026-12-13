import { defineConfig } from "vitest/config";

// Step 17: tests that must run in Node, not in the Workers runtime, because
// they start a process (the architecture check is a bash script, and workerd
// has no child_process). Only test/node/ runs here; vitest.config.ts runs
// every *.test.ts inside workerd. These files end in .node.ts, not .test.ts,
// so that run never picks them up (an `exclude` in vitest.config.ts broke the
// Workers plugin's module paths on Windows, so the name does the separating).
export default defineConfig({
  test: {
    // Step 19: also the widget library test, which lives beside the widgets so
    // it is type-checked with their DOM and JSX settings (tsc -p widgets).
    include: ["test/node/**/*.node.ts", "widgets/**/*.node.ts"],
    testTimeout: 60_000,
  },
});
