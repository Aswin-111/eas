// End-to-end API suite against a RUNNING local server and the restored data.
// Separate from `npm test` (which uses an in-memory Mongo): run `npm run e2e`.
// Config comes from the environment, see e2e/lib.js.
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["e2e/**/*.e2e.test.js"],
    testTimeout: 180000,
    hookTimeout: 180000,
    pool: "forks",
    fileParallelism: false,
    sequence: { concurrent: false },
  },
});
