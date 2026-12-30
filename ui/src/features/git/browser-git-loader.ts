/** Primes the worktree Git view for the file browser route, apart from the route file. */
import type { Agent } from "#ui/api/api-client.ts";
import type { BrowserSearch } from "#ui/features/files/browser-search.ts";
import { fetchQueryUncancelled } from "#ui/api/query-cache.ts";
import {
    gitDiffQueryOptions,
    gitStatusQueryOptions,
    prefetchGitList,
    refreshCachedGitDiffs,
} from "./git-queries.ts";
import type { QueryContext } from "#ui/api/query-cache.ts";
import type { GitContextResponse } from "#bindings/GitContextResponse";

/**
 * Loads what the worktree Git view is about to show: a list when a Git tab is open,
 * otherwise the directory's status or the file's diff. Status and diffs refetch on every
 * navigation because the worktree changes under the page, including the diffs a directory's
 * list already shows.
 */
export async function prefetchWorktreeGitView(options: {
    context: QueryContext;
    agent: Agent;
    path: string;
    isDirectory: boolean;
    /** The path's repository and HEAD, from the Git context the view reads them from too. */
    gitContext: Extract<GitContextResponse, { status: "inside_worktree" }>;
    deps: Pick<
        BrowserSearch,
        "gitTab" | "diffMode" | "refSort" | "branchScope"
    > & { allFiles: boolean };
}) {
    const { context, agent, path, deps } = options;

    if (deps.gitTab !== undefined) {
        await prefetchGitList({
            queryClient: context.queryClient,
            agent,
            path,
            repositoryRoot: options.gitContext.repository_root,
            commitId: options.gitContext.head_commit_id,
            tab: deps.gitTab,
            refSort: deps.refSort,
            branchScope: deps.branchScope,
        });
    } else if (options.isDirectory) {
        const status = await fetchQueryUncancelled(context.queryClient, {
            ...gitStatusQueryOptions(agent, path, deps.allFiles),
            staleTime: 0,
        });

        // Not awaited: the cached patches show at once and update in place, so the list
        // opens without waiting for every expanded file's diff.
        refreshCachedGitDiffs({
            queryClient: context.queryClient,
            agent,
            files: status.entries.map((entry) => entry.path),
            mode: "full",
        });
    } else {
        await fetchQueryUncancelled(context.queryClient, {
            ...gitDiffQueryOptions(agent, [path], deps.diffMode ?? "full"),
            staleTime: 0,
        });
    }
}
