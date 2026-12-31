import { useMutation, useQueryClient } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { atom, useSetAtom } from "jotai";

import { ApiError } from "#ui/api/api-transport.ts";
import { queryKeys } from "#ui/api/query-cache.ts";

const rootRouteApi = getRouteApi("__root__");

/** What the user can do about one agent key. */
export type AgentDecisionAction = "approve" | "deny" | "remove";

/** Feedback about the last decision, worded for the user. */
type AgentDecisionNotice = { tone: "success" | "info"; message: string };

/**
 * The control that made a decision disappears together with the request it decided, so the
 * feedback lives outside it and the shell shows it.
 */
export const agentDecisionNoticeAtom = atom<AgentDecisionNotice | null>(null);

/** Words what a decision did, including what the user should expect to happen next. */
function decisionNotice(
    action: AgentDecisionAction,
    name: string,
): AgentDecisionNotice {
    switch (action) {
        case "approve":
            return {
                tone: "success",
                message: `Approved ${name}. It connects within a few seconds.`,
            };
        case "deny":
            return {
                tone: "info",
                message: `Denied ${name}. You can still approve it on the Devices page.`,
            };
        case "remove":
            return {
                tone: "info",
                message: `Removed ${name}. It has to be approved to connect again.`,
            };
    }
}

/**
 * Approves, denies or forgets one agent key. Each control has its own instance, so deciding
 * about one agent never blocks or hides the failure of another.
 *
 * A 404 means the request is already gone, because the agent gave up or another window
 * decided. That is not a failure the user could retry, so it is explained and the list is
 * refreshed like after any other decision.
 */
export function useAgentDecision(agent: { id: string; name: string }) {
    const { api } = rootRouteApi.useRouteContext();
    const queryClient = useQueryClient();
    const setNotice = useSetAtom(agentDecisionNoticeAtom);

    return useMutation({
        mutationFn: async (action: AgentDecisionAction) => {
            try {
                switch (action) {
                    case "approve":
                        await api.approveAgent(agent.id);
                        break;
                    case "deny":
                        await api.denyAgent(agent.id);
                        break;
                    case "remove":
                        await api.removeAgentDecision(agent.id);
                        break;
                }

                return decisionNotice(action, agent.name);
            } catch (error) {
                if (error instanceof ApiError && error.status === 404) {
                    return {
                        tone: "info",
                        message: `Nothing changed for ${agent.name}: the agent stopped asking, or this was already decided in another window.`,
                    } satisfies AgentDecisionNotice;
                }

                throw error;
            }
        },
        onSuccess: async (notice) => {
            setNotice(notice);
            // Awaited, so the control stays busy until the decided request is gone.
            await queryClient.invalidateQueries({
                queryKey: queryKeys.agentApprovals(),
                exact: true,
            });
        },
    });
}
