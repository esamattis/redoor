#!/usr/bin/env node
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { $, which } from "zx";

const rootDirectory = fileURLToPath(new URL("../../", import.meta.url));

const targetDirectory = join(rootDirectory, "desktop/src-tauri/target");

/** Tells whether a file exists and can be run. */
async function isExecutable(path: string): Promise<boolean> {
    return access(path, constants.X_OK).then(
        () => true,
        () => false,
    );
}

/** Finds the app to test: an explicit one, or the last kind of build that is there. */
async function findApp(): Promise<string> {
    const candidates = [
        process.env["REDOOR_DESKTOP_APP"],
        join(targetDirectory, "release/redoor-desktop"),
        join(targetDirectory, "debug/redoor-desktop"),
    ];

    for (const candidate of candidates) {
        if (candidate !== undefined && (await isExecutable(candidate))) {
            return candidate;
        }
    }

    throw new Error(
        "The desktop app is not built. Run: pnpm desktop:build --no-bundle",
    );
}

if (process.platform !== "linux") {
    throw new Error(
        "WebDriver cannot drive the app on this system. On macOS use desktop/e2e/macos-smoke.mts",
    );
}

// Missing tools would otherwise only show up as timeouts.
await Promise.all(
    ["tauri-driver", "WebKitWebDriver", "dbus-run-session", "xdotool"].map(
        (tool) => which(tool),
    ),
);

const app = await findApp();
console.log(`Testing ${app}`);

// A display that nobody looks at, unless the caller brought one.
const display =
    process.env["DISPLAY"] === undefined
        ? [
              "xvfb-run",
              "--auto-servernum",
              "--server-args=-screen 0 1440x1000x24",
          ]
        : [];

// The app allows one instance per session bus, so an own bus keeps the developer's app out.
const result = await $({
    cwd: rootDirectory,
    stdio: "inherit",
    env: { ...process.env, REDOOR_DESKTOP_APP: app },
})`${display} dbus-run-session -- vitest run --config desktop/e2e/vitest.config.ts ${process.argv.slice(2)}`.nothrow();

process.exitCode = result.exitCode ?? 1;
