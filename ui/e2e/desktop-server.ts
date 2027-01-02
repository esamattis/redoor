import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import type { Page } from "@playwright/test";
import { z } from "zod";

const SERVER_PATH = path.resolve(
    import.meta.dirname,
    "../../target/debug/redoor",
);

/** What the server tells the desktop app on stdout. */
const messageSchema = z.discriminatedUnion("type", [
    z.object({ type: z.literal("ready"), url: z.string() }),
    z.object({ type: z.literal("login"), url: z.string() }),
]);

/** What a page asks for by navigating to `/login`. */
type LoginRequest = { redirect?: string; fresh?: boolean };

/** Exit code that asks the app to start the server again. */
const RESTART_EXIT_CODE = 75;

/**
 * Stands in for the desktop app's shell: runs `redoor server --desktop` in a home of its own,
 * starts it again when it asks for that, and signs pages in through its control channel.
 */
export class DesktopServer {
    /** Every sign-in pages asked for, to tell one from a loop of them. */
    readonly logins: LoginRequest[] = [];
    private child: ChildProcessWithoutNullStreams;
    /** Resolves to the address once the current process accepts connections. */
    private readyUrl: Promise<string>;
    private readonly waitingLogins: ((url: string) => void)[] = [];
    private stderr = "";
    private ended = false;

    private constructor(
        private readonly home: string,
        private readonly appName: string,
    ) {
        [this.child, this.readyUrl] = this.spawn();
    }

    /** Starts a server nobody else uses and waits until it can sign pages in. */
    static async start(): Promise<DesktopServer> {
        const home = await fs.mkdtemp(
            path.join(os.tmpdir(), "redoor-pw-desktop-"),
        );

        const server = new DesktopServer(home, path.basename(home));
        await server.readyUrl;

        return server;
    }

    /** Runs the server the way the app does. */
    private spawn(): [ChildProcessWithoutNullStreams, Promise<string>] {
        const child = spawn(SERVER_PATH, ["server", "--desktop"], {
            env: {
                ...process.env,
                HOME: this.home,
                REDOOR_APP_NAME: this.appName,
                REDOOR_PORT: undefined,
                REDOOR_OPEN_BROWSER: "off",
                REDOOR_AGENT_NOTIFICATION: "off",
                // A plain shell needs no profile in the temporary home.
                SHELL: "/bin/sh",
            },
        });

        child.stderr.on("data", (chunk: Buffer) => {
            this.stderr = (this.stderr + chunk.toString()).slice(-4000);
        });
        // A server that just exited explains itself through its exit code.
        child.stdin.on("error", () => {});

        const ready = new Promise<string>((resolve, reject) => {
            createInterface({ input: child.stdout }).on("line", (line) => {
                const message = messageSchema.parse(JSON.parse(line));

                if (message.type === "ready") {
                    resolve(message.url);
                } else {
                    this.waitingLogins.shift()?.(message.url);
                }
            });

            child.once("exit", (code) => {
                if (code === RESTART_EXIT_CODE && !this.ended) {
                    [this.child, this.readyUrl] = this.spawn();
                }

                // Only matters before the ready line; afterwards the promise is settled.
                reject(
                    new Error(`The desktop server exited with ${code}:
${this.stderr}`),
                );
            });
        });

        // Whoever waits for the server gets the failure; nobody may wait for a restarted one.
        ready.catch(() => {});

        return [child, ready];
    }

    /** The server's address, which stays the same across restarts. */
    get url(): Promise<string> {
        return this.readyUrl;
    }

    /** Asks the running server for a one-time sign-in link. */
    async loginUrl(request: LoginRequest = {}): Promise<string> {
        await this.readyUrl;

        return new Promise((resolve) => {
            this.waitingLogins.push(resolve);
            this.child.stdin.write(
                `${JSON.stringify({ type: "login", ...request })}
`,
            );
        });
    }

    /**
     * Makes `page` behave like a window of the app: a document navigation to the login page
     * never loads it, but signs the page in and returns to where it was.
     */
    async attach(page: Page): Promise<void> {
        await page.route(
            (url) => url.pathname === "/login",
            async (route) => {
                const search = new URL(route.request().url()).searchParams;

                const request = {
                    redirect: search.get("redirect") ?? "/",
                    fresh: search.get("fresh") === "true",
                };

                this.logins.push(request);
                await route.fulfill({
                    status: 302,
                    headers: { location: await this.loginUrl(request) },
                });
            },
        );
    }

    /** Quits the server with its device and deletes its data. */
    async stop(): Promise<void> {
        this.ended = true;

        if (this.child.exitCode === null) {
            const exited = new Promise((resolve) => {
                this.child.once("exit", resolve);
            });

            this.child.stdin.end();
            await exited;
        }

        await fs.rm(this.home, { recursive: true, force: true });
    }
}
