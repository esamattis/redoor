#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { $, glob } from "zx";
import {
    appNameOfRun,
    killRunProcesses,
    listRunProcesses,
    RUN_ID_VARIABLE,
} from "./processes.mts";

/**
 * What the server logs when each part of the app works. WKWebView has no WebDriver, so the log
 * shows that the page loaded and ran: only its script opens the UI websocket.
 */
const logPatterns = {
    "the webview signed in": /Desktop app signed in: user=local/,
    "the UI websocket connected": /UI subscriber registered: .*owner=local/,
    "the agent of this computer connected":
        /Agent registered: .*agent_name=local, owner=local/,
};

/** What the page of this computer shows once its agent is there. */
const connectedText = /Connected/;

const rootDirectory = fileURLToPath(new URL("../../", import.meta.url));

const outputDirectory = fileURLToPath(new URL("./output/", import.meta.url));

const screenshotPath = join(outputDirectory, "macos-smoke.png");

const screenReader = fileURLToPath(
    new URL("./read-screen.swift", import.meta.url),
);

/** Takes a screenshot and returns the text in it. */
async function readScreen(): Promise<string> {
    await $`screencapture -x ${screenshotPath}`;

    return (await $({ quiet: true })`swift ${screenReader} ${screenshotPath}`)
        .stdout;
}

/** Takes the package from the command line, or the one the build script made. */
async function findDmg(): Promise<string> {
    const given = process.argv[2];

    if (given !== undefined) {
        return resolve(process.env["INIT_CWD"] ?? process.cwd(), given);
    }

    const [built] = await glob(
        "desktop/src-tauri/target/{release,debug}/bundle/dmg/*.dmg",
        { cwd: rootDirectory, absolute: true },
    );

    if (built === undefined) {
        throw new Error("No .dmg found. Run: pnpm desktop:build");
    }

    return built;
}

/** Polls until the check passes, failing with what was missing. */
async function waitUntil(
    timeoutMs: number,
    missing: () => Promise<string[]>,
): Promise<void> {
    const deadline = Date.now() + timeoutMs;

    for (;;) {
        const left = await missing();

        if (left.length === 0) return;

        if (Date.now() > deadline) {
            throw new Error(`Timed out. Missing or left: ${left.join("; ")}`);
        }

        await sleep(200);
    }
}

/** Installs the app the way a user does, by copying it out of the image. */
async function installApp(dmg: string, directory: string): Promise<string> {
    const mountPoint = join(directory, "dmg");
    await mkdir(mountPoint);
    await $`hdiutil attach -nobrowse -readonly -mountpoint ${mountPoint} ${dmg}`;

    try {
        // Unlike a plain copy, ditto keeps the signature's extended attributes.
        await $`ditto ${join(mountPoint, "Redoor.app")} ${join(directory, "Redoor.app")}`;
    } finally {
        await $`hdiutil detach ${mountPoint} -force`;
    }

    return join(directory, "Redoor.app/Contents/MacOS/redoor-desktop");
}

/** Starts the app, checks its log and ends it. */
async function checkApp(
    executable: string,
    home: string,
    runId: string,
): Promise<void> {
    const log = join(home, ".local/share", appNameOfRun(runId), "server.log");

    const app = $({
        env: {
            ...process.env,
            [RUN_ID_VARIABLE]: runId,
            REDOOR_APP_NAME: appNameOfRun(runId),
            HOME: home,
            // Foundation and WebKit ignore HOME and look here.
            CFFIXED_USER_HOME: home,
        },
    })`${executable}`.nothrow();

    let exited = false;

    const ended = app.then(() => {
        exited = true;
    });

    try {
        await waitUntil(90_000, async () => {
            if (exited) throw new Error("The app ended by itself");

            const content = await readFile(log, "utf8").catch(() => "");

            return Object.entries(logPatterns)
                .filter(([, pattern]) => !pattern.test(content))
                .map(([part]) => part);
        });
        // The log cannot tell whether the user sees anything.
        await waitUntil(90_000, async () => {
            const text = await readScreen();

            return connectedText.test(text)
                ? []
                : [`"Connected" on the screen, which shows: ${text}`];
        });
    } finally {
        // Also after a failure, where it shows what the user would have seen.
        await $`screencapture -x ${screenshotPath}`.nothrow();
        await copyFile(log, join(outputDirectory, "macos-server.log")).catch(
            () => undefined,
        );
    }

    const running = await listRunProcesses(runId);

    // If the lookup found nothing now, finding nothing after quitting would prove nothing.
    if (!running.some(({ command }) => command.includes("agent managed"))) {
        throw new Error("The process list does not show the agent");
    }

    const shell = running.find(({ command }) => command.startsWith(executable));

    if (shell === undefined) throw new Error("The app process is not listed");

    process.kill(shell.pid, "SIGTERM");
    await waitUntil(30_000, async () =>
        (await listRunProcesses(runId)).map(({ command }) => command),
    );
    await ended;
}

if (process.platform !== "darwin") {
    throw new Error("This test needs macOS. On Linux run: pnpm desktop:e2e");
}

$.verbose = true;

const dmg = await findDmg();
const directory = await mkdtemp(join(tmpdir(), "redoor-smoke-"));
const home = join(directory, "home");
const runId = randomUUID();
await mkdir(home);
await mkdir(outputDirectory, { recursive: true });

try {
    await checkApp(await installApp(dmg, directory), home, runId);
    console.log("The packaged app works and leaves no process behind");
} finally {
    await killRunProcesses(runId);
    await rm(directory, { recursive: true, force: true });
}
