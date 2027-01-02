import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
    test: {
        root: fileURLToPath(new URL("./", import.meta.url)),
        include: ["*.test.ts"],
        environment: "node",
        // Every test starts the app, and WebKitGTK renders in software on CI.
        testTimeout: 120_000,
        hookTimeout: 60_000,
        // Only one app can run per session bus.
        maxWorkers: 1,
    },
});
