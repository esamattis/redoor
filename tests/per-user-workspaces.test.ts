import { afterAll, describe, expect, it, onTestFinished } from "vitest";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import WebSocket from "ws";

import { ApiClient } from "#ui/api/api-client.ts";
import { ApiError } from "#ui/api/api-transport.ts";
import {
    ProcessManager,
    TempFileManager,
    TEST_APP_NAME,
    getAvailablePort,
    seedUserWorkspace,
    waitForPort,
    webSocketDataToString,
} from "./test-utils";
import { tokenProof } from "./fake-agent";

/** Builds the HMAC upgrade proof headers for a given agent token. */
function upgradeProofHeaders(token: string) {
    const nonce = randomBytes(32).toString("hex");

    return {
        "x-redoor-agent-nonce": nonce,
        "x-redoor-agent-proof": tokenProof(token, "redoor agent upgrade", [
            nonce,
        ]),
    };
}

/** Attempts a WebSocket upgrade and returns the HTTP rejection status code. */
function probeWsUpgradeStatus(
    wsUrl: string,
    protocol: string,
    headers: Record<string, string>,
): Promise<number> {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(wsUrl, [protocol], { headers });
        ws.once("unexpected-response", (_req, res) => {
            ws.terminate();
            resolve(res.statusCode ?? 0);
        });
        ws.once("open", () => {
            ws.close();
            resolve(101);
        });
        ws.once("error", (error) => {
            reject(error);
        });
    });
}

const processManager = new ProcessManager();
const tempFiles = new TempFileManager();

afterAll(async () => {
    await processManager.killAll();
    tempFiles.cleanup();
});

/** Starts an isolated multi-user server (`alice` and `bob`) on an ephemeral port. */
async function startTwoUserServer(options: {
    /** Adds a pre-v2.19.0 `[[agents]]` entry to the config. */
    leftoverAgents?: boolean;
    seedWorkspaces?: boolean;
} = {}) {
    const port = await getAvailablePort();
    const home = tempFiles.tempDirectory({ suffix: "-server-home" });
    const appName = `${TEST_APP_NAME}-workspaces-${port}`;
    const configPath = tempFiles.create(
        `[server]
port = ${port}

[[server.users]]
name = "alice"
password = "alice-password"

[[server.users]]
name = "bob"
password = "bob-password"
${
    options.leftoverAgents
        ? `
[[agents]]
local = true
name = "leftover_box"
`
        : ""
}`,
        { suffix: ".toml" },
    );

    if (options.seedWorkspaces) {
        seedUserWorkspace({
            home,
            appName,
            username: "alice",
            agentToken: "alice-agent-token",
        });
        seedUserWorkspace({
            home,
            appName,
            username: "bob",
            agentToken: "bob-agent-token",
        });
    }

    const pid = processManager.spawnServer({
        config: configPath,
        home,
        env: {
            REDOOR_PORT: String(port),
            REDOOR_APP_NAME: appName,
        },
        skipWorkspaceSeed: true,
    });

    onTestFinished(async () => {
        await processManager.killAndWait(pid);
    });

    await waitForPort(port);

    return {
        port,
        baseUrl: `http://127.0.0.1:${port}`,
        wsUrl: `ws://127.0.0.1:${port}/api/v1/agent/ws`,
        home,
        appName,
        configPath,
    };
}

describe("Per-user workspaces", () => {
    it("isolates devices, tokens, terminals, managed agents, UI events, protocol mismatches, and sessions", async () => {
        const server = await startTwoUserServer({ seedWorkspaces: true });
        const alice = new ApiClient(server.baseUrl);
        const bob = new ApiClient(server.baseUrl);
        await alice.login("alice", "alice-password");
        await bob.login("bob", "bob-password");

        // Freshly logged-in users see their own per-user agent token from server info.
        const [aliceInfo, bobInfo] = await Promise.all([
            alice.getServerInfo(),
            bob.getServerInfo(),
        ]);
        expect(aliceInfo.agent_token).toBe("alice-agent-token");
        expect(bobInfo.agent_token).toBe("bob-agent-token");

        // Connect two standalone agents with the exact same name, one per user token.
        const aliceDir = tempFiles.tempDirectory({ suffix: "-alice-agent" });
        const bobDir = tempFiles.tempDirectory({ suffix: "-bob-agent" });
        writeFileSync(join(aliceDir, "secret.txt"), "alice-only");
        writeFileSync(join(bobDir, "secret.txt"), "bob-only");

        const aliceAgentPid = processManager.spawnAgent({
            wsAddress: server.wsUrl,
            name: "shared-box",
            cwd: aliceDir,
            home: aliceDir,
            token: "alice-agent-token",
        });
        const bobAgentPid = processManager.spawnAgent({
            wsAddress: server.wsUrl,
            name: "shared-box",
            cwd: bobDir,
            home: bobDir,
            token: "bob-agent-token",
        });
        onTestFinished(async () => {
            await processManager.killAndWait(aliceAgentPid);
            await processManager.killAndWait(bobAgentPid);
        });

        await Promise.all([
            alice.waitForConnectedAgentNames(["shared-box"], 15_000),
            bob.waitForConnectedAgentNames(["shared-box"], 15_000),
        ]);

        const [aliceAgents, bobAgents] = await Promise.all([
            alice.listAgents(),
            bob.listAgents(),
        ]);
        // Each user sees only their own device despite identical names.
        expect(aliceAgents.map((a) => a.name)).toEqual(["shared-box"]);
        expect(bobAgents.map((a) => a.name)).toEqual(["shared-box"]);
        const aliceDevice = aliceAgents[0];
        const bobDevice = bobAgents[0];
        expect(aliceDevice).toBeDefined();
        expect(bobDevice).toBeDefined();
        if (!aliceDevice || !bobDevice) {
            return;
        }
        expect(aliceDevice.id).not.toBe(bobDevice.id);

        // Reading the same relative path on `shared-box` reaches each user's own agent.
        expect(
            await (
                await aliceDevice.download(join(aliceDir, "secret.txt"))
            ).text(),
        ).toBe("alice-only");
        expect(
            await (
                await bobDevice.download(join(bobDir, "secret.txt"))
            ).text(),
        ).toBe("bob-only");

        // Bob cannot address Alice's device by its stable id.
        const crossDeviceResponse = await fetch(
            `${server.baseUrl}/api/v1/agents/${encodeURIComponent(aliceDevice.id)}`,
            { headers: bob.getAuthHeaders() },
        );
        expect(crossDeviceResponse.status).toBe(404);

        // Access tokens and DeviceScope::All are scoped to the issuing user's workspace.
        const aliceToken = await alice.createAccessToken({
            name: "alice-cli",
            permissions: ["files:read"],
            devices: { kind: "all" },
            expires_at: null,
        });
        // Bob does not see Alice's access tokens and cannot revoke them.
        expect((await bob.listAccessTokens()).tokens).toEqual([]);
        await expect(
            bob.deleteAccessToken(aliceToken.metadata.id),
        ).rejects.toThrow(ApiError);

        const aliceTokenClient = new ApiClient(server.baseUrl);
        aliceTokenClient.setAccessToken(aliceToken.token);
        // Alice's token with DeviceScope::All lists only Alice's devices.
        const tokenDevices = await aliceTokenClient.listAgents();
        expect(tokenDevices.map((d) => d.id)).toEqual([aliceDevice.id]);
        const tokenCrossDevice = await fetch(
            `${server.baseUrl}/api/v1/agents/${encodeURIComponent(bobDevice.id)}`,
            { headers: { Authorization: `Bearer ${aliceToken.token}` } },
        );
        expect(tokenCrossDevice.status).toBe(404);

        // Terminals created by Alice are invisible and un-closable by Bob.
        const terminal = await aliceDevice.createTerminalSession({
            cwd: aliceDir,
            title: "alice-shell",
            number: 1,
            size: { rows: 24, cols: 80 },
        });
        expect(
            (await alice.listTerminalSessions()).sessions.map((s) => s.id),
        ).toContain(terminal.session.id);
        expect((await bob.listTerminalSessions()).sessions).toEqual([]);
        const bobDeleteTerminal = await fetch(
            `${server.baseUrl}/api/v1/terminals/${encodeURIComponent(terminal.session.id)}`,
            { method: "DELETE", headers: bob.getAuthHeaders() },
        );
        expect(bobDeleteTerminal.status).toBe(404);

        // Managed devices created by Alice live only in Alice's workspace.
        const managed = await alice.createLocalAgent({
            name: "alice-managed",
            home: aliceDir,
        });
        expect((await alice.listAgents()).map((a) => a.id)).toContain(
            managed.agent.id,
        );
        expect((await bob.listAgents()).map((a) => a.id)).not.toContain(
            managed.agent.id,
        );
        const bobReadManaged = await fetch(
            `${server.baseUrl}/api/v1/local-agents/${encodeURIComponent(managed.agent.id)}/configuration`,
            { headers: bob.getAuthHeaders() },
        );
        expect(bobReadManaged.status).toBe(404);

        // Protocol mismatches using Alice's token appear only in Alice's mismatch list.
        const mismatchStatus = await probeWsUpgradeStatus(
            server.wsUrl,
            "redoor.v0",
            upgradeProofHeaders("alice-agent-token"),
        );
        expect(mismatchStatus).toBe(426);
        expect((await alice.listProtocolMismatches()).attempts.length).toBeGreaterThan(
            0,
        );
        expect((await bob.listProtocolMismatches()).attempts).toEqual([]);

        // UI WebSocket events for Alice's agent changes do not leak to Bob's socket.
        const aliceEvents: string[] = [];
        const bobEvents: string[] = [];
        const openUiWs = (client: ApiClient, sink: string[]) =>
            new Promise<WebSocket>((resolve, reject) => {
                const ws = new WebSocket(
                    `ws://127.0.0.1:${server.port}/api/v1/ui/ws`,
                    {
                        headers: {
                            ...client.getAuthHeaders(),
                            Origin: server.baseUrl,
                        },
                    },
                );
                ws.on("message", (data) => sink.push(webSocketDataToString(data)));
                ws.once("open", () => resolve(ws));
                ws.once("error", reject);
            });
        const [aliceWs, bobWs] = await Promise.all([
            openUiWs(alice, aliceEvents),
            openUiWs(bob, bobEvents),
        ]);
        onTestFinished(() => {
            aliceWs.close();
            bobWs.close();
        });

        const ephemeralPid = processManager.spawnAgent({
            wsAddress: server.wsUrl,
            token: "alice-agent-token",
            name: "alice-ephemeral",
            cwd: aliceDir,
            home: aliceDir,
        });
        onTestFinished(async () => {
            await processManager.killAndWait(ephemeralPid);
        });
        await alice.waitForConnectedAgentNames(["shared-box", "alice-ephemeral"]);
        // Alice receives agents_changed while Bob receives no event for Alice's agent.
        await expect
            .poll(() => aliceEvents.some((raw) => raw.includes("agents_changed")))
            .toBe(true);
        expect(bobEvents.some((raw) => raw.includes("agents_changed"))).toBe(
            false,
        );

        // Browser sessions list is scoped to the signed-in user.
        const [aliceSessions, bobSessions] = await Promise.all([
            alice.listBrowserSessions(),
            bob.listBrowserSessions(),
        ]);
        expect(aliceSessions.sessions.length).toBe(1);
        expect(bobSessions.sessions.length).toBe(1);
        expect(aliceSessions.sessions[0]?.id).not.toBe(
            bobSessions.sessions[0]?.id,
        );
    });

    it("starts empty workspaces and ignores leftover [[agents]] config entries", async () => {
        const server = await startTwoUserServer({ leftoverAgents: true });
        const alice = new ApiClient(server.baseUrl);
        await alice.login("alice", "alice-password");

        // Devices are stored per user, so an entry in the shared config belongs to nobody,
        // but it must not stop an upgraded server with a read-only config from starting.
        expect(await alice.listAgents()).toEqual([]);
        // The first sign-in creates the account's own token for its standalone agents.
        expect((await alice.getServerInfo()).agent_token.length).toBeGreaterThan(
            0,
        );
    });
});
