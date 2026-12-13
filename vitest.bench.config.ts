import { defineConfig } from "vitest/config";

// `npm run bench`: the scripted agent scenarios in bench/run.ts, kept out of
// `npm test`. They run one after another in one browser.
export default defineConfig({
  test: {
    include: ["bench/run.ts"],
    testTimeout: 120_000,
    hookTimeout: 60_000,
    fileParallelism: false,
  },
});
