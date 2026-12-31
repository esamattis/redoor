import {
    useMutation,
    useMutationState,
    useQueryClient,
} from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useSetAtom } from "jotai";
import { z } from "zod";

import type { Agent } from "#ui/api/api-client.ts";
import { agentStartStatesAtom } from "#ui/features/agents/agent-start-state.ts";
import { agentsQueryOptions } from "#ui/features/agents/agent-queries.ts";
import { startAgent } from "#ui/features/vault/ssh-key-vault.ts";
import { getErrorMessage } from "#ui/utils/error.ts";

const rootRouteApi = getRouteApi("__root__");

/** Scopes every start and shutdown request under one key so rows can observe them. */
const agentLifecycleMutationKey = ["agent-lifecycle"] as const;

/** Recovers the row a request belongs to from the untyped variables the mutation cache keeps. */
const agentLifecycleVariablesSchema = z.object({
    agent: z.object({ id: z.string() }),
    action: z.enum(["start", "shutdown"]),
});

/**
 * Derives per-row progress and failures from the mutation cache instead of mirroring them
 * in component state. A row's latest request decides its state, so a retry clears the
 * previous failure and an unrelated row's request never disturbs it.
 */
function useAgentLifecycleRequests() {
    const requests = useMutationState({
        filters: { mutationKey: agentLifecycleMutationKey },
        select: (mutation) => ({
            variables: agentLifecycleVariablesSchema.safeParse(
                mutation.state.variables,
            ),
            status: mutation.state.status,
            error: mutation.state.error,
            submittedAt: mutation.state.submittedAt,
        }),
    });

    const latestByAgent = new Map<
        string,
        { action: "start" | "shutdown"; status: string; error: unknown }
    >();

    const chronological = [...requests].sort(
        (left, right) => left.submittedAt - right.submittedAt,
    );

    for (const request of chronological) {
        if (!request.variables.success) continue;

        latestByAgent.set(request.variables.data.agent.id, {
            action: request.variables.data.action,
            status: request.status,
            error: request.error,
        });
    }

    const pending = new Map<string, "start" | "shutdown">();
    const errors = new Map<string, string>();

    for (const [agentId, request] of latestByAgent) {
        if (request.status === "pending") {
            pending.set(agentId, request.action);
        }

        if (request.status === "error") {
            errors.set(
                agentId,
                getErrorMessage(
                    request.error,
                    request.action === "start"
                        ? "Failed to start agent"
                        : "Failed to shut down agent",
                ),
            );
        }
    }

    return { pending, errors };
}

/**
 * Starts and stops devices from the device list, where several requests can run at once.
 * `onShutdown` runs when a device was stopped, so its confirmation can close.
 */
export function useDeviceLifecycle(options: { onShutdown: () => void }) {
    const { api, vault } = rootRouteApi.useRouteContext();
    const queryClient = useQueryClient();
    const setStartStates = useSetAtom(agentStartStatesAtom);
    const requests = useAgentLifecycleRequests();

    const mutation = useMutation({
        mutationKey: agentLifecycleMutationKey,
        // Unobserved requests are dropped at once so a failure never outlives the page.
        gcTime: 0,
        mutationFn: (request: { agent: Agent; action: "start" | "shutdown" }) =>
            // A device whose SSH key is encrypted with the vault asks for the vault first.
            request.action === "start"
                ? startAgent({ agent: request.agent, api, vault })
                : request.agent.shutdown(),
        onSuccess: async (_data, request) => {
            if (request.action === "shutdown") {
                options.onShutdown();
                setStartStates((states) => {
                    const next = { ...states };
                    delete next[request.agent.id];

                    return next;
                });
            }

            await queryClient.invalidateQueries(agentsQueryOptions(api));
        },
    });

    return {
        pending: requests.pending,
        errors: requests.errors,
        start: (agent: Agent) => mutation.mutate({ agent, action: "start" }),
        shutdown: (agent: Agent) =>
            mutation.mutate({ agent, action: "shutdown" }),
    };
}
