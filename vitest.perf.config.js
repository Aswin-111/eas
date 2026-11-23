import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    setupFiles: ["./tests/setup.js"],
    include: ["tests/perf/**/*.test.js"],
    testTimeout: 600000,
    hookTimeout: 600000,
    pool: "forks",
    env: {
      NODE_ENV: "test",
      JWT_SECRET: "test-only-secret-0123456789abcdef0123456789abcdef",
      BILLING_GUARD: "log",
    },
  },
});
