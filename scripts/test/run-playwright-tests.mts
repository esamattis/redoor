#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { $ } from "zx";
import {
    PLAYWRIGHT_LANE_ENV,
    PLAYWRIGHT_LANES,
} from "../../playwright-lanes.ts";
import type { PlaywrightLane } from "../../playwright-lanes.ts";
import { forwardLines } from "./lane-output.mts";

const PROJECT_ROOT = fileURLToPath(new URL("../../", import.meta.url));

/** Lines of a failed lane shown again at the end; enough for the summary of a few failures. */
const FAILURE_TAIL_LINES = 100;

/** Outcome of one lane, with its output so a failure can be shown again. */
type LaneResult = { lane: PlaywrightLane; exitCode: number; output: string };

/** Runs one lane's Playwright process against its own server. */
async function runLane(
    lane: PlaywrightLane,
    arguments_: string[],
): Promise<LaneResult> {
    const playwright = $({
        cwd: PROJECT_ROOT,
        env: {
            // Piped output would otherwise lose its colors.
            FORCE_COLOR: process.stdout.isTTY ? "1" : "0",
            ...process.env,
            [PLAYWRIGHT_LANE_ENV]: lane,
            // Built once before the lanes start; three builds would rewrite the same files.
            REDOOR_TEST_PREBUILT: "1",
        },
        quiet: true,
    })`playwright test --reporter=line --config ui/playwright.config.ts ${arguments_}`.nothrow();

    const forwarded = Promise.all([
        forwardLines(playwright.stdout, process.stdout, lane),
        forwardLines(playwright.stderr, process.stderr, lane),
    ]);

    const result = await playwright;
    await forwarded;

    return { lane, exitCode: result.exitCode ?? 1, output: result.stdout };
}

/**
 * Runs every lane at once, so the suite takes about as long as its slowest lane.
 *
 * Arguments that may select specs, such as a file or `-g`, run in one Playwright process with
 * one server instead: a few specs do not need three servers, and a lane without a match fails.
 */
async function runPlaywrightTests(arguments_: string[]): Promise<void> {
    if (arguments_.some((argument) => !argument.startsWith("--"))) {
        const result = await $({
            cwd: PROJECT_ROOT,
            stdio: "inherit",
        })`playwright test --reporter=line --config ui/playwright.config.ts ${arguments_}`.nothrow();

        process.exitCode = result.exitCode ?? 1;

        return;
    }

    if (process.env.REDOOR_TEST_PREBUILT !== "1") {
        await $({ cwd: PROJECT_ROOT, stdio: "inherit" })`pnpm run build`;
    }

    const results = await Promise.all(
        PLAYWRIGHT_LANES.map((lane) => runLane(lane, arguments_)),
    );

    for (const failed of results.filter((result) => result.exitCode !== 0)) {
        // Progress of the other lanes has usually pushed the failure out of sight.
        const tail = failed.output.trimEnd().split("\n");
        console.log(`
Lane "${failed.lane}" failed:
${tail.slice(-FAILURE_TAIL_LINES).join("\n")}`);
        process.exitCode = failed.exitCode;
    }
}

await runPlaywrightTests(process.argv.slice(2));
