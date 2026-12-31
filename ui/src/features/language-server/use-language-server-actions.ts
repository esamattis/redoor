import {
    useMutation,
    useMutationState,
    useQueryClient,
} from "@tanstack/react-query";
import type { Mutation } from "@tanstack/react-query";

import type { LanguageServerInfo } from "#bindings/LanguageServerInfo";
import type { LanguageServerList } from "#bindings/LanguageServerList";
import type { LanguageServerTimeouts } from "#bindings/LanguageServerTimeouts";
import type { Agent } from "#ui/api/api-client.ts";
import { startRequest } from "#ui/features/language-server/config/config.ts";
import { invalidateLanguageServers } from "./queries.ts";
import { queryKeys } from "#ui/api/query-cache.ts";
import type { LanguageServerConfig } from "#ui/state/language-server-schema.ts";

/** The run to start: which project, with which configuration, in place of which run. */
export type StartRun = {
    config: LanguageServerConfig;
    projectRoot: string;
    /** Set to restart: this run is stopped first, or only replaced if it stopped already. */
    replaces: string | null;
    /**
     * Live runs of the same group for the same file, since only one may run. The agent ends
     * them once it knows that the new server can be started.
     */
    stops: readonly string[];
};

/**
 * Sends a click's request at once or not at all. By default TanStack Query holds a mutation
 * while the browser is offline and sends it later, and a server must never start long after
 * the click that asked for it.
 */
const NOW_OR_NEVER = { networkMode: "always", retry: false } as const;

/**
 * The only way the UI starts, restarts or stops a language server. Both callers, the editor
 * and the device's view, run these from a click and nothing else, since a server must never
 * start by itself. `timeouts` are the user's limits, which new runs start with.
 */
export function useLanguageServerActions(
    agent: Agent,
    timeouts: LanguageServerTimeouts,
) {
    const queryClient = useQueryClient();
    const listKey = queryKeys.languageServerList(agent.id);

    const startKey = ["start-language-server", agent.id];

    const start = useMutation({
        ...NOW_OR_NEVER,
        mutationKey: startKey,
        mutationFn: async (run: StartRun) => {
            const request = {
                ...startRequest(run.config, run.projectRoot, timeouts),
                stops: [...run.stops],
            };

            return run.replaces === null
                ? agent.startLanguageServer(request)
                : agent.restartLanguageServer(run.replaces, request);
        },
        onSuccess: async (started: LanguageServerInfo, run) => {
            // A list read before the start would hide the new run again.
            await queryClient.cancelQueries({ queryKey: listKey });
            queryClient.setQueryData<LanguageServerList>(listKey, (list) => ({
                servers: [
                    ...(list?.servers ?? []).filter(
                        (server) =>
                            server.id !== started.id &&
                            server.id !== run.replaces &&
                            !run.stops.includes(server.id),
                    ),
                    started,
                ],
            }));
        },
        onSettled: () => invalidateLanguageServers(queryClient, agent.id),
    });

    /** Stops a live run, or removes the entry of a stopped one. */
    const remove = useMutation({
        ...NOW_OR_NEVER,
        mutationFn: (serverId: string) => agent.deleteLanguageServer(serverId),
        onSettled: () => invalidateLanguageServers(queryClient, agent.id),
    });

    // `start` only tells about its latest call, while a file's servers are started one after
    // the other without waiting.
    const starting = useMutationState<
        StartRun | undefined,
        Mutation<LanguageServerInfo, Error, StartRun>
    >({
        filters: { mutationKey: startKey, status: "pending" },
        select: (mutation) => mutation.state.variables,
    }).filter((run) => run !== undefined);

    return { start, starting, remove };
}
