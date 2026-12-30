import { defineConfig } from "vitest/config";

// UI unit tests run without a server, so fresh checkouts need no reserved test ports.
export default defineConfig({
    test: {
        environment: "node",
        include: ["ui/tests/**/*.test.{ts,tsx}"],
        hookTimeout: 10_000,
        testTimeout: 10_000,
        pool: "forks",
        maxWorkers: 1,
        isolate: false,
    },
});
