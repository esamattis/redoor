import { queryOptions } from "@tanstack/react-query";
import type { ApiClient } from "#ui/api/api-client.ts";
import { queryKeys } from "#ui/api/query-cache.ts";

/** Shares server identity with route loaders and restart readiness checks. */
export function serverInfoQueryOptions(api: ApiClient) {
    return queryOptions({
        queryKey: queryKeys.serverInfo(),
        queryFn: () => api.getServerInfo(),
        staleTime: Number.POSITIVE_INFINITY,
    });
}

/** Shares the effective server threshold between its route loader and runtime mutation. */
export function serverLoggingLevelQueryOptions(api: ApiClient) {
    return queryOptions({
        queryKey: queryKeys.serverLoggingLevel(),
        queryFn: () => api.getServerLoggingLevel(),
    });
}
