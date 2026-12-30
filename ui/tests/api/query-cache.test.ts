import {
    CancelledError,
    InfiniteQueryObserver,
    QueryClient,
} from "@tanstack/react-query";
import { expect, onTestFinished, test, vi } from "vitest";
import type { GitLogResponse } from "#bindings/GitLogResponse";
import { ApiClient } from "#ui/api/api-client.ts";
import {
    fetchQueryUncancelled,
    invalidateAgentData,
    invalidateAllAgentData,
    queryKeys,
} from "#ui/api/query-cache.ts";
import { fileContentQueryOptions } from "#ui/features/files/file-queries.ts";
import { gitLogQueryOptions } from "#ui/features/git/git-queries.ts";
import { agentInfo } from "../helpers/test-agent-info.ts";

test("retries fetchQuery after a CancelledError", async () => {
    const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
    });

    let attempts = 0;

    const result = await fetchQueryUncancelled(queryClient, {
        queryKey: ["file-content", "retry"],
        queryFn: () => {
            attempts += 1;

            if (attempts === 1) {
                throw new CancelledError({ silent: true });
            }

            return "ok";
        },
    });

    // A concurrent invalidate must not surface as a failed file-create navigation.
    expect(result).toBe("ok");
    expect(attempts).toBe(2);
});

test("an awaited loader fetch survives successive query invalidations", async () => {
    const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
    });

    const queryKey = ["loader", "refresh-race"];
    queryClient.setQueryData(queryKey, "old");
    const requests: Array<{ resolve: (value: string) => void }> = [];
    const started: Array<() => void> = [];

    const options = {
        queryKey,
        staleTime: 0,
        queryFn: ({ signal }: { signal: AbortSignal }) =>
            new Promise<string>((resolve, reject) => {
                signal.addEventListener("abort", () => reject(signal.reason));
                requests.push({ resolve });
                started.shift()?.();
            }),
    };

    /** Waits for each actual fetch rather than relying on a timer to reproduce the race. */
    const waitForRequest = (count: number) =>
        requests.length >= count
            ? Promise.resolve()
            : new Promise<void>((resolve) => {
                  started.push(resolve);
              });

    const loader = fetchQueryUncancelled(queryClient, options);
    await waitForRequest(1);

    // The first invalidation cancels the fetch a route loader is awaiting.
    const firstRefresh = queryClient.invalidateQueries({
        queryKey,
        refetchType: "all",
    });

    await waitForRequest(2);

    // A second event can cancel the retry too; one retry is not sufficient.
    const secondRefresh = queryClient.invalidateQueries({
        queryKey,
        refetchType: "all",
    });

    await waitForRequest(3);
    requests[2]?.resolve("fresh");

    // Neither refresh should replace a successful route load with CancelledError.
    await expect(loader).resolves.toBe("fresh");
    await Promise.all([firstRefresh, secondRefresh]);
    expect(requests).toHaveLength(3);
});

test("does not retry unrelated fetchQuery failures", async () => {
    const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
    });

    const error = new Error("disk full");
    let attempts = 0;

    await expect(
        fetchQueryUncancelled(queryClient, {
            queryKey: ["file-content", "failure"],
            queryFn: () => {
                attempts += 1;
                throw error;
            },
        }),
    ).rejects.toBe(error);
    expect(attempts).toBe(1);
});

test("agent-wide invalidation refreshes mirrors but never editor buffers", async () => {
    const queryClient = new QueryClient();
    const api = new ApiClient("http://localhost");
    const agent = api.agentFor(agentInfo("a"));
    const listingKey = queryKeys.browserListing("a", "/home");
    const gitKey = queryKeys.gitStatus("a", "/home");
    const otherAgentKey = queryKeys.browserListing("b", "/home");
    const contentOptions = fileContentQueryOptions(agent, "/home/file.txt");
    queryClient.setQueryData(listingKey, "listing");
    queryClient.setQueryData(gitKey, "status");
    queryClient.setQueryData(otherAgentKey, "other listing");
    queryClient.setQueryData(queryKeys.agents(), []);

    // The editor buffer is fetched through its real options so it carries the same meta.
    await queryClient.fetchQuery({
        ...contentOptions,
        queryFn: () => "unsaved text base",
    });

    await invalidateAgentData(queryClient, "a");

    const isInvalidated = (key: readonly unknown[]) =>
        queryClient.getQueryState(key)?.isInvalidated;

    // Listings and git state of the changed agent must be marked stale for refetching.
    expect(isInvalidated(listingKey)).toBe(true);
    expect(isInvalidated(gitKey)).toBe(true);
    // A refresh must not replace text the user may be editing.
    expect(isInvalidated(contentOptions.queryKey)).toBe(false);
    // Another agent's data has nothing to do with this change.
    expect(isInvalidated(otherAgentKey)).toBe(false);
    // The inventory list is a sibling of the agent subtrees, not their parent.
    expect(isInvalidated(queryKeys.agents())).toBe(false);

    await invalidateAllAgentData(queryClient);

    // Unattributed changes reach every agent's mirrors but still spare editor buffers.
    expect(isInvalidated(otherAgentKey)).toBe(true);
    expect(isInvalidated(contentOptions.queryKey)).toBe(false);
});

test("agent refreshes cannot cancel pagination through commit-pinned history", async () => {
    const queryClient = new QueryClient();
    const agent = new ApiClient("http://localhost").agentFor(agentInfo("a"));
    let resolveNextPage: ((page: GitLogResponse) => void) | undefined;

    const nextPage = new Promise<GitLogResponse>((resolve) => {
        resolveNextPage = resolve;
    });

    const page: GitLogResponse = {
        repository_root: "/repo",
        repository_relative_path: "",
        commits: [
            {
                id: "commit",
                summary: "Commit",
                author_name: "Test",
                author_email: "test@example.com",
                authored_at: 0,
                parent_ids: [],
            },
        ],
        has_more: true,
    };

    const gitLog = vi
        .spyOn(agent, "gitLog")
        .mockImplementation((_path, options) =>
            options.skip === 0 ? Promise.resolve(page) : nextPage,
        );

    const options = gitLogQueryOptions(agent, "/repo", "commit");
    await queryClient.fetchInfiniteQuery(options);
    const observer = new InfiniteQueryObserver(queryClient, options);
    const unsubscribe = observer.subscribe(() => {});
    onTestFinished(() => {
        unsubscribe();
        queryClient.clear();
        gitLog.mockRestore();
    });

    const pagination = observer.fetchNextPage();
    await invalidateAgentData(queryClient, "a");
    await invalidateAllAgentData(queryClient);

    if (resolveNextPage === undefined) {
        throw new Error("The next page has no resolver");
    }

    resolveNextPage({ ...page, commits: [], has_more: false });
    await pagination;

    // Unrelated filesystem events must leave the requested next page running.
    expect(gitLog).toHaveBeenCalledTimes(2);
    expect(observer.getCurrentResult().data?.pages).toHaveLength(2);
    // Unborn HEAD has no fixed history and must still refresh when commits appear.
    expect(
        gitLogQueryOptions(agent, "/repo", null).meta?.immutableHistory,
    ).toBe(false);
});

test("every agent-scoped key lives under the agent's prefix", () => {
    const search = {
        query: "q",
        timeoutSeconds: 5,
        includeHidden: false,
        respectGitignore: true,
        caseSensitivity: "smart",
    } as const;

    const keys = [
        queryKeys.agentDetails("a"),
        queryKeys.agentConfiguration("a"),
        queryKeys.agentLoggingLevel("a"),
        queryKeys.accounts("a"),
        queryKeys.trash("a"),
        queryKeys.browserListing("a", "/p"),
        queryKeys.metadata("a", "/p"),
        queryKeys.fileContent("a", "/p"),
        queryKeys.gitContext("a", "/p"),
        queryKeys.gitStatus("a", "/p"),
        queryKeys.gitDirectoryEntries("a", "/p"),
        queryKeys.gitFileBases("a", "/p"),
        queryKeys.gitDiff("a", ["/p"], "full"),
        queryKeys.fileSearch("a", "/p", { ...search, directoriesOnly: false }),
        queryKeys.contentGrep("a", "/p", {
            ...search,
            regex: false,
            contextSize: 2,
        }),
    ];

    const prefix = queryKeys.agent("a");

    for (const key of keys) {
        // One prefix must be enough to refresh or drop everything cached for an agent.
        expect(key.slice(0, prefix.length)).toEqual([...prefix]);
    }
});
