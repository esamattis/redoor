import { queryOptions } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";

import type { LanguageServerDiscoverySpec } from "#bindings/LanguageServerDiscoverySpec";
import type { LanguageServerLogLine } from "#bindings/LanguageServerLogLine";
import type { Agent } from "#ui/api-client";
import { ApiError } from "#ui/api-transport";
import { queryKeys } from "#ui/queries";

/** How often the view refreshes the list and logs while it is visible; nothing pushes them. */
const LANGUAGE_SERVER_POLL_MS = 2500;

/** Which project a file belongs to rarely changes, so switching files reuses the answer. */
const DISCOVERY_STALE_MS = 60_000;

/** Log lines kept in the page, the same bound the agent has. */
const MAX_LOG_LINES = 2000;

/** Retries only failures that are not an answer, so real errors show at once. */
function retryUnanswered(failureCount: number, error: Error): boolean {
    return !(error instanceof ApiError) && failureCount < 2;
}

/**
 * Whether a failure comes from an agent that predates language servers. It rejects the request
 * as one it does not know, which has no error code of its own because old agents cannot be
 * taught one; the answer changes only with an upgrade.
 */
export function isLanguageServersUnsupportedError(error: unknown): boolean {
    return (
        error instanceof ApiError &&
        error.status === 400 &&
        error.message.includes("could not parse command")
    );
}

/** Finds the project and server of a file. The agent executes nothing to answer. */
export function languageServerDiscoveryQueryOptions(
    agent: Agent,
    path: string,
    servers: readonly LanguageServerDiscoverySpec[],
) {
    const specsKey = JSON.stringify(servers);

    return queryOptions({
        queryKey: queryKeys.languageServerDiscovery(agent.id, path, specsKey),
        queryFn: async ({ signal }) =>
            (
                await agent.discoverLanguageServer(path, {
                    servers: [...servers],
                    signal,
                })
            ).candidate,
        staleTime: DISCOVERY_STALE_MS,
        retry: retryUnanswered,
    });
}

/** Lists a device's servers, for the editor to find the one of its project. */
export function languageServerListQueryOptions(agent: Agent) {
    return queryOptions({
        queryKey: queryKeys.languageServerList(agent.id),
        queryFn: ({ signal }) => agent.listLanguageServers({ signal }),
        retry: retryUnanswered,
    });
}

/** The same list, polled, because usage and status change without any event. */
export function polledLanguageServerListQueryOptions(agent: Agent) {
    return queryOptions({
        ...languageServerListQueryOptions(agent),
        refetchInterval: LANGUAGE_SERVER_POLL_MS,
    });
}

/**
 * Follows a server's log. Each poll asks only for lines after the last one it has and reads on
 * until none are left, since one answer is bounded. A stopped server is polled too: its last
 * lines, which explain the stop, may arrive after the list already says it stopped.
 */
export function languageServerLogsQueryOptions(agent: Agent, serverId: string) {
    const queryKey = queryKeys.languageServerLogs(agent.id, serverId);

    return queryOptions({
        queryKey,
        queryFn: async ({ signal, client }) => {
            const previous =
                client.getQueryData<LanguageServerLogLine[]>(queryKey) ?? [];

            let lines = previous;

            for (;;) {
                const added = (
                    await agent.languageServerLogs(serverId, {
                        after: lines.at(-1)?.seq,
                        signal,
                    })
                ).lines;

                if (added.length === 0) {
                    return lines;
                }

                lines = [...lines, ...added].slice(-MAX_LOG_LINES);
            }
        },
        refetchInterval: LANGUAGE_SERVER_POLL_MS,
        retry: retryUnanswered,
    });
}

/** Refreshes the server list after a start, a stop or a lost connection. */
export function invalidateLanguageServers(
    queryClient: QueryClient,
    agentId: string,
): Promise<void> {
    return queryClient.invalidateQueries({
        queryKey: queryKeys.languageServerList(agentId),
    });
}
