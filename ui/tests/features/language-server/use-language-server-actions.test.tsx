// @vitest-environment jsdom

import {
    onlineManager,
    QueryClient,
    QueryClientProvider,
} from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type * as React from "react";
import { expect, onTestFinished, test, vi } from "vitest";

import type { AgentInfoResponse } from "#bindings";
import { Agent } from "#ui/api/api-client.ts";
import { premadeLanguageServer } from "#ui/state/language-server-schema.ts";
import { useLanguageServerActions } from "#ui/features/language-server/use-language-server-actions.ts";

/** A connected device; the actions only read its id. */
const info: AgentInfoResponse = {
    id: "agent-1",
    name: "Agent One",
    cwd: "/home/agent",
    managed: false,
    built_in: false,
    configuration_editable: false,
    ssh_target: null,
    status: "connected",
    connected_at: 1,
    connection_id: "socket-1",
    last_seen_at: 1,
    connection_issue: null,
    provisioning_status: [],
    last_failed_attempt: null,
    binary: null,
    supports_native_open: false,
    supports_move_to_trash: false,
    supports_trash: false,
    supports_upload_preconditions: false,
    uid: null,
    is_root: false,
    systemd: null,
    duplicate_id: null,
};

/** The user's limits, which these tests do not look at. */
const timeouts = { idle_minutes: 60, detached_minutes: 10 };

test("a click while offline fails at once and is never sent later", async () => {
    onTestFinished(() => {
        onlineManager.setOnline(true);
        vi.restoreAllMocks();
        cleanup();
    });

    const fetchMock = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(new TypeError("Failed to fetch"));

    const queryClient = new QueryClient();
    const agent = new Agent("http://localhost", info);

    const hook = renderHook(() => useLanguageServerActions(agent, timeouts), {
        wrapper: (props: { children: React.ReactNode }) => (
            <QueryClientProvider client={queryClient}>
                {props.children}
            </QueryClientProvider>
        ),
    });

    onlineManager.setOnline(false);
    const config = premadeLanguageServer("typescript");

    if (config === null) {
        throw new Error("missing premade typescript config");
    }

    act(() => {
        hook.result.current.start.mutate({
            config,
            projectRoot: "/app",
            replaces: null,
            stops: [],
        });
        hook.result.current.remove.mutate("1");
    });

    // The user learns right away that nothing was started.
    await waitFor(() => {
        expect(hook.result.current.start.isError).toBe(true);
        expect(hook.result.current.remove.isError).toBe(true);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    act(() => onlineManager.setOnline(true));
    await act(() => queryClient.resumePausedMutations());
    // A server that starts minutes after the click would be starting by itself.
    expect(fetchMock).toHaveBeenCalledTimes(2);
});

test("every start in progress is known, not only the latest", async () => {
    onTestFinished(() => {
        vi.restoreAllMocks();
        cleanup();
    });

    // Never answers, so both starts stay in progress.
    vi.spyOn(globalThis, "fetch").mockReturnValue(
        new Promise<Response>(() => {
            // Left open on purpose.
        }),
    );
    const queryClient = new QueryClient();
    const agent = new Agent("http://localhost", info);

    const hook = renderHook(() => useLanguageServerActions(agent, timeouts), {
        wrapper: (props: { children: React.ReactNode }) => (
            <QueryClientProvider client={queryClient}>
                {props.children}
            </QueryClientProvider>
        ),
    });

    const config = premadeLanguageServer("typescript");

    if (config === null) {
        throw new Error("missing premade typescript config");
    }

    act(() => {
        for (const id of ["first", "companion"]) {
            hook.result.current.start.mutate({
                config: { ...config, id },
                projectRoot: "/app",
                replaces: null,
                stops: [],
            });
        }
    });

    // Otherwise the first server would be offered again while it starts.
    await waitFor(() =>
        expect(
            hook.result.current.starting.map((run) => run.config.id),
        ).toEqual(["first", "companion"]),
    );
});
