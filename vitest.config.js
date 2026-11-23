import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    setupFiles: ["./tests/setup.js"],
    include: ["tests/unit/**/*.test.js", "tests/api/**/*.test.js"],
    testTimeout: 60000,
    hookTimeout: 120000,
    pool: "forks",
    env: {
      NODE_ENV: "test",
      // Test-only secret; never a real one.
      JWT_SECRET: "test-only-secret-0123456789abcdef0123456789abcdef",
      BILLING_GUARD: "log",
    },
    coverage: {
      provider: "v8",
      include: ["utils/**", "services/**", "middleware/**", "controllers/**", "config/jwt.js", "createApp.js", "queues/**", "scripts/check-order-totals.js", "scripts/check-tax-settings.js"],
      reporter: ["text-summary", "json-summary", "text"],
    },
  },
});
