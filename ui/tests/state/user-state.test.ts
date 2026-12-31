import { QueryClient } from "@tanstack/react-query";
import { createStore } from "jotai";
import { expect, test, vi } from "vitest";
import type { UserStateResponse } from "#bindings/UserStateResponse";
import { ApiClient } from "#ui/api/api-client.ts";
import { ApiError } from "#ui/api/api-transport.ts";
import { queryKeys } from "#ui/api/query-cache.ts";
import {
    defaultUserState,
    updateUserState,
    userStatePersistErrorAtom,
    userStateQueryOptions,
    userStateSchema,
    waitForUserStatePersist,
} from "#ui/state/user-state.ts";
import type { UserState } from "#ui/state/user-state.ts";

test("old and malformed documents fall back without dropping other defaults", () => {
    const missing = userStateSchema.parse({ showHiddenFiles: false });
    // A document without a device order keeps the empty default instead of failing to load.
    expect(missing.deviceOrder).toEqual([]);
    // Saved documents from before the device filter must continue to show all devices.
    expect(missing.showOnlyConnectedDevices).toBe(false);
    expect(missing.showHiddenFiles).toBe(false);
    expect(missing.theme).toBe(defaultUserState.theme);

    expect(userStateSchema.parse({ deviceOrder: "nope" }).deviceOrder).toEqual(
        [],
    );
    expect(
        userStateSchema.parse({ deviceOrder: [1, "a"] }).deviceOrder,
    ).toEqual([]);
    expect(userStateSchema.safeParse({}).success).toBe(true);
});

/** A server that keeps one settings document and refuses outdated updates like the real one. */
function settingsServer() {
    let stored: UserStateResponse["state"] = {};
    let revision = 0;

    const answer = () => ({ state: stored, revision: String(revision) });

    /** One browser window with its own cache. */
    const openWindow = async () => {
        const api = new ApiClient("http://localhost:1");
        const queryClient = new QueryClient();
        const store = createStore();
        const get = vi
            .spyOn(api, "getUserState")
            .mockImplementation(async () => answer());

        vi.spyOn(api, "updateUserState").mockImplementation(async (request) => {
            if (request.revision !== String(revision)) {
                throw new ApiError(409, "changed", {
                    code: "user_state_changed",
                });
            }

            stored = request.state;
            revision += 1;

            return answer();
        });
        await queryClient.fetchQuery(userStateQueryOptions(api));

        return {
            get,
            update: (update: (state: UserState) => UserState) =>
                updateUserState({ api, queryClient, store }, update),
            cached: () =>
                queryClient.getQueryData<UserState>(queryKeys.userState()),
            refetch: () =>
                queryClient.fetchQuery({
                    ...userStateQueryOptions(api),
                    staleTime: 0,
                }),
            error: () => store.get(userStatePersistErrorAtom),
        };
    };

    return { openWindow, answer, stored: () => userStateSchema.parse(stored) };
}

test("a window with old settings keeps what another window saved", async () => {
    const server = settingsServer();
    const first = await server.openWindow();
    const second = await server.openWindow();

    first.update((state) => ({ ...state, vimConfig: "from the first" }));
    await waitForUserStatePersist();
    second.update((state) => ({ ...state, vimMode: true }));
    second.update((state) => ({ ...state, deviceOrder: ["a"] }));
    await waitForUserStatePersist();

    const merged = {
        vimConfig: "from the first",
        vimMode: true,
        deviceOrder: ["a"],
    };

    // Every write sends all settings, so the second one would undo the first.
    expect(server.stored()).toMatchObject(merged);
    // The window that was behind shows the other's change from now on too.
    expect(second.cached()).toMatchObject(merged);
    expect(second.error()).toBeNull();
});

test("a slow read does not take back a change saved meanwhile", async () => {
    const server = settingsServer();
    const page = await server.openWindow();
    const old = server.answer();
    let answerRead: (response: UserStateResponse) => void = () => undefined;
    page.get.mockReturnValueOnce(
        new Promise((resolve) => {
            answerRead = resolve;
        }),
    );

    const read = page.refetch();
    page.update((state) => ({ ...state, vimMode: true }));
    await waitForUserStatePersist();
    answerRead(old);
    await read;
    // The answer was made before the save, so it says nothing about it.
    expect(page.cached()?.vimMode).toBe(true);

    page.update((state) => ({ ...state, wrapEditorLines: true }));
    await waitForUserStatePersist();
    // The next write must not store the outdated answer either.
    expect(server.stored()).toMatchObject({
        vimMode: true,
        wrapEditorLines: true,
    });
});
