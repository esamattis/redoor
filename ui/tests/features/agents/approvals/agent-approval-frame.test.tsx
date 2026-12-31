// @vitest-environment jsdom

import {
    cleanup,
    fireEvent,
    render,
    screen,
    waitFor,
} from "@testing-library/react";
import { expect, onTestFinished, test, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
    createMemoryHistory,
    createRootRouteWithContext,
    createRouter,
    RouterContextProvider,
} from "@tanstack/react-router";

import type { AgentApprovalsResponse, PendingAgent } from "#bindings";
import { ApiClient } from "#ui/api/api-client.ts";
import { ApiError } from "#ui/api/api-transport.ts";
import { queryKeys } from "#ui/api/query-cache.ts";
import {
    ShortcutRegistry,
    ShortcutRegistryContext,
} from "#ui/utils/shortcuts.ts";
import { AgentApprovalFrame } from "#ui/features/agents/approvals/agent-approval-frame.tsx";

/** One waiting agent. */
function pendingAgent(overrides: Partial<PendingAgent> = {}): PendingAgent {
    return {
        id: "request-1",
        agent_id: "laptop",
        agent_name: "laptop",
        hostname: "laptop.local",
        username: "user",
        os: "linux",
        arch: "x86_64",
        version: "1.0.0",
        fingerprint: "SHA256:new",
        remote_address: "10.0.0.2",
        forwarded_for: null,
        first_seen: 1,
        last_seen: 1,
        approved_fingerprint: null,
        ...overrides,
    };
}

/** Renders the frame around a stubbed API whose answer the test can change. */
async function renderFrame(answer: AgentApprovalsResponse) {
    const client = new ApiClient("http://redoor.test");
    const current = { answer };

    vi.spyOn(client, "getAgentApprovals").mockImplementation(
        async () => current.answer,
    );
    const approve = vi.spyOn(client, "approveAgent").mockResolvedValue();
    const queryClient = new QueryClient();

    const router = createRouter({
        routeTree: createRootRouteWithContext<{ api: ApiClient }>()(),
        history: createMemoryHistory({ initialEntries: ["/"] }),
        context: { api: client },
    });

    onTestFinished(() => {
        cleanup();
        queryClient.clear();
        vi.restoreAllMocks();
    });
    await router.load();

    render(
        <QueryClientProvider client={queryClient}>
            <ShortcutRegistryContext value={new ShortcutRegistry(window)}>
                <RouterContextProvider router={router}>
                    <AgentApprovalFrame>content</AgentApprovalFrame>
                </RouterContextProvider>
            </ShortcutRegistryContext>
        </QueryClientProvider>,
    );

    return {
        approve,
        /** Answers with new data from now on and refetches, like a server event does. */
        refresh: async (next: AgentApprovalsResponse) => {
            current.answer = next;
            await queryClient.invalidateQueries({
                queryKey: queryKeys.agentApprovals(),
            });
        },
        /** Changes the answer without announcing it, like another window deciding. */
        change: (next: AgentApprovalsResponse) => {
            current.answer = next;
        },
    };
}

/** Clicks a button once the guard against accidental taps has let go of it. */
async function clickWhenEnabled(name: string) {
    const button = await screen.findByRole("button", { name });
    await waitFor(() => expect(button).toHaveProperty("disabled", false), {
        timeout: 5000,
    });
    fireEvent.click(button);
}

test("announces a waiting agent once, not on every refetch", async () => {
    const frame = await renderFrame({
        pending: [pendingAgent()],
        decisions: [],
    });

    const announcement = await screen.findByText(
        "The device laptop wants to connect and needs your approval.",
    );

    const mutations: MutationRecord[] = [];

    const observer = new MutationObserver((records) =>
        mutations.push(...records),
    );

    observer.observe(announcement, {
        childList: true,
        characterData: true,
        subtree: true,
    });
    onTestFinished(() => observer.disconnect());

    await frame.refresh({
        pending: [pendingAgent({ last_seen: 2, remote_address: "10.0.0.3" })],
        decisions: [],
    });
    // The refetched data is on screen, so the announcement had its chance to change.
    await screen.findByText(/10\.0\.0\.3/);
    // Touching the live region would make a screen reader read it again.
    expect(mutations).toEqual([]);
});

test("a request that is already gone is explained and disappears", async () => {
    const frame = await renderFrame({
        pending: [pendingAgent()],
        decisions: [],
    });

    frame.approve.mockImplementation(async () => {
        frame.change({ pending: [], decisions: [] });

        throw new ApiError(404, "not found");
    });

    await clickWhenEnabled("Approve");

    // The server's bare 404 would not tell the user what happened.
    await screen.findByText(/Nothing changed for laptop/);
    await waitFor(() =>
        expect(
            screen.queryByRole("region", { name: "Device approval request" }),
        ).toBeNull(),
    );
});

/** Opens and closes modal dialogs with their attribute, since jsdom has no `showModal`. */
function stubModalDialogs() {
    const { prototype } = HTMLDialogElement;
    const original = { showModal: prototype.showModal, close: prototype.close };

    Object.assign(prototype, {
        showModal(this: HTMLDialogElement) {
            this.setAttribute("open", "");
        },
        close(this: HTMLDialogElement) {
            this.removeAttribute("open");
        },
    });
    onTestFinished(() => {
        Object.assign(prototype, original);
    });
}

test("a changed key is not approved by one click", async () => {
    stubModalDialogs();

    const frame = await renderFrame({
        pending: [pendingAgent({ approved_fingerprint: "SHA256:old" })],
        decisions: [],
    });

    await clickWhenEnabled("Review key");
    // Both keys are shown first, because this may be someone posing as the device.
    await screen.findByText("SHA256:old");
    expect(frame.approve).not.toHaveBeenCalled();

    await clickWhenEnabled("Approve new key");
    // The decision names the request, so it can only apply to the key that was shown.
    await waitFor(() =>
        expect(frame.approve).toHaveBeenCalledExactlyOnceWith("request-1"),
    );
});
