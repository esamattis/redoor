import { queryOptions } from "@tanstack/react-query";
import type { ApiClient } from "#ui/api/api-client.ts";
import { queryKeys } from "#ui/api/query-cache.ts";

/**
 * The server's terminal sessions, which every window restores its tabs from. Server events
 * refresh it, so it never goes stale by time.
 */
export function terminalSessionsQueryOptions(api: ApiClient) {
    return queryOptions({
        queryKey: queryKeys.terminalSessions(),
        queryFn: () => api.listTerminalSessions(),
        staleTime: Number.POSITIVE_INFINITY,
    });
}
