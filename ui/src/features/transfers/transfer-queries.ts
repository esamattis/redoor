import { queryOptions } from "@tanstack/react-query";
import type { ApiClient } from "#ui/api/api-client.ts";
import { queryKeys } from "#ui/api/query-cache.ts";

/** Shares transfer state between the application shell and interactive polling. */
export function transfersQueryOptions(api: ApiClient) {
    return queryOptions({
        queryKey: queryKeys.transfers(),
        queryFn: () => api.getTransferProgress(),
        staleTime: Number.POSITIVE_INFINITY,
    });
}

/**
 * How often a transfer someone is waiting on is rechecked between server events. The events
 * are throttled to every few seconds while bytes move, which is too coarse for a progress
 * readout or for noticing completion promptly.
 */
export const WATCHED_TRANSFER_POLL_MS = 500;

/**
 * The transfers list for a surface that follows one operation it just started. It is the same
 * cache entry the shell and `transfers_changed` use, so server events refresh it at once, and
 * a short poll fills the gaps. Retries are off so a failed read reaches the surface at once
 * instead of leaving it waiting.
 */
export function watchedTransfersQueryOptions(api: ApiClient) {
    return queryOptions({
        ...transfersQueryOptions(api),
        staleTime: 0,
        retry: false,
        refetchInterval: WATCHED_TRANSFER_POLL_MS,
        refetchIntervalInBackground: true,
    });
}

/** Polling also rediscovers partials when a destination reconnects after a crash. */
export function partialsQueryOptions(api: ApiClient) {
    return queryOptions({
        queryKey: queryKeys.partials(),
        queryFn: () => api.listPartials(),
        refetchInterval: 5000,
    });
}
