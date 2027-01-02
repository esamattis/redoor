import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import {
    existsSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { z } from "zod";
import { ApiClient } from "#ui/api/api-client.ts";
import type { Agent } from "#ui/api/api-client.ts";
import { ApiError } from "#ui/api/api-transport.ts";
import { installFixtureHttpTransport } from "./fixture-http";
import {
    ProcessManager,
    SERVER_PATH,
    TempFileManager,
    TEST_APP_NAME,
    VITEST_SERVER_PORT,
    killManagedDaemons,
    managedDaemonPid,
    processIsAlive,
    seedUserWorkspace,
    serverDataDir,
    waitForPort,
    waitForValue,
} from "./test-utils";
import { TEST_TERMINAL_SIZE, TerminalViewer } from "./terminal-test-utils";

/** Every message the server may send; an unknown one on stdout fails the test. */
const messageSchema = z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("ready"), url: z.string() }),
    z.strictObject({ type: z.literal("login"), url: z.string() }),
]);

type Message = z.infer<typeof messageSchema>;

/** Longer than any server start, device start or shutdown on a loaded machine. */
const WAIT_MS = 30_000;

const tempFiles = new TempFileManager();

const processes = new ProcessManager();

/** Desktop servers of the running test, killed when it fails before ending them. */
const desktops = new Set<DesktopServer>();

/** Homes whose managed daemons must not outlive the test. */
const homes = new Set<string>();

/** A temporary home of its own, so no test sees another one's data. */
function newHome(): string {
    const home = tempFiles.tempDirectory({ suffix: "-desktop-home" });
    homes.add(home);

    return home;
}

/** The app's side of a `redoor server --desktop` process. */
class DesktopServer {
    readonly child: ChildProcessWithoutNullStreams;
    readonly exited: Promise<number | null>;
    stderr = "";
    /** Lines nobody waited for yet. */
    private readonly lines: string[] = [];
    private wake: (() => void) | null = null;
    private url: string | null = null;

    /** Starts the server like the app does, without the port other tests put in the environment. */
    constructor(home: string, env: NodeJS.ProcessEnv = {}) {
        this.child = spawn(SERVER_PATH, ["server", "--desktop"], {
            // Its own group, so a failed test can kill it with everything it holds.
            detached: true,
            stdio: ["pipe", "pipe", "pipe"],
            env: {
                ...process.env,
                HOME: home,
                REDOOR_APP_NAME: TEST_APP_NAME,
                REDOOR_PORT: undefined,
                REDOOR_OPEN_BROWSER: "off",
                REDOOR_AGENT_NOTIFICATION: "off",
                // A plain shell needs no profile in the temporary home.
                SHELL: "/bin/sh",
                ...env,
            },
        });
        createInterface({ input: this.child.stdout }).on("line", (line) => {
            this.lines.push(line);
            this.wake?.();
        });
        this.child.stderr.on("data", (chunk: Buffer) => {
            this.stderr += chunk.toString();
        });
        // Writing to a server that just exited fails, which its exit code explains better.
        this.child.stdin.on("error", () => {});
        // `close` comes after the last output was read.
        this.exited = new Promise((resolve) => {
            this.child.once("close", (code) => resolve(code));
        });
        desktops.add(this);
    }

    /** Everything stdout carried that no test consumed. */
    get unreadLines(): string[] {
        return [...this.lines];
    }

    /** The next message; any other line on stdout fails to parse. */
    async nextMessage(): Promise<Message> {
        if (this.lines.length === 0) {
            await new Promise<void>((resolve, reject) => {
                const timeout = setTimeout(
                    () =>
                        reject(
                            new Error(
                                `No message from the server; stderr: ${this.stderr.slice(-2000)}`,
                            ),
                        ),
                    WAIT_MS,
                );

                this.wake = () => {
                    clearTimeout(timeout);
                    this.wake = null;
                    resolve();
                };
            });
        }

        return messageSchema.parse(JSON.parse(this.lines.shift() ?? ""));
    }

    /** Waits for the ready line and returns the server's URL. */
    async ready(): Promise<string> {
        const message = await this.nextMessage();

        if (message.type !== "ready") {
            throw new Error(`Expected ready, got ${message.type}`);
        }

        this.url = message.url;
        // Connections of an earlier server on this port must not be reused.
        installFixtureHttpTransport(Number(new URL(message.url).port));

        return message.url;
    }

    /** Sends one raw line. */
    sendLine(line: string): void {
        this.child.stdin.write(`${line}\n`);
    }

    /** Asks for a one-time sign-in URL. */
    async requestLogin(
        request: { redirect?: string; fresh?: boolean } = {},
    ): Promise<string> {
        this.sendLine(JSON.stringify({ type: "login", ...request }));
        const message = await this.nextMessage();

        if (message.type !== "login") {
            throw new Error(`Expected login, got ${message.type}`);
        }

        return message.url;
    }

    /** Signs an API client in the way the webview is. */
    async signIn(request: { fresh?: boolean } = {}): Promise<ApiClient> {
        if (this.url === null) {
            throw new Error("The server is not ready");
        }

        const response = await openLogin(await this.requestLogin(request));
        const api = new ApiClient(this.url);
        api.setSessionCookie(response.headers.get("set-cookie") ?? "");

        return api;
    }

    /** Asks for a full shutdown and returns the exit code. */
    shutdown(): Promise<number | null> {
        this.sendLine(JSON.stringify({ type: "shutdown" }));

        return this.exited;
    }

    /** Kills the process and what is left of its group. */
    async kill(): Promise<void> {
        if (this.child.pid !== undefined && this.child.exitCode === null) {
            this.child.kill("SIGKILL");
            await this.exited;
        }
    }
}

/** Opens a one-time sign-in URL without following its redirect. */
function openLogin(url: string, cookie?: string): Promise<Response> {
    return fetch(url, {
        redirect: "manual",
        headers: cookie === undefined ? {} : { Cookie: cookie },
    });
}

/** Starts a desktop server in `home`, waits for it and signs in. */
async function startDesktop(
    home: string,
    env: NodeJS.ProcessEnv = {},
): Promise<{ desktop: DesktopServer; url: string; api: ApiClient }> {
    const desktop = new DesktopServer(home, env);
    const url = await desktop.ready();

    return { desktop, url, api: await desktop.signIn() };
}

/** Waits until the built-in device is connected and answers, on any or a new connection. */
function waitForBuiltIn(
    api: ApiClient,
    previousConnection?: string | null,
): Promise<Agent> {
    return waitForValue({
        timeoutMs: WAIT_MS,
        description: "built-in device to connect",
        predicate: async () => {
            const agent = (await api.listAgents()).find(
                (entry) =>
                    entry.builtIn &&
                    entry.status === "connected" &&
                    entry.connectionId !== previousConnection &&
                    // A kept daemon may reconnect once more until the ensure step reported it.
                    entry.provisioningStatus.some((step) =>
                        /agent daemon \((new )?PID/.test(step.message),
                    ),
            );

            await agent?.echo("ready");

            return agent;
        },
    });
}

/**
 * Opens a terminal and returns its session and the PID of its shell. Unlike `openTerminal`, it
 * leaves ending the shell to the server's shutdown, which is what these tests are about.
 */
async function openShell(api: ApiClient, agent: Agent, cwd: string) {
    const { session } = await agent.createTerminalSession({
        cwd,
        title: "desktop test",
        number: 1,
        size: TEST_TERMINAL_SIZE,
    });
    const viewer = new TerminalViewer(api, session.id, TEST_TERMINAL_SIZE);
    await viewer.waitForReady();
    viewer.type("echo shell-$$\n");
    const output = await viewer.waitForOutputMatching(/shell-(\d+)/);

    return { session, pid: Number(/shell-(\d+)/.exec(output)?.[1]) };
}

/** The PID of a device's daemon. */
function daemonPid(agentId: string, home: string): number {
    const pid = managedDaemonPid(agentId, home);

    if (pid === null) {
        throw new Error(`Device ${agentId} has no daemon`);
    }

    return pid;
}

/** The status and body of a rejected call. */
async function refusal(call: Promise<unknown>): Promise<number> {
    try {
        await call;
    } catch (error) {
        if (error instanceof ApiError) {
            return error.status;
        }

        throw error;
    }

    throw new Error("The call was expected to fail");
}

afterEach(async () => {
    await Promise.all([...desktops].map((desktop) => desktop.kill()));
    desktops.clear();
    await processes.killAll();

    for (const home of homes) {
        killManagedDaemons(home);
    }
});

afterAll(() => {
    // Later files of this worker use the ordinary test server's port again.
    installFixtureHttpTransport(VITEST_SERVER_PORT);
    tempFiles.cleanup();
});

describe("desktop sign-in", () => {
    it("signs the webview in with one-time links and nothing else", async () => {
        const home = newHome();
        const desktop = new DesktopServer(home);
        const url = await desktop.ready();
        // A literal loopback address cannot resolve to another listener.
        expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

        const loginUrl = await desktop.requestLogin({
            redirect: "/transfers?x=1#y",
        });

        const login = await openLogin(loginUrl);
        // The link leads to the page the app asked for ...
        expect(login.status).toBe(303);
        expect(login.headers.get("location")).toBe("/transfers?x=1#y");
        const setCookie = login.headers.get("set-cookie") ?? "";
        const cookie = setCookie.split(";", 1)[0] ?? "";
        // ... with an ordinary session cookie.
        expect(cookie).toMatch(/^redoor_session=/);
        expect(setCookie).toContain("HttpOnly");
        // A link works once.
        expect((await openLogin(loginUrl)).status).toBe(401);
        // Guessing or leaving out the token gets nothing either.
        expect((await openLogin(`${url}/api/v1/desktop/login`)).status).toBe(
            401,
        );

        const api = new ApiClient(url);
        api.setSessionCookie(setCookie);
        // The session belongs to the built-in user and cannot create access tokens yet.
        await expect(api.getCurrentUser()).resolves.toMatchObject({
            name: "local",
            method: "desktop",
            fresh_login_seconds_left: 0,
        });
        const info = await api.getServerInfo();
        // The UI leaves out accounts and shows no config file.
        expect(info.desktop).toBe(true);
        expect(info.config_path).toBeNull();

        // Another window of the signed-in webview keeps the session it shares.
        const again = await openLogin(await desktop.requestLogin(), cookie);
        expect(again.status).toBe(303);
        expect(again.headers.get("location")).toBe("/");
        expect(again.headers.get("set-cookie")).toBeNull();

        const fresh = await desktop.signIn({ fresh: true });
        // Only a sign-in the user confirmed in the app allows creating tokens.
        expect(
            (await fresh.getCurrentUser()).fresh_login_seconds_left,
        ).toBeGreaterThan(0);

        for (const redirect of [
            "https://evil.example/",
            "//evil.example",
            "/\\evil.example",
            "/\t/evil.example",
            "/.//evil.example",
            "/login?redirect=/",
        ]) {
            const refused = await openLogin(
                await desktop.requestLogin({ redirect }),
            );

            // The app gets a working link in every case, but never one that leaves the site.
            expect(refused.headers.get("location"), redirect).toBe("/");
        }

        // Unknown messages are skipped and the channel keeps working.
        desktop.sendLine("not json");
        desktop.sendLine('{"type":"future"}');
        await desktop.requestLogin();

        // There is no password to sign in with, whatever a client tries ...
        for (const [name, password] of [
            ["local", ""],
            ["redoor", "changeme"],
        ] as const) {
            expect(
                await refusal(new ApiClient(url).login(name, password)),
            ).toBe(403);
        }

        // ... and none to change.
        expect(await refusal(api.changePassword("old", "new-password"))).toBe(
            409,
        );
        // A plain browser learns why it cannot sign in.
        await expect(new ApiClient(url).getLoginMethods()).resolves.toEqual({
            oidc: null,
            desktop: true,
        });
        // The app is replaced as a whole.
        expect(await refusal(api.upgradeServer("v1.0.0"))).toBe(409);

        const socket = new WebSocket(api.getUiWebSocketUrl(), {
            headers: api.getAuthHeaders(),
        });

        const logPath = join(serverDataDir(home, TEST_APP_NAME), "server.log");

        // The lines smoke tests of the packaged app wait for.
        await waitForValue({
            description: "sign-in and UI websocket in the server log",
            predicate: async () => {
                const log = readFileSync(logPath, "utf8");

                return (
                    log.includes("Desktop app signed in: user=local") &&
                    /UI subscriber registered: .*owner=local/.test(log)
                );
            },
        });
        socket.close();

        const output = readFileSync(logPath, "utf8") + desktop.stderr;
        // A log reader must not be able to sign in.
        expect(output).not.toContain("token=");
        // No starter login was created, neither now nor for a later start.
        expect(existsSync(join(home, ".config"))).toBe(false);
        expect(await desktop.shutdown()).toBe(0);
        // Nothing but the protocol ever reached stdout.
        expect(desktop.unreadLines).toEqual([]);
    }, 90_000);

    it("is not available on an ordinary server", async () => {
        processes.spawnServer({ home: newHome() });
        installFixtureHttpTransport(VITEST_SERVER_PORT);
        await waitForPort(VITEST_SERVER_PORT);

        const response = await openLogin(
            `http://127.0.0.1:${VITEST_SERVER_PORT}/api/v1/desktop/login?token=x`,
        );

        // The route exists only for the app.
        expect(response.status).toBe(404);
    }, 60_000);
});

describe("device of this computer", () => {
    it("runs by itself and can be restarted and edited, but not stopped or deleted", async () => {
        const home = newHome();
        // An existing workspace whose device is missing.
        seedUserWorkspace({
            home,
            appName: TEST_APP_NAME,
            username: "local",
            agentToken: "desktop-agent-token",
            agents: [],
        });
        const { desktop, api } = await startDesktop(home);
        const agent = await waitForBuiltIn(api);
        // Nobody started or added it.
        expect(agent.name).toBe("local");
        expect((await api.listAgents()).map((entry) => entry.id)).toEqual([
            agent.id,
        ]);

        // The app would be left without its computer.
        expect(await refusal(agent.shutdown())).toBe(409);
        expect(await refusal(api.deleteManagedAgent(agent.id, "local"))).toBe(
            409,
        );

        const before = daemonPid(agent.id, home);
        await agent.restart();
        await waitForValue({
            timeoutMs: WAIT_MS,
            description: "restarted daemon",
            predicate: async () =>
                ![null, before].includes(managedDaemonPid(agent.id, home)),
        });
        const restarted = await waitForBuiltIn(api, agent.connectionId);

        const updated = await api.updateLocalAgent(agent.id, {
            name: "renamed",
            home: null,
        });

        // An edit stops other devices; this one has no start button, so it runs again.
        expect(updated.agent.status).not.toBe("stopped");
        expect(updated.agent.built_in).toBe(true);
        const renamed = await waitForBuiltIn(api, restarted.connectionId);
        expect(renamed.name).toBe("renamed");
        expect(renamed.id).toBe(agent.id);
        expect(await desktop.shutdown()).toBe(0);
    }, 120_000);
});

describe("end of the desktop server", () => {
    it("restarts through the app and keeps terminals, then stops everything", async () => {
        const home = newHome();
        const first = await startDesktop(home);
        const agent = await waitForBuiltIn(first.api);
        const shell = await openShell(first.api, agent, home);
        const daemon = daemonPid(agent.id, home);

        await first.api.restartServer();
        // The app starts the server again on exactly this code.
        expect(await first.desktop.exited).toBe(75);
        // The daemon waits for the next server with its shell.
        expect(processIsAlive(daemon)).toBe(true);
        expect(processIsAlive(shell.pid)).toBe(true);

        const second = await startDesktop(home);
        // The same origin keeps what the UI stored in the webview.
        expect(second.url).toBe(first.url);
        // Sessions end with the server process that made them.
        expect(await refusal(first.api.listAgents())).toBe(401);
        const kept = await waitForBuiltIn(second.api);
        expect(daemonPid(kept.id, home)).toBe(daemon);
        await waitForValue({
            timeoutMs: WAIT_MS,
            description: "terminal reported by the kept daemon",
            predicate: async () =>
                (await second.api.listTerminalSessions()).sessions.some(
                    (session) => session.id === shell.session.id,
                ),
        });

        const viewer = new TerminalViewer(
            second.api,
            shell.session.id,
            TEST_TERMINAL_SIZE,
        );

        await viewer.waitForReady();
        // The terminal still shows its shell.
        await viewer.waitForOutput(`shell-${shell.pid}`);

        expect(await second.desktop.shutdown()).toBe(0);
        // Quitting leaves no process behind. A shell is reaped right after its daemon.
        expect(processIsAlive(daemon)).toBe(false);
        await waitForValue({
            description: "shell to end",
            predicate: async () => !processIsAlive(shell.pid),
        });
    }, 120_000);

    it.each([
        {
            name: "the end of stdin",
            end: (desktop: DesktopServer) => desktop.child.stdin.end(),
        },
        {
            name: "SIGTERM",
            end: (desktop: DesktopServer) => desktop.child.kill("SIGTERM"),
        },
    ])(
        "stops everything on $name",
        async ({ end }) => {
            const home = newHome();
            const { desktop, api } = await startDesktop(home);
            const agent = await waitForBuiltIn(api);
            const shell = await openShell(api, agent, home);
            const daemon = daemonPid(agent.id, home);

            end(desktop);

            // An app that died or a system that shuts down ends like a quit.
            expect(await desktop.exited).toBe(0);
            expect(processIsAlive(daemon)).toBe(false);
            await waitForValue({
                description: "shell to end",
                predicate: async () => !processIsAlive(shell.pid),
            });
        },
        90_000,
    );

    it("kills a daemon and a shell that refuse to stop", async () => {
        const home = newHome();
        const { desktop, api } = await startDesktop(home);
        const agent = await waitForBuiltIn(api);
        const shell = await openShell(api, agent, home);
        const daemon = daemonPid(agent.id, home);

        const viewer = new TerminalViewer(
            api,
            shell.session.id,
            TEST_TERMINAL_SIZE,
        );

        await viewer.waitForReady();
        // Survives the hangup that closing its terminal sends.
        viewer.type("trap '' HUP; echo ignoring-$((40 + 2))\n");
        await viewer.waitForOutput("ignoring-42");
        // A stopped process does not react to SIGTERM.
        process.kill(daemon, "SIGSTOP");

        expect(await desktop.shutdown()).toBe(0);
        // Nobody could end them later, so quitting does not wait for their consent.
        expect(processIsAlive(daemon)).toBe(false);
        await waitForValue({
            description: "shell to end",
            predicate: async () => !processIsAlive(shell.pid),
        });
    }, 90_000);

    it("leaves no daemon when it quits while the device still starts", async () => {
        const home = newHome();
        const desktop = new DesktopServer(home);
        await desktop.ready();

        expect(await desktop.shutdown()).toBe(0);

        const daemons = readdirSync(join(home, ".local", "share"))
            .filter((entry) => entry.startsWith(`${TEST_APP_NAME}-dev_`))
            .map((entry) =>
                managedDaemonPid(entry.slice(TEST_APP_NAME.length + 1), home),
            )
            .filter((pid) => pid !== null && processIsAlive(pid));

        // A stop that overtook the start would have missed the daemon.
        expect(daemons).toEqual([]);
    }, 60_000);
});

describe("data shared with an installed server", () => {
    const aliceDevice = "dev_desktopsharedaliceaa";
    const bobDevice = "dev_desktopsharedbobaaaa";

    /** An installed server's home with two users, each with a local device. */
    function installedServer() {
        const home = newHome();

        for (const [username, id] of [
            ["alice", aliceDevice],
            ["bob", bobDevice],
        ] as const) {
            seedUserWorkspace({
                home,
                appName: TEST_APP_NAME,
                username,
                agentToken: `${username}-agent-token`,
                agents: [
                    {
                        kind: "local",
                        id,
                        name: `${username}-computer`,
                        home,
                        terminal_env: {},
                    },
                ],
            });
        }

        const configDirectory = join(home, ".config", TEST_APP_NAME);
        mkdirSync(configDirectory, { recursive: true });
        const configPath = join(configDirectory, "config.toml");
        writeFileSync(
            configPath,
            `[[server.users]]
name = "alice"
password = "alice-password"
`,
        );

        return { home, configPath };
    }

    /** Starts the installed server on the port of this worker. */
    async function startInstalled(server: {
        home: string;
        configPath: string;
    }): Promise<number> {
        const pid = processes.spawnServer({
            home: server.home,
            config: server.configPath,
        });

        installFixtureHttpTransport(VITEST_SERVER_PORT);
        await waitForPort(VITEST_SERVER_PORT);

        return pid;
    }

    it("is not used by default", async () => {
        const { home } = installedServer();
        const dataDir = serverDataDir(home, TEST_APP_NAME);

        // The app's own name, as the shell passes it.
        const { desktop, api } = await startDesktop(home, {
            REDOOR_APP_NAME: `${TEST_APP_NAME}-desktop`,
        });

        // None of the installed server's devices show up.
        expect((await api.listAgents()).map((agent) => agent.name)).toEqual([
            "local",
        ]);
        // Nothing of the app lands in the installed server's directory.
        expect(existsSync(join(dataDir, "desktop-port"))).toBe(false);
        expect(existsSync(join(dataDir, "users", "local"))).toBe(false);
        expect(await desktop.shutdown()).toBe(0);
    }, 60_000);

    it("serves the chosen user and leaves the installed server as it was", async () => {
        const server = installedServer();
        const config = readFileSync(server.configPath, "utf8");
        const installedPid = await startInstalled(server);

        const installedApi = new ApiClient(
            `http://127.0.0.1:${VITEST_SERVER_PORT}`,
        );

        await installedApi.login("alice", "alice-password");
        await processes.killAndWait(installedPid);

        const { desktop, url, api } = await startDesktop(server.home, {
            REDOOR_DESKTOP_USER: "alice",
        });

        const agent = await waitForBuiltIn(api);
        // Alice's own device is the one of this computer, and no second one was added.
        expect(agent.id).toBe(aliceDevice);
        expect((await api.listAgents()).map((entry) => entry.name)).toEqual([
            "alice-computer",
        ]);
        expect((await api.getCurrentUser()).name).toBe("alice");
        // Nothing of another user is started.
        expect(managedDaemonPid(bobDevice, server.home)).toBeNull();

        const withOldCookie = await fetch(`${url}/api/v1/agents`, {
            headers: installedApi.getAuthHeaders(),
        });

        // A session of the installed server does not open the app ...
        expect(withOldCookie.status).toBe(401);
        expect(await desktop.shutdown()).toBe(0);
        // ... whose config file was not touched ...
        expect(readFileSync(server.configPath, "utf8")).toBe(config);

        await startInstalled(server);
        // ... and the browser using the installed server is still signed in.
        expect((await installedApi.getCurrentUser()).name).toBe("alice");
    }, 120_000);

    it("needs no config file of the installed server", async () => {
        const server = installedServer();
        rmSync(server.configPath);

        const { desktop } = await startDesktop(server.home, {
            REDOOR_DESKTOP_USER: "alice",
        });

        // Starting did not create the starter login in its place.
        expect(existsSync(server.configPath)).toBe(false);
        expect(await desktop.shutdown()).toBe(0);
    }, 60_000);

    it("rejects an unusable user name", async () => {
        const desktop = new DesktopServer(newHome(), {
            REDOOR_DESKTOP_USER: "not/a name",
        });

        // The app shows this error instead of a window.
        expect(await desktop.exited).toBe(1);
        expect(desktop.stderr).toContain("REDOOR_DESKTOP_USER");
        expect(desktop.unreadLines).toEqual([]);
    }, 60_000);

    it("lets only one server use a directory", async () => {
        const server = installedServer();
        const installedPid = await startInstalled(server);
        const refused = new DesktopServer(server.home);
        // The app must not take this for a restart or a clean exit.
        expect(await refused.exited).toBe(1);
        expect(refused.stderr).toContain(
            `server is already running with PID ${installedPid}`,
        );
        // Without a ready line the app opens no window.
        expect(refused.unreadLines).toEqual([]);
        await processes.killAndWait(installedPid);

        const { desktop } = await startDesktop(server.home);

        const second = spawn(
            SERVER_PATH,
            ["server", "--config", server.configPath],
            {
                env: {
                    ...process.env,
                    HOME: server.home,
                    REDOOR_APP_NAME: TEST_APP_NAME,
                },
                stdio: ["ignore", "ignore", "pipe"],
            },
        );

        let stderr = "";
        second.stderr.on("data", (chunk: Buffer) => {
            stderr += chunk.toString();
        });

        const code = await new Promise((resolve) => {
            second.once("close", resolve);
        });

        // The other way around, the message names the app as what to quit.
        expect(code).toBe(1);
        expect(stderr).toContain(
            `server is already running with PID ${desktop.child.pid}`,
        );
        expect(stderr).toContain("quit the Redoor desktop app");
        expect(await desktop.shutdown()).toBe(0);
    }, 90_000);
});
