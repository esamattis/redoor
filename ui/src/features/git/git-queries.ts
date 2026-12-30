import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import type { Agent } from "#ui/api/api-client.ts";
import type { GitDiffMode } from "#bindings/GitDiffMode";
import type { GitRefSort } from "#bindings/GitRefSort";
import { WorktreeStatusBatcher } from "./worktree-status-batcher.ts";
import { queryKeys } from "#ui/api/query-cache.ts";
import type { GitRefListOrder, GitRefListKind } from "#ui/api/query-cache.ts";

/** Shares repository discovery between the loader and conditional browser tabs. */
export function gitContextQueryOptions(agent: Agent, path: string) {
    return queryOptions({
        queryKey: queryKeys.gitContext(agent.id, path),
        queryFn: () => agent.gitContext(path),
        staleTime: Number.POSITIVE_INFINITY,
    });
}

/**
 * Shares one bounded directory status result with route preloading. The signal lets leaving
 * the Git view stop the agent's walk.
 */
export function gitStatusQueryOptions(agent: Agent, path: string, all = false) {
    return queryOptions({
        queryKey: queryKeys.gitStatus(agent.id, path, all),
        queryFn: (context) =>
            agent.gitStatus(path, { signal: context.signal, all }),
        staleTime: Number.POSITIVE_INFINITY,
    });
}

/**
 * The Git state of each entry of a directory for the file list's status column. It is not
 * primed by the loader, because the walk can take far longer than the listing, which must
 * not wait for it. The signal lets leaving the directory stop the agent's walk.
 */
export function gitDirectoryEntriesQueryOptions(agent: Agent, path: string) {
    return queryOptions({
        queryKey: queryKeys.gitDirectoryEntries(agent.id, path),
        queryFn: (context) =>
            agent.gitDirectoryEntries(path, { signal: context.signal }),
        staleTime: Number.POSITIVE_INFINITY,
    });
}

/**
 * The committed and staged text the editor's Git gutter compares its buffer with. It is not
 * primed by the loader, so opening a file never waits for Git. The signal lets leaving the
 * file stop the agent's read.
 */
export function gitFileBasesQueryOptions(agent: Agent, path: string) {
    return queryOptions({
        queryKey: queryKeys.gitFileBases(agent.id, path),
        queryFn: (context) =>
            agent.gitFileBases(path, { signal: context.signal }),
        staleTime: Number.POSITIVE_INFINITY,
    });
}

/** Keeps ordered full and staged file comparisons in distinct cache entries. */
export function gitDiffQueryOptions(
    agent: Agent,
    files: string[],
    mode: GitDiffMode,
) {
    return queryOptions({
        queryKey: queryKeys.gitDiff(agent.id, files, mode),
        queryFn: () => agent.gitDiff(files, mode),
        staleTime: Number.POSITIVE_INFINITY,
    });
}

/** The most files one diff request may name, matching the server's `GitDiffRequest::MAX_FILES`. */
const GIT_DIFF_MAX_FILES = 128;

/** Which files of a diff list to fetch, and in which comparison mode. */
type GitDiffBatchOptions = {
    queryClient: QueryClient;
    agent: Agent;
    files: string[];
    mode: GitDiffMode;
};

/**
 * Fetches many files' comparisons in as few requests as the server accepts and files each
 * result under that file's own single-file diff query, the one a file fetches when it is
 * expanded alone. A file's cached diff stays on screen while it is refetched.
 */
function fetchGitDiffBatches(options: GitDiffBatchOptions, staleTime: number) {
    for (
        let start = 0;
        start < options.files.length;
        start += GIT_DIFF_MAX_FILES
    ) {
        const batch = options.files.slice(start, start + GIT_DIFF_MAX_FILES);
        const response = options.agent.gitDiff(batch, options.mode);

        batch.forEach((path, index) => {
            void options.queryClient.prefetchQuery({
                ...gitDiffQueryOptions(options.agent, [path], options.mode),
                staleTime,
                // The response keeps the request order, so the file's position finds its diff.
                queryFn: async () => {
                    const diff = (await response).diffs[index];

                    return { diffs: diff === undefined ? [] : [diff] };
                },
            });
        });
    }
}

/** Reads the cache state of one file's single-file diff query. */
function gitDiffQueryState(options: GitDiffBatchOptions, path: string) {
    return options.queryClient.getQueryState(
        queryKeys.gitDiff(options.agent.id, [path], options.mode),
    );
}

/**
 * Fetches the diffs of files not cached yet in batches. Files already cached or loading are
 * skipped, so expanding every file after opening a few requests only the rest, and the
 * expanded files then find their diffs loading instead of each starting a request of its own.
 */
export function prefetchGitDiffs(options: GitDiffBatchOptions) {
    const missing = options.files.filter((path) => {
        const state = gitDiffQueryState(options, path);

        return state?.data === undefined && state?.fetchStatus !== "fetching";
    });

    fetchGitDiffBatches(
        { ...options, files: missing },
        Number.POSITIVE_INFINITY,
    );
}

/**
 * Refetches the cached diffs of the given files in batches. Worktree diffs never go stale on
 * their own, so without this, coming back to a list after editing a file would show its patch
 * from before the edit. Only cached files are refetched, because a file without a cached diff
 * fetches it when it is expanded, and the cached patches stay on screen meanwhile, so the
 * list keeps the height the restored scroll position was measured in until the new ones land.
 */
export function refreshCachedGitDiffs(options: GitDiffBatchOptions) {
    const cached = options.files.filter((path) => {
        const state = gitDiffQueryState(options, path);

        return state?.data !== undefined && state.fetchStatus !== "fetching";
    });

    fetchGitDiffBatches({ ...options, files: cached }, 0);
}

/**
 * Shares a path's committed tree entry between the route loader and revision views. A
 * branch name can move, so a refresh still refetches it, but nothing else needs to.
 */
export function gitRevisionTreeQueryOptions(
    agent: Agent,
    path: string,
    rev: string,
) {
    return queryOptions({
        queryKey: queryKeys.gitRevisionTree(agent.id, path, rev),
        queryFn: () => agent.gitRevisionTree(path, rev),
        staleTime: Number.POSITIVE_INFINITY,
    });
}

/**
 * Committed text for the read-only editor, primed by the loader like worktree content. It is
 * keyed by the commit id the tree resolved, never by a branch name: a branch can move while
 * this stays cached, which would show old text under the new commit's banner.
 */
export function gitRevisionContentQueryOptions(
    agent: Agent,
    path: string,
    commitId: string,
) {
    return queryOptions({
        queryKey: queryKeys.gitRevisionContent(agent.id, path, commitId),
        queryFn: async () => {
            const response = await agent.gitRevisionContent(path, commitId);

            return response.content;
        },
        staleTime: Number.POSITIVE_INFINITY,
    });
}

/**
 * The changes of a commit or a range, scoped to the browsed path. Keyed by the revision
 * `commitDiffRevision` pins to the resolved commit, like the content, so the cached diff can
 * never belong to an older commit than the banner shows.
 */
export function gitCommitDiffQueryOptions(
    agent: Agent,
    path: string,
    diff: {
        /** The revision as `commitDiffRevision` pinned it. */
        rev: string;
        /** Whether the user opted into the agent's larger file limit. */
        all: boolean;
    },
) {
    return queryOptions({
        queryKey: queryKeys.gitCommitDiff(agent.id, path, diff),
        queryFn: () => agent.gitCommitDiff(path, diff.rev, { all: diff.all }),
        staleTime: Number.POSITIVE_INFINITY,
    });
}

/**
 * The commits before and after a commit in the path's history. Unlike the diff it is not
 * cached for good: the newer commit is found from HEAD, which moves with every commit.
 */
export function gitCommitNeighborsQueryOptions(
    agent: Agent,
    path: string,
    commitId: string,
) {
    return queryOptions({
        queryKey: queryKeys.gitCommitNeighbors(agent.id, path, commitId),
        queryFn: () => agent.gitCommitNeighbors(path, commitId),
    });
}

/** Rows per page of the Git history, branch and tag lists; more load on request. */
export const GIT_LIST_PAGE_SIZE = 100;

/**
 * The commits that changed a path, a page at a time. `rev` is a resolved commit id, never a
 * branch name or HEAD, for the same reason the commit diff is keyed by id: every page then
 * walks the same history even if a branch moves between pages, and a moved HEAD is a new
 * query. `null` is only for a branch without commits, which has no history to page through.
 */
export function gitLogQueryOptions(
    agent: Agent,
    path: string,
    rev: string | null,
) {
    return infiniteQueryOptions({
        queryKey: queryKeys.gitLog(agent.id, path, rev),
        queryFn: (context) =>
            agent.gitLog(path, {
                rev,
                skip: context.pageParam,
                limit: GIT_LIST_PAGE_SIZE,
            }),
        initialPageParam: 0,
        getNextPageParam: (lastPage, allPages) =>
            lastPage.has_more
                ? allPages.reduce(
                      (count, page) => count + page.commits.length,
                      0,
                  )
                : undefined,
        staleTime: Number.POSITIVE_INFINITY,
        // A broad filesystem refresh must not cancel loading the next immutable page.
        meta: { immutableHistory: rev !== null },
    });
}

/**
 * The repository's branches or tags, a page at a time, most recently committed first or by
 * name. The agent sorts, because pages are offsets into one order. They are asked for at
 * the repository root the page resolved, because a path inside a nested repository, such as
 * a submodule browsed at a superproject commit, would list the nested repository's refs
 * instead.
 */
export function gitRefsQueryOptions(
    agent: Agent,
    repositoryRoot: string,
    list: GitRefListOrder,
) {
    return infiniteQueryOptions({
        queryKey: queryKeys.gitRefs(agent.id, repositoryRoot, list),
        queryFn: (context) =>
            agent.gitRefs(repositoryRoot, list.kind, {
                sort: list.sort,
                scope: list.kind === "branches" ? list.scope : undefined,
                skip: context.pageParam,
                limit: GIT_LIST_PAGE_SIZE,
            }),
        initialPageParam: 0,
        getNextPageParam: (lastPage, allPages) =>
            lastPage.has_more
                ? allPages.reduce((count, page) => count + page.refs.length, 0)
                : undefined,
        staleTime: Number.POSITIVE_INFINITY,
    });
}

/**
 * Every checkout of the repository, main first and then the most recently active. Asked for
 * at the repository root the page resolved, like the refs, and refetched on navigation
 * because checkouts change under the page.
 */
export function gitWorktreesQueryOptions(agent: Agent, repositoryRoot: string) {
    return queryOptions({
        queryKey: queryKeys.gitWorktrees(agent.id, repositoryRoot),
        queryFn: () => agent.gitWorktrees(repositoryRoot),
    });
}

/**
 * The uncommitted change counts of one checkout in the worktree list. Each row has its own
 * query so the list shows before every checkout has been walked, while the batcher sends the
 * rows that ask together as one request, so a long list takes a single browser connection.
 * The signal lets leaving the list cancel the request and the agent's walks.
 */
export function gitWorktreeStatusQueryOptions(
    agent: Agent,
    worktreePath: string,
) {
    return queryOptions({
        queryKey: queryKeys.gitWorktreeStatus(agent.id, worktreePath),
        queryFn: (context) =>
            WorktreeStatusBatcher.forAgent(agent).load(
                worktreePath,
                context.signal,
            ),
    });
}

/**
 * Primes the first page of the Git list a route is about to show. Failures stay in the
 * query, so the list reports them inside its tab instead of failing the whole page. Refs
 * and worktrees move, so navigation refetches them; history is keyed by commit id and never
 * changes.
 */
export async function prefetchGitList(options: {
    queryClient: QueryClient;
    agent: Agent;
    path: string;
    repositoryRoot: string;
    /** The commit history starts at: the browsed commit, or HEAD in the worktree. */
    commitId: string | null;
    /** `upstream` has no list: its panel reads the Git context the route already loaded. */
    tab: "commits" | "upstream" | "worktrees" | GitRefListKind;
    /** The order of a branch or tag list; absent is the default recent order. */
    refSort: GitRefSort | undefined;
    /** Which branches the branch list shows; absent is the default local branches. */
    branchScope: "local" | "remote" | undefined;
}) {
    const { queryClient, agent, path, repositoryRoot, commitId, tab } = options;

    if (tab === "upstream") {
        return;
    }

    if (tab === "commits") {
        await queryClient.prefetchInfiniteQuery({
            ...gitLogQueryOptions(agent, path, commitId),
            staleTime: commitId === null ? 0 : Number.POSITIVE_INFINITY,
        });
    } else if (tab === "worktrees") {
        await queryClient.prefetchQuery({
            ...gitWorktreesQueryOptions(agent, repositoryRoot),
            staleTime: 0,
        });
    } else {
        const sort = options.refSort ?? "recent";

        await queryClient.prefetchInfiniteQuery({
            ...gitRefsQueryOptions(
                agent,
                repositoryRoot,
                tab === "branches"
                    ? {
                          kind: tab,
                          scope: options.branchScope ?? "local",
                          sort,
                      }
                    : { kind: tab, sort },
            ),
            staleTime: 0,
        });
    }
}
