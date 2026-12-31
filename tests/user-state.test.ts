import {
    afterAll,
    beforeAll,
    describe,
    expect,
    it,
    onTestFinished,
} from "vitest";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { ApiClient } from "#ui/api/api-client.ts";
import {
    ProcessManager,
    TEST_APP_NAME,
    TEST_PASSWORD,
    TEST_SERVER_HOME,
    TEST_USERNAME,
    VITEST_SERVER_PORT,
    waitForPort,
} from "./test-utils";

const processManager = new ProcessManager();

const baseUrl = `http://127.0.0.1:${VITEST_SERVER_PORT}`;

function userStatePath() {
    return join(
        TEST_SERVER_HOME,
        ".local/share",
        TEST_APP_NAME,
        "users",
        TEST_USERNAME,
        "state.json",
    );
}

beforeAll(async () => {
    process.env.REDOOR_PORT = VITEST_SERVER_PORT.toString();
    processManager.spawnServer({});
    await waitForPort(VITEST_SERVER_PORT);
});

afterAll(() => processManager.killAll());

describe("user state", () => {
    it("protects the preference document until a session exists", async () => {
        const response = await fetch(`${baseUrl}/api/v1/user/state`);
        // Missing login state must be distinguishable from an empty first-run document.
        expect(response.status).toBe(401);
        expect(await response.json()).toEqual({
            error: "Authentication required",
        });
    });

    it("returns an empty object before any preference has been written", async () => {
        const api = new ApiClient(baseUrl);
        await api.login(TEST_USERNAME, TEST_PASSWORD);
        rmSync(userStatePath(), { force: true });

        const response = await api.getUserState();
        // First-run clients apply schema defaults against a stable empty document.
        expect(response.state).toEqual({});
        // A missing file must not be created by a read.
        expect(existsSync(userStatePath())).toBe(false);
    });

    it("writes arbitrary json to the account state file", async () => {
        const api = new ApiClient(baseUrl);
        await api.login(TEST_USERNAME, TEST_PASSWORD);
        const statePath = userStatePath();
        onTestFinished(() => {
            rmSync(statePath, { force: true });
        });

        const document = {
            showHiddenFiles: false,
            nested: { theme: "dark", count: 3 },
        };

        const directResponse = await fetch(`${baseUrl}/api/v1/user/state`, {
            method: "PUT",
            headers: {
                ...api.getAuthHeaders(),
                "Content-Type": "application/json",
            },
            body: JSON.stringify({ state: document }),
        });

        // The replacement contract accepts PUT directly.
        expect(directResponse.status).toBe(200);
        // Direct readback proves the request body was accepted by the new method.
        await expect(directResponse.json()).resolves.toMatchObject({
            state: document,
        });

        const written = await api.updateUserState({ state: document });
        // The response must echo the stored document so clients can skip a follow-up GET.
        expect(written.state).toEqual(document);
        // Persistence lives in the login account directory, not a global settings file.
        expect(JSON.parse(readFileSync(statePath, "utf8"))).toEqual(document);

        const readBack = await api.getUserState();
        // Reloads and other browsers restore exactly what was posted.
        expect(readBack.state).toEqual(document);

        const ordered = {
            openFiles: [
                {
                    agentId: "b",
                    path: "/b",
                    name: "b",
                    agentName: "Device B",
                },
                {
                    agentId: "a",
                    path: "/a",
                    name: "a",
                    agentName: "Device A",
                },
            ],
            bookmarks: [
                {
                    agentId: "a",
                    path: "/a1",
                    name: "a1",
                    entryType: "file",
                },
                {
                    agentId: "b",
                    path: "/b1",
                    name: "b1",
                    entryType: "directory",
                },
                {
                    agentId: "a",
                    path: "/a2",
                    name: "a2",
                    entryType: "file",
                },
            ],
            deviceOrder: ["b", "missing", "a"],
        };

        await api.updateUserState({ state: ordered });
        // Array order is the contract; the server must not sort pins, bookmarks, or devices.
        expect((await api.getUserState()).state).toEqual(ordered);

        const replacement = { only: "this" };
        await api.updateUserState({ state: replacement });
        // A later PUT replaces the whole document instead of merging server-side.
        expect((await api.getUserState()).state).toEqual(replacement);
        expect(JSON.parse(readFileSync(statePath, "utf8"))).toEqual(
            replacement,
        );
    });

    it("refuses an update made from an outdated document", async () => {
        const api = new ApiClient(baseUrl);
        await api.login(TEST_USERNAME, TEST_PASSWORD);
        rmSync(userStatePath(), { force: true });
        onTestFinished(() => {
            rmSync(userStatePath(), { force: true });
        });

        const { revision: initial } = await api.getUserState();
        const first = await api.updateUserState({
            state: { from: "first" },
            revision: initial,
        });

        // Another window that still has the empty document must not undo the first save.
        await expect(
            api.updateUserState({
                state: { from: "second" },
                revision: initial,
            }),
        ).rejects.toMatchObject({ status: 409, code: "user_state_changed" });
        expect(await api.getUserState()).toEqual({
            state: { from: "first" },
            revision: first.revision,
        });

        // The answer to a save is enough to save again.
        const next = await api.updateUserState({
            state: { from: "first again" },
            revision: first.revision,
        });

        expect(next.revision).not.toBe(first.revision);
    });
});
