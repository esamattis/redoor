import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { onTestFinished } from "vitest";
import { $ } from "zx";
import {
    appNameOfRun,
    killRunProcesses,
    listRunProcesses,
    RUN_ID_VARIABLE,
} from "./processes.mts";
import type { RunProcess } from "./processes.mts";
import { waitFor, WebDriverSession } from "./webdriver.ts";

const outputDirectory = fileURLToPath(new URL("./output/", import.meta.url));

const gitConfig = fileURLToPath(
    new URL("../../tests/gitconfig", import.meta.url),
);

/** Asks the system for a port that nothing uses. */
async function freePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const server = createServer();
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            server.close(() => {
                if (address === null || typeof address === "string") {
                    reject(new Error("The port is unknown"));
                } else {
                    resolve(address.port);
                }
            });
        });
    });
}

/** The program built by `pnpm desktop:build`, chosen by `run.mts`. */
function applicationPath(): string {
    const application = process.env["REDOOR_DESKTOP_APP"];

    if (application === undefined) {
        throw new Error("Run these tests with: pnpm desktop:e2e");
    }

    return application;
}

/** The server binary next to the app. */
export function sidecarPath(): string {
    return join(dirname(applicationPath()), "redoor-sidecar");
}

/** One running app with a home directory of its own. */
export class DesktopApp {
    /** Home directory the app and its terminals see. */
    readonly home: string;
    /** Commands for the page. */
    page: WebDriverSession;
    private readonly driverUrl: string;
    private readonly runId: string;

    private readonly environment: NodeJS.ProcessEnv;

    private constructor(parts: {
        home: string;
        runId: string;
        page: WebDriverSession;
        environment: NodeJS.ProcessEnv;
        driverUrl: string;
    }) {
        this.home = parts.home;
        this.runId = parts.runId;
        this.page = parts.page;
        this.environment = parts.environment;
        this.driverUrl = parts.driverUrl;
    }

    /** Starts the app again with the same home directory, after it quit. */
    async reopen(): Promise<void> {
        await this.waitForExit();
        // The app is gone, which the driver reports as an error while it cleans up.
        await this.page.end().catch(() => undefined);
        this.page = await WebDriverSession.start(
            this.driverUrl,
            applicationPath(),
        );
    }

    /** Starts the program once more, which must end by itself while the first one runs. */
    async startAgain(): Promise<void> {
        await $({
            quiet: true,
            env: this.environment,
            timeout: "20s",
        })`${applicationPath()}`;
    }

    /**
     * Presses keys as the X server would. WebDriver sends its keys straight to the page, so
     * they cannot reach the menu or a native dialog.
     */
    async pressKeys(windowTitle: RegExp, keys: string): Promise<void> {
        const found = await $({
            quiet: true,
            timeout: "20s",
        })`xdotool search --sync --onlyvisible --name ${windowTitle.source}`;

        const window = found.stdout.trim().split("\n")[0] ?? "";
        await $({ quiet: true })`xdotool windowfocus --sync ${window}`;
        // Fails when pressing the key closes the window before it is released.
        await $({ quiet: true })`xdotool key ${keys}`.nothrow();
    }

    /** Tells whether a window with this title is open, including native dialogs. */
    async hasWindow(title: RegExp): Promise<boolean> {
        const found = await $({
            quiet: true,
        })`xdotool search --onlyvisible --name ${title.source}`.nothrow();

        return found.exitCode === 0;
    }

    /** The server process, which changes with every restart. */
    async serverProcess(): Promise<RunProcess | undefined> {
        return (await this.processes()).find(({ command }) =>
            command.endsWith("server --desktop"),
        );
    }

    /**
     * Starts the app with the given files in its home directory. It ends with the test, which
     * also saves a screenshot and the logs when it failed. `prepare` runs in the environment of
     * the app before it starts.
     */
    static async start(
        files: Record<string, string>,
        prepare?: (environment: NodeJS.ProcessEnv) => Promise<void>,
    ): Promise<DesktopApp> {
        const home = await mkdtemp(join(tmpdir(), "redoor-desktop-e2e-"));
        const runId = randomUUID();
        const runtimeDirectory = join(home, ".runtime");
        await mkdir(runtimeDirectory, { mode: 0o700 });

        for (const [name, content] of Object.entries(files)) {
            await writeFile(join(home, name), content);
        }

        const environment = {
            ...process.env,
            [RUN_ID_VARIABLE]: runId,
            REDOOR_APP_NAME: appNameOfRun(runId),
            HOME: home,
            SHELL: "/bin/sh",
            PS1: "$ ",
            XDG_CACHE_HOME: join(home, ".cache"),
            XDG_CONFIG_HOME: join(home, ".config"),
            XDG_DATA_HOME: join(home, ".local/share"),
            XDG_STATE_HOME: join(home, ".local/state"),
            XDG_RUNTIME_DIR: runtimeDirectory,
            GIT_CONFIG_GLOBAL: gitConfig,
            GIT_CONFIG_NOSYSTEM: "1",
            GDK_BACKEND: "x11",
            NO_AT_BRIDGE: "1",
        };

        const port = await freePort();
        const nativePort = await freePort();

        // The driver starts the app, which therefore inherits this environment.
        const driver = $({
            quiet: true,
            env: environment,
        })`tauri-driver --port ${port} --native-port ${nativePort}`.nothrow();

        let output = "";

        for (const stream of [driver.stdout, driver.stderr]) {
            stream.on("data", (chunk) => {
                output += String(chunk);
            });
        }

        onTestFinished(async ({ task }) => {
            // Vitest calls its failure hooks after this one, when nothing would be left to save.
            if (task.result?.state === "fail") {
                await saveDiagnostics(task.name, {
                    runId,
                    home,
                    output,
                });
            }

            await killRunProcesses(runId);
            await driver.kill("SIGKILL");
            await rm(home, { recursive: true, force: true });
        });
        const driverUrl = `http://127.0.0.1:${port}`;
        await waitFor("tauri-driver", async () => {
            // The native driver starts a little later than the one in front of it.
            const response = await fetch(`${driverUrl}/status`).catch(
                () => undefined,
            );

            return response?.ok === true ? true : undefined;
        });

        await prepare?.(environment);
        const page = await WebDriverSession.start(driverUrl, applicationPath());
        const app = new DesktopApp({
            home,
            runId,
            page,
            environment,
            driverUrl,
        });
        // Runs before the hook above, which ends the app.
        onTestFinished(async ({ task }) => {
            if (task.result?.state === "fail") {
                await saveScreenshot(task.name, app.page);
            }
        });
        return app;
    }

    /** Opens the home directory of this computer, wherever the app starts, and waits for a file. */
    async openFiles(expectedFile: string): Promise<void> {
        await waitFor(`the file ${expectedFile}`, async () => {
            if ((await this.page.visibleText()).includes(expectedFile)) {
                return true;
            }

            if (!(await this.page.tryClick("link", "Browse files"))) {
                await this.page.tryClick("link", "local");
            }

            return undefined;
        });
    }

    /** Every living process that belongs to this app. */
    async processes(): Promise<RunProcess[]> {
        return listRunProcesses(this.runId);
    }

    /** Sends a signal to the shell alone, leaving it to the app to end the rest. */
    async terminate(signal: NodeJS.Signals = "SIGTERM"): Promise<void> {
        const application = applicationPath();
        const shell = (await this.processes()).find(
            ({ command }) => command === application,
        );

        if (shell === undefined) throw new Error("The app is not running");

        process.kill(shell.pid, signal);
    }

    /** Waits until nothing of the app is left. */
    async waitForExit(): Promise<void> {
        let left: RunProcess[] = [];

        await waitFor("all processes to end", async () => {
            left = await this.processes();

            return left.length === 0 ? true : undefined;
        }).catch((error: unknown) => {
            throw new Error(
                `Still running: ${left.map(({ command }) => command).join(", ")}`,
                { cause: error },
            );
        });
    }
}

/** Keeps what is needed to understand a failure that only happens on CI. */
async function saveDiagnostics(
    testName: string,
    run: {
        runId: string;
        home: string;
        output: string;
    },
): Promise<void> {
    const prefix = diagnosticsPath(testName);
    await mkdir(outputDirectory, { recursive: true });

    const processes = await listRunProcesses(run.runId);
    await writeFile(
        `${prefix}.txt`,
        `${processes.map(({ pid, command }) => `${pid} ${command}`).join("\n")}

${run.output}`,
    );

    const log = `.local/share/${appNameOfRun(run.runId)}/server.log`;
    await copyFile(join(run.home, log), `${prefix}-server.log`).catch(
        () => undefined,
    );
}

/** Names the files of a failed test. */
function diagnosticsPath(testName: string): string {
    return join(outputDirectory, testName.replace(/[^a-z0-9]+/gi, "-"));
}

/** Keeps what the user would have seen, if the app can still show it. */
async function saveScreenshot(
    testName: string,
    page: WebDriverSession,
): Promise<void> {
    await mkdir(outputDirectory, { recursive: true });
    const screenshot = await page.screenshot().catch(() => undefined);

    if (screenshot !== undefined) {
        await writeFile(`${diagnosticsPath(testName)}.png`, screenshot);
    }
}
