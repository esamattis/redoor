import { execFile } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import {
    afterAll,
    beforeAll,
    describe,
    expect,
    it,
    onTestFinished,
} from "vitest";
import WebSocket from "ws";

import { ApiClient } from "#ui/api/api-client.ts";
import type { Agent } from "#ui/api/api-client.ts";
import { approveAgent, waitForPendingAgent } from "./agent-approval-utils";
import {
    FakeAgent,
    FakeAgentRejectedError,
    upgradeAgentSocket,
} from "./fake-agent";
import { agentIdentity } from "./test-agent-identities";
import {
    agentDataDir,
    browserFetch,
    generateDeviceId,
    managedDaemonPid,
    processIsAlive,
    ProcessManager,
    removeAgentDataDir,
    seedUserWorkspace,
    SERVER_PATH,
    serverDataDir,
    TempFileManager,
    TEST_APP_NAME,
    TEST_PASSWORD,
    TEST_USERNAME,
    VITEST_SERVER_PORT,
    waitForPort,
    waitForValue,
    webSocketDataToString,
} from "./test-utils";

/** Agent token of the account the tests use; one test rotates it. */
let agentToken = "trust-agent-token";

const OTHER_USER = "trust-other-user";

const OTHER_TOKEN = "trust-other-token";

const MANAGED_AGENT = "trust-managed";

const MANAGED_ID = "dev_trustmanagedagentaaa";

const baseUrl = `http://127.0.0.1:${VITEST_SERVER_PORT}`;

const wsAddress = `ws://127.0.0.1:${VITEST_SERVER_PORT}/api/v1/agent/ws`;

const processes = new ProcessManager();

const tempFiles = new TempFileManager();

const api = new ApiClient(baseUrl);

const otherApi = new ApiClient(baseUrl);

let serverHome: string;

let serverConfig: string;

let serverPid: number;

/** How many servers this file started, so each one keeps its own log. */
let serverStarts = 0;

/** Starts a server on the shared data directory and signs both users in. */
async function startServer(): Promise<void> {
    process.env.REDOOR_PORT = VITEST_SERVER_PORT.toString();
    serverStarts += 1;
    serverPid = processes.spawnServer({
        config: serverConfig,
        home: serverHome,
        log: join(
            import.meta.dirname,
            "..",
            "log",
            `agent-trust-server-${serverStarts}.log`,
        ),
    });
    await waitForPort(VITEST_SERVER_PORT);
    await api.login(TEST_USERNAME, TEST_PASSWORD);
    await otherApi.login(OTHER_USER, TEST_PASSWORD);
}

/** The inventory row of `name`, if the server lists one. */
async function agentNamed(name: string): Promise<Agent | undefined> {
    return (await api.listAgents()).find((agent) => agent.name === name);
}

/** Waits until `name` is connected on another connection than `previous`. */
async function waitForConnected(
    name: string,
    previous?: string | null,
): Promise<Agent> {
    return waitForValue({
        timeoutMs: 30_000,
        description: `${name} to connect`,
        predicate: async () => {
            const agent = await agentNamed(name);

            return agent?.status === "connected" &&
                agent.connectionId !== previous
                ? agent
                : undefined;
        },
    });
}

/** Starts a real agent that no server knows yet, in a data directory of its own. */
function spawnUnknownAgent(name: string, env?: NodeJS.ProcessEnv) {
    const appName = `${TEST_APP_NAME}-${name}`;
    const cwd = tempFiles.tempDirectory({ suffix: `-${name}` });
    removeAgentDataDir(appName);

    const pid = processes.spawnAgent({
        wsAddress,
        name,
        cwd,
        home: cwd,
        token: agentToken,
        appName,
        approved: false,
        env,
    });

    onTestFinished(async () => {
        await processes.killAndWait(pid);
        removeAgentDataDir(appName);
    });

    return {
        pid,
        dataDir: agentDataDir(appName),
        output: () => processes.getStdout(pid),
        /** Runs a `redoor agent` utility in the agent's namespace. */
        run: async (command: string) => {
            const result = await promisify(execFile)(
                SERVER_PATH,
                ["agent", command],
                { env: { ...process.env, REDOOR_APP_NAME: appName } },
            );

            return result.stdout.trim();
        },
    };
}

/** Why the server refuses a scripted agent, or `null` when it lets the agent in. */
async function refusal(
    options: Parameters<typeof FakeAgent.connect>[0],
): Promise<string | null> {
    try {
        const agent = await FakeAgent.connect({ ...options, approve: false });
        agent.close();

        return null;
    } catch (error) {
        if (error instanceof FakeAgentRejectedError) {
            return error.reason;
        }

        throw error;
    }
}

/** Options of a scripted agent with an identity of its own that nobody approved. */
function stranger(agentName: string, agentId = generateDeviceId()) {
    return {
        serverPort: VITEST_SERVER_PORT,
        token: agentToken,
        agentName,
        identity: agentIdentity(agentId, `key of ${agentName}`),
    };
}

/** Collects the UI events of the test user's browser. */
async function collectUiEvents(): Promise<string[]> {
    const events: string[] = [];

    const socket = new WebSocket(
        `ws://127.0.0.1:${VITEST_SERVER_PORT}/api/v1/ui/ws`,
        { headers: { ...api.getAuthHeaders(), Origin: baseUrl } },
    );

    onTestFinished(() => socket.close());
    socket.on("message", (data) => events.push(webSocketDataToString(data)));
    await new Promise<void>((resolve, reject) => {
        socket.once("open", () => resolve());
        socket.once("error", reject);
    });

    return events;
}

/** Waits for the next approval event after the first `count` ones. */
async function waitForApprovalEvents(
    events: string[],
    count: number,
): Promise<void> {
    await waitForValue({
        description: `${count} approval events`,
        predicate: async () =>
            events.filter((event) => event.includes("agent_approvals_changed"))
                .length >= count,
    });
}

beforeAll(async () => {
    serverHome = tempFiles.tempDirectory({ suffix: "-trust" });
    serverConfig = tempFiles.create(
        `[[server.users]]
name = "${TEST_USERNAME}"
password = "${TEST_PASSWORD}"

[[server.users]]
name = "${OTHER_USER}"
password = "${TEST_PASSWORD}"

[server]
`,
        { suffix: ".toml" },
    );
    seedUserWorkspace({
        home: serverHome,
        appName: TEST_APP_NAME,
        username: TEST_USERNAME,
        agentToken,
        approveTestAgents: false,
        agents: [
            {
                kind: "local",
                id: MANAGED_ID,
                name: MANAGED_AGENT,
                home: serverHome,
                terminal_env: {},
            },
        ],
    });
    seedUserWorkspace({
        home: serverHome,
        appName: TEST_APP_NAME,
        username: OTHER_USER,
        agentToken: OTHER_TOKEN,
        approveTestAgents: false,
    });
    await startServer();
}, 60_000);

afterAll(async () => {
    await processes.killAll();
    tempFiles.cleanup();
});

describe("Approving agents", () => {
    it("lets a new agent in only after its user approved its key", async () => {
        const name = "trust-new";
        const events = await collectUiEvents();
        const agent = spawnUnknownAgent(name);

        const pending = await waitForPendingAgent(
            api,
            (candidate) => candidate.agent_name === name,
        );

        // Open browsers learn about the waiting agent without polling.
        await waitForApprovalEvents(events, 1);
        // The user compares this value with the one on the device before approving.
        expect(await agent.run("fingerprint")).toBe(pending.fingerprint);
        await waitForValue({
            description: "the agent to log its fingerprint",
            predicate: async () =>
                agent.output().includes("waits for approval in the web UI") &&
                agent.output().includes(pending.fingerprint),
        });
        expect(pending).toMatchObject({
            remote_address: "127.0.0.1",
            forwarded_for: null,
            approved_fingerprint: null,
        });
        // A waiting agent is not a device yet, so nothing can be routed to it.
        expect(await agentNamed(name)).toBeUndefined();

        // The agent keeps asking while nobody answers, without another event each time.
        await waitForValue({
            description: "the agent to ask again",
            predicate: async () =>
                (await api.getAgentApprovals()).pending.some(
                    (candidate) =>
                        candidate.id === pending.id &&
                        candidate.last_seen > pending.last_seen &&
                        candidate.first_seen === pending.first_seen,
                ),
        });
        expect(
            events.filter((event) => event.includes("agent_approvals_changed")),
        ).toHaveLength(1);

        await api.approveAgent(pending.id);

        const connected = await waitForConnected(name);

        // The approval applies to the running agent; nobody has to restart it.
        expect((await connected.echo("trusted")).message).toBe("trusted");
        await waitForApprovalEvents(events, 2);

        const approvals = await api.getAgentApprovals();

        expect(approvals.pending).toEqual([]);
        // The decision stays listed, so it can be removed also while the device is offline.
        expect(
            approvals.decisions.find((decision) => decision.id === pending.id),
        ).toMatchObject({
            agent_id: connected.id,
            agent_name: name,
            fingerprint: pending.fingerprint,
            decision: "approved",
        });
        // There is nothing left to approve or deny.
        await expect(api.approveAgent(pending.id)).rejects.toMatchObject({
            status: 404,
        });
        await expect(api.denyAgent(pending.id)).rejects.toMatchObject({
            status: 404,
        });

        await processes.killAndWait(serverPid);
        await startServer();
        // Neither side's restart asks the user again.
        await waitForConnected(name, connected.connectionId);
    }, 60_000);

    it("remembers a denial until it is changed", async () => {
        const name = "trust-denied";
        const agent = stranger(name);
        expect(await refusal(agent)).toBe("pending_approval");

        const pending = await waitForPendingAgent(
            api,
            (candidate) => candidate.agent_name === name,
        );

        await api.denyAgent(pending.id);
        // The agent is told, and asking again does not bring the question back.
        expect(await refusal(agent)).toBe("denied");
        const denied = await api.getAgentApprovals();
        expect(denied.pending).toEqual([]);
        expect(
            denied.decisions.find((decision) => decision.id === pending.id)
                ?.decision,
        ).toBe("denied");

        await api.removeAgentDecision(pending.id);
        // Without the decision the user is asked again.
        expect(await refusal(agent)).toBe("pending_approval");
        await api.denyAgent(pending.id);
        // A denial made by mistake can be turned into an approval directly.
        await api.approveAgent(pending.id);
        expect(await refusal(agent)).toBeNull();

        await api.removeAgentDecision(pending.id);
        await expect(
            api.removeAgentDecision(pending.id),
        ).rejects.toMatchObject({ status: 404 });
    });

    it("disconnects a device whose approval is removed, which then asks again", async () => {
        const name = "trust-removed";
        const agent = spawnUnknownAgent(name);
        const { id } = await approveAgent(api, name);
        await waitForConnected(name);

        await api.removeAgentDecision(id);

        // The same process asks again instead of exiting or keeping its connection.
        await approveAgent(api, name);
        await waitForConnected(name);
        expect(processes.getProcess(agent.pid)?.exitCode).toBeNull();

        const fake = await FakeAgent.connect({
            ...stranger("trust-removed-fake"),
        });

        onTestFinished(() => fake.close());

        const decision = (await api.getAgentApprovals()).decisions.find(
            (candidate) => candidate.agent_id === fake.agentId,
        );

        if (decision === undefined) {
            throw new Error("The scripted agent was not approved");
        }

        const closed = new Promise<void>((resolve) => {
            fake.control.once("close", () => resolve());
        });

        await api.removeAgentDecision(decision.id);
        expect(
            await fake.waitForFrame((frame) => frame.type === "rejected"),
        ).toMatchObject({ reason: "pending_approval" });
        // An agent that ignores the message loses its socket all the same.
        await closed;
    }, 60_000);

    it("keeps a device connected when another key claims its id", async () => {
        const name = "trust-claimed";

        const device = await FakeAgent.connect(stranger(name));
        onTestFinished(() => device.close());

        const impostor = stranger("trust-impostor", device.agentId);
        expect(await refusal(impostor)).toBe("pending_approval");

        const pending = await waitForPendingAgent(
            api,
            (candidate) => candidate.agent_id === device.agentId,
        );

        const approved = agentIdentity(device.agentId, `key of ${name}`);
        // The UI can warn that this is not the machine the user approved.
        expect(pending.approved_fingerprint).toBe(approved.fingerprint);
        expect(pending.fingerprint).toBe(impostor.identity.fingerprint);

        const listed = await agentNamed(name);

        // The device keeps its connection and no conflict is reported for it.
        expect(listed?.connectionId).toBe(device.connectionId);
        expect(listed?.duplicateId).toBeNull();

        await api.approveAgent(pending.id);
        // Approving a reinstalled agent takes the old key's place, live connection included.
        expect(
            await device.waitForFrame((frame) => frame.type === "rejected"),
        ).toMatchObject({ reason: "pending_approval" });
        expect(await refusal(impostor)).toBeNull();
        expect(
            await refusal({ ...stranger(name), identity: approved }),
        ).toBe("pending_approval");
    });

    it("keeps decisions and waiting agents of different users apart", async () => {
        const name = "trust-isolated";
        const agent = stranger(name);
        expect(await refusal(agent)).toBe("pending_approval");

        const pending = await waitForPendingAgent(
            api,
            (candidate) => candidate.agent_name === name,
        );

        // Another user of the server does not see the agent and cannot decide about it.
        expect(await otherApi.getAgentApprovals()).toEqual({
            pending: [],
            decisions: [],
        });
        for (const decide of [
            () => otherApi.approveAgent(pending.id),
            () => otherApi.denyAgent(pending.id),
        ]) {
            // Started here, because a refusal that arrives before it is awaited is unhandled.
            await expect(decide()).rejects.toMatchObject({ status: 404 });
        }

        await api.approveAgent(pending.id);
        await expect(
            otherApi.removeAgentDecision(pending.id),
        ).rejects.toMatchObject({ status: 404 });
        // The approval only counts for the account whose token the agent proves.
        expect(await refusal({ ...agent, token: OTHER_TOKEN })).toBe(
            "pending_approval",
        );
    });

    it("rejects decisions sent by another site", async () => {
        const cookie = api.getAuthHeaders().Cookie ?? "";

        const response = await fetch(`${baseUrl}/api/v1/agent-token/rotate`, {
            method: "POST",
            headers: { Cookie: cookie, Origin: "https://evil.example" },
        });

        // A page the user happens to visit must not act with their session.
        expect(response.status).toBe(403);
        // The session itself is fine, so the refusal was about the origin.
        const own = await browserFetch(baseUrl, cookie, {
            path: "/api/v1/agent-approvals",
        });

        expect(own.status).toBe(200);
    });
});

describe("Trusting the server", () => {
    it("refuses a server with another key until the agent is told to forget the old one", async () => {
        const name = "trust-pinned";
        const agent = spawnUnknownAgent(name);
        await approveAgent(api, name);
        const connected = await waitForConnected(name);
        const pinned = (await api.getServerInfo()).server_fingerprint;
        await waitForValue({
            description: "the agent to pin the server",
            predicate: async () =>
                readFileSync(join(agent.dataDir, "pinned-server"), "utf8")
                    .trim() === pinned,
        });

        // The same address and agent token but another key, like a server someone else runs
        // with a leaked token.
        await processes.killAndWait(serverPid);
        rmSync(
            join(
                serverDataDir(serverHome, TEST_APP_NAME),
                "server-identity-key",
            ),
        );
        await startServer();
        const presented = (await api.getServerInfo()).server_fingerprint;
        expect(presented).not.toBe(pinned);

        await waitForValue({
            timeoutMs: 20_000,
            description: "the agent to refuse the new server",
            predicate: async () =>
                agent
                    .output()
                    .includes(`expected ${pinned}, but the server has ${presented}`),
        });
        // The operator learns what to do when the change is legitimate.
        expect(agent.output()).toContain("redoor agent forget-server");
        // The agent said nothing about itself to the server it does not trust.
        expect((await agentNamed(name))?.status).not.toBe("connected");
        expect((await api.getAgentApprovals()).pending).toEqual([]);

        expect(await agent.run("forget-server")).toContain("Deleted");
        // The running agent picks it up, and its own key is still approved.
        await waitForConnected(name, connected.connectionId);
    }, 60_000);

    it("checks a configured fingerprint on the first connection", async () => {
        const { server_fingerprint: right } = await api.getServerInfo();
        const wrong = agentIdentity(generateDeviceId(), "wrong server");

        const refusing = spawnUnknownAgent("trust-configured-wrong", {
            REDOOR_AGENT_SERVER_FINGERPRINT: wrong.fingerprint,
        });

        await waitForValue({
            description: "the agent to refuse the server",
            predicate: async () =>
                refusing.output().includes(`expected ${wrong.fingerprint}`),
        });
        // The agent never introduced itself, although it had no pinned server yet.
        expect((await api.getAgentApprovals()).pending).toEqual([]);

        spawnUnknownAgent("trust-configured-right", {
            REDOOR_AGENT_SERVER_FINGERPRINT: right,
        });
        // The fingerprint the UI shows is the one the agent checks.
        await approveAgent(api, "trust-configured-right");
        await waitForConnected("trust-configured-right");
    }, 30_000);
});

describe("Managed devices", () => {
    /** Tries to pose as the managed device with the token and everything a `hello` shows. */
    async function claimManagedId(specHash?: string): Promise<string | null> {
        return refusal({
            ...stranger("trust-managed-impostor", MANAGED_ID),
            specHash,
        });
    }

    it("accepts only the key its own daemon reported, also right after a server restart", async () => {
        const device = await agentNamed(MANAGED_AGENT);
        if (device === undefined) throw new Error("Managed device missing");
        await device.start();
        const connected = await waitForConnected(MANAGED_AGENT);
        const pid = managedDaemonPid(MANAGED_ID, serverHome);
        if (pid === null) throw new Error("The daemon has no PID file");

        for (const specHash of [undefined, "0".repeat(64)]) {
            // Neither a standalone agent nor one that pretends to be a daemon gets in.
            expect(await claimManagedId(specHash)).toBe("unknown_key");
        }

        // The device was not disturbed, and the user is not asked to approve the impostor.
        expect((await agentNamed(MANAGED_AGENT))?.connectionId).toBe(
            connected.connectionId,
        );
        expect((await api.getAgentApprovals()).pending).toEqual([]);

        await processes.killAndWait(serverPid);
        // Held still so the impostor is certain to come first after the restart.
        process.kill(pid, "SIGSTOP");
        onTestFinished(() => {
            if (processIsAlive(pid)) process.kill(pid, "SIGCONT");
        });
        await startServer();
        expect(await claimManagedId("0".repeat(64))).toBe("unknown_key");
        // The impostor was not adopted as the device's running daemon.
        expect((await agentNamed(MANAGED_AGENT))?.status).toBe("stopped");

        process.kill(pid, "SIGCONT");
        // The daemon that kept running is recognized by its stored key and adopted.
        await waitForConnected(MANAGED_AGENT);
        await waitForValue({
            description: "the ensure step to keep the daemon",
            predicate: async () =>
                (await agentNamed(MANAGED_AGENT))?.provisioningStatus.some(
                    (step) => step.message.startsWith("Kept the running"),
                ),
        });
        // The same process still runs, so its shells survived the restart.
        expect(managedDaemonPid(MANAGED_ID, serverHome)).toBe(pid);
    }, 60_000);
});

describe("Rotating the agent token", () => {
    it("keeps live connections and requires the new token for new ones", async () => {
        const name = "trust-rotated";
        const oldToken = agentToken;
        const device = stranger(name);
        const live = await FakeAgent.connect(device);
        onTestFinished(() => live.close());

        await api.rotateAgentToken();
        agentToken = (await api.getServerInfo()).agent_token;
        expect(agentToken).not.toBe(oldToken);
        // Rotating is not a reason to cut off devices that are in use.
        expect((await agentNamed(name))?.connectionId).toBe(live.connectionId);
        // The leaked token is worthless, even with an approved key.
        expect(
            await upgradeAgentSocket({
                serverPort: VITEST_SERVER_PORT,
                token: oldToken,
            }),
        ).toMatchObject({ kind: "refused", status: 401 });
        // The approval belongs to the key, so the device only needs the new token.
        expect(await refusal({ ...device, token: agentToken })).toBeNull();
        // Other users keep their token.
        expect((await otherApi.getServerInfo()).agent_token).toBe(OTHER_TOKEN);

        const managed = await waitForConnected(MANAGED_AGENT);
        await managed.restart();
        // The server hands its own devices the new token itself.
        await waitForConnected(MANAGED_AGENT, managed.connectionId);
    }, 60_000);
});
