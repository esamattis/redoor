import { queryOptions } from "@tanstack/react-query";
import type { ApiClient } from "#ui/api/api-client.ts";
import { ApiError } from "#ui/api/api-transport.ts";
import { queryKeys } from "#ui/api/query-cache.ts";

/** Shares only secret-free token metadata between the settings loader and page. */
export function accessTokensQueryOptions(api: ApiClient) {
    return queryOptions({
        queryKey: queryKeys.accessTokens(),
        queryFn: () => api.listAccessTokens(),
    });
}

/**
 * A CLI login request for its approval page. A request that is unknown, expired or already
 * picked up by the CLI reads as null, since the page explains that rather than failing.
 */
export function cliLoginQueryOptions(api: ApiClient, id: string) {
    return queryOptions({
        queryKey: queryKeys.cliLogin(id),
        queryFn: async () => {
            try {
                return await api.getCliLogin(id);
            } catch (error) {
                if (error instanceof ApiError && error.status === 404) {
                    return null;
                }

                throw error;
            }
        },
    });
}

/** The signed-in browser sessions, listed on the sessions page. */
export function browserSessionsQueryOptions(api: ApiClient) {
    return queryOptions({
        queryKey: queryKeys.browserSessions(),
        queryFn: () => api.listBrowserSessions(),
    });
}

/** Who is signed in; it cannot change without signing in again, so it never goes stale. */
export function currentUserQueryOptions(api: ApiClient) {
    return queryOptions({
        queryKey: queryKeys.currentUser(),
        queryFn: () => api.getCurrentUser(),
        staleTime: Number.POSITIVE_INFINITY,
    });
}
