import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
    afterAll,
    beforeAll,
    describe,
    expect,
    it,
    onTestFinished,
} from "vitest";
import WebSocket from "ws";
import type { Agent, ApiClient } from "#ui/api/api-client.ts";
import {
    LanguageServerWindow,
    fakeServerRequest,
    findServer,
    languageServerSocketUrl,
    removeServer,
    startServer,
    waitForStatus,
} from "./language-server-test-utils";
import {
    ALL_PERMISSIONS,
    ProcessManager,
    TempFileManager,
    createAccessToken,
    processIsAlive,
    startServerAndAgent,
    waitForValue,
} from "./test-utils";

const processManager = new ProcessManager();

const tempFiles = new TempFileManager();

const agentCwd = tempFiles.tempDirectory({ suffix: "-language-server-agent" });

/** Names no language server. */
const UNKNOWN_ID = "00000000-0000-4000-8000-000000000000";

let api: ApiClient;

let agent: Agent;

let baseUrl: string;

beforeAll(async () => {
    const started = await startServerAndAgent({
        processManager,
        agentName: "language-server-agent",
        agentCwd,
        // A fixture shell, so discovery does not run the developer's own profile.
        agentEnv: { SHELL: "/bin/sh" },
    });

    api = started.apiClient;
    agent = started.testAgent;
    baseUrl = `http://127.0.0.1:${started.serverPort}`;
}, 30_000);

afterAll(async () => {
    await processManager.killAll();
    tempFiles.cleanup();
});

/** Creates a project directory of its own, since one server runs per project. */
function project(name: string): string {
    const root = join(agentCwd, name);
    mkdirSync(root, { recursive: true });

    return root;
}

/** Reads a server's whole log as text. */
async function logText(id: string): Promise<string> {
    const { lines } = await agent.languageServerLogs(id);

    return lines.map((line) => `${line.source}: ${line.text}`).join("\n");
}

describe("language server discovery", () => {
    it("finds the server of a project and explains an unusable one", async () => {
        const root = project("discover");
        mkdirSync(join(root, "node_modules/typescript"), { recursive: true });
        writeFileSync(
            join(root, "node_modules/typescript/package.json"),
            JSON.stringify({ version: "5.9.0" }),
        );

        const found = await agent.discoverLanguageServers(
            join(root, "src/main.ts"),
        );

        // The path need not exist yet; the editor asks for new files too.
        expect(found.candidates).toHaveLength(1);
        expect(found.candidates[0]).toMatchObject({
            config_id: "typescript",
            name: "TypeScript",
            project_root: root,
            executable: null,
            version: "5.9.0",
        });
        // The user learns that an upgrade would help.
        expect(found.candidates[0]?.problem).toContain("7");

        // Custom specs discover arbitrary languages by root markers and keep project root separate from scope.
        const customRoot = join(root, "worktrees/feat-a");
        mkdirSync(join(customRoot, "cmd"), { recursive: true });
        writeFileSync(join(customRoot, "go.mod"), "module example.com/a\n");

        const custom = await agent.discoverLanguageServers(
            join(customRoot, "cmd/main.go"),
            {
                servers: [
                    {
                        id: "gopls",
                        name: "gopls",
                        group: null,
                        command: [process.execPath],
                        root_markers: ["go.mod"],
                        scope_path: join(root, "worktrees"),
                        path: null,
                    },
                ],
            },
        );

        expect(custom.candidates[0]).toMatchObject({
            config_id: "gopls",
            name: "gopls",
            project_root: customRoot,
            executable: process.execPath,
            problem: null,
        });

        // Unsupported languages have no candidate rather than an error.
        expect(
            await agent.discoverLanguageServers(join(root, "a.txt")),
        ).toEqual({ candidates: [], alternatives: [] });
        await expect(
            agent.discoverLanguageServers("relative.ts"),
        ).rejects.toMatchObject({ status: 400 });
    });

    it("prefers installed servers within a group and adds companions", async () => {
        const root = project("discover-groups");
        writeFileSync(join(root, "app.toml"), "");

        /** A definition for the project, installed when its program exists. */
        const spec = (id: string, group: string | null, program: string) => ({
            id,
            name: id,
            group,
            command: [program],
            root_markers: ["app.toml"],
            scope_path: null,
            path: null,
        });

        const found = await agent.discoverLanguageServers(
            join(root, "main.foo"),
            {
                servers: [
                    spec("missing", "main", "/does/not/exist"),
                    spec("installed", "main", process.execPath),
                    spec("spare", "main", process.execPath),
                    spec("companion", null, process.execPath),
                    spec("linter", "lint", "/does/not/exist"),
                ],
            },
        );

        // One server per group, and a missing one must not hide one that works. The linter has
        // no installed alternative, so its problem is what the user needs to see.
        expect(
            found.candidates.map((candidate) => [
                candidate.config_id,
                candidate.executable !== null,
            ]),
        ).toEqual([
            ["installed", true],
            ["companion", true],
            ["linter", false],
        ]);
        // The rest of the group stays available for switching.
        expect(
            found.alternatives.map((candidate) => [
                candidate.config_id,
                candidate.group,
            ]),
        ).toEqual([
            ["missing", "main"],
            ["spare", "main"],
        ]);
    });
});

describe("language server lifecycle", () => {
    it("starts one server per project and lists it with its usage", async () => {
        const root = project("start");
        const request = fakeServerRequest(root, {
            config_path: join(root, "src"),
        });
        const server = await startServer(agent, request);

        // The answer comes before the server is ready.
        expect(server).toMatchObject({
            config_id: "rust_analyzer",
            name: "rust-analyzer",
            project_root: root,
            // The UI needs it to find the configuration for a restart.
            config_path: request.config_path,
            command: request.command,
            attached: false,
        });

        const running = await waitForStatus(agent, server.id, "running");
        // The server reported its version in its handshake.
        expect(running.version).toBe("1.2.3");
        expect(running.usage?.memory_bytes).toBeGreaterThan(0);
        expect(running.usage?.process_count).toBeGreaterThan(0);

        // A second start, such as from another window, gets the same run.
        expect((await agent.startLanguageServer(request)).id).toBe(server.id);

        const sampled = await waitForValue({
            description: "a second CPU sample",
            predicate: async () => {
                const usage = (await findServer(agent, server.id))?.usage;

                return usage?.cpu_percent === null ? undefined : usage;
            },
        });

        // A rate needs two samples, so it only appears when listing again.
        expect(sampled?.cpu_percent).toBeGreaterThanOrEqual(0);
    });

    it("keeps the limits a server was started with", async () => {
        const limits = { idle_minutes: null, detached_minutes: 45 };

        const server = await startServer(
            agent,
            fakeServerRequest(project("limits"), { timeouts: limits }),
        );

        // The limits, also "never", have to reach the agent, which enforces them.
        expect((await findServer(agent, server.id))?.timeouts).toEqual(limits);

        // Zero would stop the server before anyone could use it.
        await expect(
            agent.startLanguageServer(
                fakeServerRequest(project("no-limits"), {
                    timeouts: { idle_minutes: 0, detached_minutes: 10 },
                }),
            ),
        ).rejects.toThrow();
    });

    it("passes the environment and settings but never the agent token", async () => {
        const root = project("environment");

        const server = await startServer(
            agent,
            fakeServerRequest(root, {
                env: { FAKE_VALUE: "secret-value" },
                settings: { check: { command: "clippy" } },
            }),
        );

        const window = new LanguageServerWindow(api, { agent, id: server.id });

        // The user's settings reach the server in its handshake.
        expect(await window.initialize()).toMatchObject({
            initializationOptions: { check: { command: "clippy" } },
        });
        // The token would let the server pass as the redoor server.
        expect((await window.request("test/environment")).result).toEqual({
            cwd: root,
            value: "secret-value",
            token: null,
        });
        // The log is meant to be shared when asking for help.
        expect(await logText(server.id)).not.toMatch(/secret-value|clippy/);
    });

    it("returns log lines after a position", async () => {
        const server = await startServer(
            agent,
            fakeServerRequest(project("logs")),
        );

        const text = await waitForValue({
            description: "all log sources",
            predicate: async () => {
                const log = await logText(server.id);

                return ["redoor: ", "stderr: ", "server: "].every((source) =>
                    log.includes(source),
                )
                    ? log
                    : undefined;
            },
        });

        // Each source is kept with what it said.
        expect(text).toContain("stderr: fake server started");
        expect(text).toContain("server: hello log");

        const { lines } = await agent.languageServerLogs(server.id);
        const second = lines[1];
        const rest = await agent.languageServerLogs(server.id, {
            after: lines[0]?.seq,
        });

        // A follower continues without repeating or skipping a line.
        expect(rest.lines[0]).toEqual(second);
        // Nothing new gives an empty answer.
        expect(
            (await agent.languageServerLogs(server.id, { after: 1_000_000 }))
                .lines,
        ).toEqual([]);
    });

    it("stops a server, keeps its entry and then removes it", async () => {
        const server = await startServer(
            agent,
            fakeServerRequest(project("stop")),
        );

        await waitForStatus(agent, server.id, "running");
        const window = new LanguageServerWindow(api, { agent, id: server.id });
        await window.initialize();
        await agent.deleteLanguageServer(server.id);

        // The window is told why, so it does not attach again.
        expect(await window.waitForEvent("stopped")).toMatchObject({
            reason: "requested",
        });
        await window.waitForClose();

        const stopped = await findServer(agent, server.id);
        // The answer came after the process was gone.
        expect(stopped).toMatchObject({
            status: { type: "stopped", reason: "requested" },
            attached: false,
            usage: null,
        });

        const pid = Number(/process (\d+)/.exec(await logText(server.id))?.[1]);

        expect(pid).toBeGreaterThan(0);
        expect(processIsAlive(pid)).toBe(false);

        await agent.deleteLanguageServer(server.id);
        // Removing a stopped entry clears it from the list.
        expect(await findServer(agent, server.id)).toBeUndefined();
        await expect(
            agent.deleteLanguageServer(server.id),
        ).rejects.toMatchObject({ status: 404 });
    });

    it("restarts with a new id, also after a stop", async () => {
        const request = fakeServerRequest(project("restart"));
        const first = await startServer(agent, request);
        await waitForStatus(agent, first.id, "running");
        const second = await agent.restartLanguageServer(first.id, request);

        // A window holding the old id can never reach the new run by accident.
        expect(second.id).not.toBe(first.id);
        expect((await findServer(agent, first.id))?.status.type).toBe(
            "stopped",
        );
        await waitForStatus(agent, second.id, "running");

        await agent.deleteLanguageServer(second.id);
        const third = await agent.restartLanguageServer(second.id, request);
        // A stopped entry offers the same button.
        await waitForStatus(agent, third.id, "running");

        await removeServer(agent, second.id);
        await removeServer(agent, third.id);
    });

    it("reports a crash and a program that cannot start", async () => {
        const root = project("crash");
        const server = await startServer(agent, fakeServerRequest(root));
        const window = new LanguageServerWindow(api, { agent, id: server.id });
        await window.initialize();
        void window.request("test/crash").catch(() => {});

        const event = await window.waitForEvent("stopped");
        // The exit code and the last words are what the user can act on.
        expect(event.reason).toBe("failed");
        expect(event.message).toContain("code 3");
        expect(event.message).toContain("fake server panicked");
        // The list tells the same to a window that opens later.
        expect((await findServer(agent, server.id))?.status).toMatchObject({
            type: "stopped",
            reason: "failed",
            message: event.message,
        });

        const missing = await startServer(
            agent,
            fakeServerRequest(root, { command: ["./missing-server"] }),
        );

        // A wrong command is shown like any other failure.
        expect(missing.status).toMatchObject({
            type: "stopped",
            reason: "failed",
        });
    });

    it("keeps running while the redoor server restarts", async () => {
        const server = await startServer(
            agent,
            fakeServerRequest(project("server-restart")),
        );

        const window = new LanguageServerWindow(api, { agent, id: server.id });
        await window.initialize();
        const before = (await api.getServerInfo()).boot_id;
        await api.restartServer();

        // Without a final event the browser knows that it may attach again.
        await window.waitForClose();
        expect(
            window.events.filter(
                (event) => event.type !== "ready" && event.type !== "activity",
            ),
        ).toEqual([]);

        const listed = await waitForValue({
            description: "the server to be listed after the restart",
            timeoutMs: 20_000,
            predicate: async () =>
                (await api.getServerInfo()).boot_id === before
                    ? undefined
                    : findServer(agent, server.id),
        });

        // It is the same run with its loaded project.
        expect(listed.status.type).toBe("running");
        const again = new LanguageServerWindow(api, { agent, id: server.id });
        await again.initialize();
        const received = await again.receivedByServer();
        expect(
            received.filter((message) => message.method === "initialize"),
        ).toHaveLength(1);
    }, 30_000);
});

describe("language server windows", () => {
    it("serves one window at a time and closes its documents", async () => {
        const server = await startServer(
            agent,
            fakeServerRequest(project("windows")),
        );

        // Attaching works while the server is still starting.
        const first = new LanguageServerWindow(api, { agent, id: server.id });
        expect(await first.initialize()).toMatchObject({
            capabilities: { hoverProvider: true },
        });

        const hover = await first.request("textDocument/hover", { a: "ä" });
        // The answer comes back under the window's own id with intact contents.
        expect(hover.result).toEqual({
            method: "textDocument/hover",
            params: { a: "ä" },
        });

        const large = "x".repeat(300_000);
        const echoed = await first.request("test/echo", { large });
        // Messages above one stream frame are reassembled in both directions.
        expect(echoed.result).toEqual({
            method: "test/echo",
            params: { large },
        });
        expect((await findServer(agent, server.id))?.attached).toBe(true);

        // A document outside the project, as definitions in dependencies are.
        const uri = "file:///usr/lib/dependency.rs";
        first.notifyServer("textDocument/didOpen", {
            textDocument: { uri, languageId: "rust", version: 1, text: "" },
        });

        const refused = new LanguageServerWindow(api, { agent, id: server.id });
        await refused.waitForClose();
        // A second window must ask before it interrupts the first one.
        expect(refused.events).toEqual([{ type: "in_use" }]);
        // Another request proves that the first one was not disturbed.
        await first.request("test/echo");

        const second = new LanguageServerWindow(api, {
            agent,
            id: server.id,
            takeOver: true,
        });
        await first.waitForEvent("taken_over");
        await first.waitForClose();
        // Each window gets the handshake it expects, though the server had one.
        expect(await second.initialize()).toMatchObject({
            capabilities: { hoverProvider: true },
        });

        const received = await second.receivedByServer();
        // The first window's unsaved text must not stay behind.
        expect(received).toContainEqual({
            method: "textDocument/didClose",
            params: { textDocument: { uri } },
        });

        second.socket.close();
        await waitForValue({
            description: "the window to be detached",
            predicate: async () =>
                (await findServer(agent, server.id))?.attached === false,
        });
        // Closing the page only detaches; the server keeps its loaded project.
        expect((await findServer(agent, server.id))?.status.type).toBe(
            "running",
        );
    });

    it("lets a page replace its own attachment without taking over", async () => {
        const server = await startServer(
            agent,
            fakeServerRequest(project("reconnect")),
        );

        const window = randomUUID();
        const target = { agent, id: server.id, window };
        const old = new LanguageServerWindow(api, target);
        await old.initialize();
        const reconnected = new LanguageServerWindow(api, target);
        // The page's dead connection must not lock the page out.
        await reconnected.initialize();
        await old.waitForClose();
        // A final event would tell the page that somebody else took over.
        expect(old.events.map((event) => event.type)).not.toContain(
            "taken_over",
        );

        // The id is needed to tell the two cases apart.
        expect(
            await refusedUpgrade(
                languageServerSocketUrl(api, { ...target, window: "page-1" }),
            ),
        ).toBe(400);
    });

    it("shows what the server is busy with", async () => {
        const server = await startServer(
            agent,
            fakeServerRequest(project("activity")),
        );

        const first = new LanguageServerWindow(api, { agent, id: server.id });
        await first.initialize();
        // A quiet server says so, so the editor need not guess.
        expect(first.events.slice(0, 2)).toEqual([
            { type: "ready" },
            { type: "activity", activity: null },
        ]);

        await first.request("test/progress", {
            kind: "begin",
            title: "Indexing",
        });
        await first.request("test/progress", {
            kind: "report",
            message: "12/340 (serde)",
            percentage: 3,
        });

        const activity = {
            title: "Indexing",
            message: "12/340 (serde)",
            percentage: 3,
        };

        await first.waitFor("the reported progress", () =>
            first.events.find(
                (event) =>
                    event.type === "activity" &&
                    event.activity?.percentage === 3,
            ),
        );
        // The view of all servers shows the same.
        expect((await findServer(agent, server.id))?.activity).toEqual(
            activity,
        );

        const second = new LanguageServerWindow(api, {
            agent,
            id: server.id,
            takeOver: true,
        });
        await second.initialize();
        // A window that opens in the middle of the work learns it at once.
        expect(second.events.slice(0, 2)).toEqual([
            { type: "ready" },
            { type: "activity", activity },
        ]);

        await second.request("test/progress", { kind: "end" });
        // The end is what makes the editor trust the results.
        await second.waitFor("the end of the work", () =>
            second.events.find(
                (event) => event.type === "activity" && event.activity === null,
            ),
        );
        expect((await findServer(agent, server.id))?.activity).toBeNull();
    });

    it("answers an attach to an unknown server with a final event", async () => {
        const window = new LanguageServerWindow(api, {
            agent,
            id: UNKNOWN_ID,
        });

        await window.waitForClose();
        // Without it the browser would keep attaching to a server that is gone.
        expect(window.events).toMatchObject([
            { type: "stopped", reason: null },
        ]);
    });
});

/** Tries to open a socket that must be refused and returns the HTTP status. */
async function refusedUpgrade(url: string, origin?: string) {
    const socket = new WebSocket(url, {
        headers: api.getAuthHeaders(),
        origin,
    });

    onTestFinished(() => socket.terminate());

    return new Promise<number | undefined>((resolve, reject) => {
        socket.once("open", () => reject(new Error("upgraded")));
        socket.once("error", reject);
        socket.once("unexpected-response", (_request, response) =>
            resolve(response.statusCode),
        );
    });
}

describe("language server access", () => {
    it("refuses access tokens on every route", async () => {
        const { token } = await createAccessToken(api, {
            permissions: ALL_PERMISSIONS,
        });

        const base = `/api/v1/agents/${agent.id}/language-servers`;
        const id = UNKNOWN_ID;

        const routes = [
            ["GET", base],
            ["POST", base],
            ["POST", `${base}/discover`],
            ["POST", `${base}/${id}/restart`],
            ["DELETE", `${base}/${id}`],
            ["GET", `${base}/${id}/logs`],
            ["GET", `${base}/${id}/ws`],
        ] as const;

        for (const [method, path] of routes) {
            const response = await fetch(`${baseUrl}${path}`, {
                method,
                headers: {
                    Authorization: `Bearer ${token}`,
                    Connection: "close",
                },
            });

            await response.text();
            // Starting a server runs code, which no token permission covers here.
            expect(response.status, `${method} ${path}`).toBe(403);
        }
    });

    it("refuses a websocket from another origin", async () => {
        const status = await refusedUpgrade(
            languageServerSocketUrl(api, { agent, id: UNKNOWN_ID }),
            "https://evil.example",
        );

        // Another site must not read files through the user's session.
        expect(status).toBe(403);
    });
});

// Last: it restarts the suite's agent.
describe("agent restart", () => {
    it("leaves no language server process behind", async () => {
        // `sleep` ignores its closed pipes, so only the agent can end it.
        const server = await agent.startLanguageServer(
            fakeServerRequest(project("agent-restart"), {
                command: ["sleep", "300"],
            }),
        );

        const pid = Number(/process (\d+)/.exec(await logText(server.id))?.[1]);

        expect(processIsAlive(pid)).toBe(true);
        await agent.restart();
        await waitForValue({
            description: "the language server process to be gone",
            predicate: async () => !processIsAlive(pid),
        });
        const list = await waitForValue({
            description: "the restarted agent to answer",
            timeoutMs: 20_000,
            predicate: async () => {
                const { servers } = await agent.listLanguageServers();

                return servers.some((entry) => entry.id === server.id)
                    ? undefined
                    : servers;
            },
        });

        // The new process never starts anything by itself.
        expect(list).toEqual([]);
    }, 30_000);
});

describe("agent termination", () => {
    it.each(["SIGTERM", "SIGINT", "SIGHUP"] as const)(
        "leaves no language server process behind on %s",
        async (signal) => {
            const name = `language-server-${signal.toLowerCase()}`;

            const pid = processManager.spawnAgent({
                wsAddress: `${baseUrl.replace("http", "ws")}/api/v1/agent/ws`,
                name,
                cwd: agentCwd,
                home: agentCwd,
                env: { SHELL: "/bin/sh" },
            });

            const own = await waitForValue({
                description: `${name} to connect`,
                timeoutMs: 20_000,
                predicate: async () =>
                    (await api.listAgents()).find(
                        (listed) =>
                            listed.name === name &&
                            listed.status === "connected",
                    ),
            });

            // `sleep` ignores its closed pipes, like a server that never starts reading.
            const server = await own.startLanguageServer(
                fakeServerRequest(project(name), { command: ["sleep", "300"] }),
            );

            const { lines } = await own.languageServerLogs(server.id);
            const serverPid = Number(
                /process (\d+)/.exec(
                    lines.map((line) => line.text).join("\n"),
                )?.[1],
            );

            expect(processIsAlive(serverPid)).toBe(true);
            process.kill(pid, signal);
            await processManager.waitForExit(pid);
            // Service managers and shells must see the same end as without a handler.
            expect(processManager.getProcess(pid)?.signalCode).toBe(signal);
            await waitForValue({
                description: "the language server process to be gone",
                predicate: async () => !processIsAlive(serverPid),
            });
        },
        30_000,
    );
});
