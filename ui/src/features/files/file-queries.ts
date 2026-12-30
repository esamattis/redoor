import { queryOptions } from "@tanstack/react-query";
import type { Agent } from "#ui/api/api-client.ts";
import { queryKeys, EDITOR_BUFFER_META } from "#ui/api/query-cache.ts";

/** Trash changes only through user actions or other tools, so a short window is enough. */
const TRASH_STALE_MS = 5000;

/**
 * Reads a file's device text once so the loader and the editor share it.
 * Infinite staleTime keeps later fetchQuery/preload/invalidation off the wire.
 * The editor refetches it on focus and reload; Save writes the cache. It is only the device
 * side: the editor workspace decides what new device text may do to the file's buffer.
 */
export function fileContentQueryOptions(agent: Agent, path: string) {
    return queryOptions({
        queryKey: queryKeys.fileContent(agent.id, path),
        queryFn: async () => {
            const response = await agent.download(path);

            return response.text();
        },
        staleTime: Number.POSITIVE_INFINITY,
        meta: EDITOR_BUFFER_META,
    });
}

/** Shares one canonical browser listing so background actions can refresh its mounted view. */
export function browserListingQueryOptions(agent: Agent, path: string) {
    return queryOptions({
        queryKey: queryKeys.browserListing(agent.id, path),
        queryFn: () => agent.ls(path),
        staleTime: Number.POSITIVE_INFINITY,
    });
}

/** Shares a file's open-mode facts and download tokens between its loader and detail views. */
export function metadataQueryOptions(agent: Agent, path: string) {
    return queryOptions({
        queryKey: queryKeys.metadata(agent.id, path),
        queryFn: () => agent.metadata(path),
        staleTime: Number.POSITIVE_INFINITY,
    });
}

/** Shares fresh trash inventory between route navigation and restore mutations. */
export function trashQueryOptions(agent: Agent) {
    return queryOptions({
        queryKey: queryKeys.trash(agent.id),
        queryFn: () => agent.listTrash(),
        staleTime: TRASH_STALE_MS,
    });
}
