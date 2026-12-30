/** Loads the file browser route for a path at a Git revision, apart from the worktree loader. */
import { redirect } from "@tanstack/react-router";
import type { Agent } from "#ui/api/api-client.ts";
import { ApiError } from "#ui/api/api-transport.ts";
import type { BrowserSearch } from "#ui/features/files/browser-search.ts";
import {
    commitDiffRevision,
    isWorktreeRange,
    revisionRange,
} from "./revisions.ts";
import { getPathLoadError } from "#ui/features/files/path-load-error.ts";
import type { PathLoadError } from "#ui/features/files/path-load-error.ts";
import { agentDetailsQueryOptions } from "#ui/features/agents/agent-queries.ts";
import { fetchQueryUncancelled } from "#ui/api/query-cache.ts";
import {
    gitCommitDiffQueryOptions,
    gitContextQueryOptions,
    gitRevisionContentQueryOptions,
    gitRevisionTreeQueryOptions,
    prefetchGitList,
} from "#ui/features/git/git-queries.ts";
import type { QueryContext } from "#ui/api/query-cache.ts";
import { getErrorMessage } from "#ui/utils/error.ts";
import type { GitCommitDiffResponse } from "#bindings/GitCommitDiffResponse";
import type { GitRevisionTreeResponse } from "#bindings/GitRevisionTreeResponse";

/**
 * What the route renders for a path at a Git revision. A path the revision lacks, or a
 * revision that does not resolve, keeps the error so the banner and breadcrumbs still render.
 * A path the commit itself deleted has no tree either, but its Git view still shows the
 * deletion, like the worktree's Git view of a deleted file.
 */
function revisionData(
    target: { agent: Agent; path: string; rev: string },
    result:
        | { tree: GitRevisionTreeResponse; error: null; deletion: null }
        | { tree: null; error: null; deletion: GitCommitDiffResponse }
        | {
              tree: null;
              error: { pathError: PathLoadError | null; message: string };
              deletion: null;
          },
) {
    return {
        kind: "revision" as const,
        agentId: target.agent.id,
        path: target.path,
        rev: target.rev,
        ...result,
    };
}

/** True for committed entries the read-only editor can open. */
export function isEditableRevisionEntry(tree: GitRevisionTreeResponse) {
    return tree.entry.type === "file" && tree.entry.editable;
}

/**
 * Resolves the path at a revision and primes the view's query. Views a revision cannot
 * show fall back like the worktree's: content that is not text opens the details, and the
 * Sync view, which writes files, opens the default view.
 */
export async function loadRevision(options: {
    context: QueryContext;
    agent: Agent;
    params: { deviceName: string; _splat?: string };
    path: string;
    rev: string;
    view: BrowserSearch["view"];
    gitTab: BrowserSearch["gitTab"];
    refSort: BrowserSearch["refSort"];
    branchScope: BrowserSearch["branchScope"];
    /** Whether the user opted into the larger file limit of a truncated diff. */
    allFiles: boolean;
}) {
    const {
        context,
        agent,
        params,
        path,
        rev,
        view,
        gitTab,
        refSort,
        branchScope,
        allFiles,
    } = options;

    if (view === "sync") {
        throw redirect({
            to: "/agents/$deviceName/browser/$",
            params,
            search: { rev },
            replace: true,
        });
    }

    // The listing's footer shows the filesystem the repository lives on, like the worktree.
    const detailsPromise = fetchQueryUncancelled(
        context.queryClient,
        agentDetailsQueryOptions(agent),
    );

    // The Git view's tabs compare the checkout with the default remote branch, which the
    // path's Git context names. It is fetched again because a fetch moves that branch, and
    // prefetched rather than awaited first so it loads beside the tree. Its failure only
    // leaves that tab without a comparison.
    const gitContextPromise =
        view === "git"
            ? context.queryClient.prefetchQuery({
                  ...gitContextQueryOptions(agent, path),
                  staleTime: 0,
              })
            : Promise.resolve();

    let tree: GitRevisionTreeResponse;

    try {
        tree = await fetchQueryUncancelled(context.queryClient, {
            ...gitRevisionTreeQueryOptions(agent, path, rev),
            // A branch can move, so navigation and refresh always ask again.
            staleTime: 0,
        });
    } catch (error) {
        // The browsed revision follows every navigation, so leaving the repository through the
        // breadcrumbs or the parent link would otherwise land on an error. The working tree of
        // the path is shown instead, replacing the entry so Back still returns to the revision.
        if (error instanceof ApiError && error.code === "not_git_repository") {
            throw redirect({
                to: "/agents/$deviceName/browser/$",
                params,
                // An explicit undefined, because the route's middleware keeps an absent `rev`.
                search: { view, rev: undefined },
                replace: true,
            });
        }

        const pathError = getPathLoadError(error);

        const deletion =
            view === "git" && pathError?.type === "missing"
                ? await loadDeletion(options)
                : null;

        if (deletion !== null) {
            // A list tab refetches on navigation here too, like on any other revision page.
            if (gitTab !== undefined) {
                await prefetchGitList({
                    queryClient: context.queryClient,
                    agent,
                    path,
                    repositoryRoot: deletion.repository_root,
                    commitId: deletion.commit.id,
                    tab: gitTab,
                    refSort,
                    branchScope,
                });
            }

            await gitContextPromise;

            return revisionData(options, { tree: null, error: null, deletion });
        }

        return revisionData(options, {
            tree: null,
            error: {
                pathError,
                message: getErrorMessage(error, "Failed to read the revision"),
            },
            deletion: null,
        });
    }

    await Promise.all([detailsPromise, gitContextPromise]);

    const isDirectory = tree.entry.type === "directory";

    if (view === undefined && !isDirectory) {
        if (!isEditableRevisionEntry(tree)) {
            throw redirect({
                to: "/agents/$deviceName/browser/$",
                params,
                search: { view: "details", rev },
                replace: true,
            });
        }

        await fetchQueryUncancelled(
            context.queryClient,
            gitRevisionContentQueryOptions(agent, path, tree.commit.id),
        );
    }

    if (view === "git" && gitTab !== undefined) {
        await prefetchGitList({
            queryClient: context.queryClient,
            agent,
            path,
            repositoryRoot: tree.repository_root,
            commitId: tree.commit.id,
            tab: gitTab,
            refSort,
            branchScope,
        });
    } else if (view === "git") {
        await fetchQueryUncancelled(context.queryClient, {
            ...gitCommitDiffQueryOptions(agent, path, {
                rev: commitDiffRevision(rev, tree.commit.id),
                all: allFiles,
            }),
            // A symmetric range keeps its base as typed, usually a branch such as main that
            // moves while HEAD stays put, so its merge base and diff are fetched again on
            // every navigation instead of served from a cache pinned only by HEAD. A range
            // ending at the working tree changes with every edit, so it is fetched again too.
            staleTime:
                revisionRange(rev)?.separator === "..." || isWorktreeRange(rev)
                    ? 0
                    : Number.POSITIVE_INFINITY,
        });
    }

    return revisionData(options, { tree, error: null, deletion: null });
}

/**
 * Loads the commit's changes for a path missing at the revision. Only a commit that deleted
 * the path has any; for other missing paths the diff is empty and the page reports the path
 * as missing instead. A range is always shown, since a run of commits that created and then
 * deleted the path rightly adds up to no change.
 */
async function loadDeletion(options: {
    context: QueryContext;
    agent: Agent;
    path: string;
    rev: string;
    allFiles: boolean;
}) {
    try {
        // The revision must be resolved by the agent here because no tree named its commit.
        const diff = await options.agent.gitCommitDiff(
            options.path,
            options.rev,
            { all: options.allFiles },
        );

        if (
            diff.range === null &&
            !diff.files.some((file) => file.change === "deleted")
        ) {
            return null;
        }

        // The view reads the diff by the pinned revision, like every other commit diff.
        options.context.queryClient.setQueryData(
            gitCommitDiffQueryOptions(options.agent, options.path, {
                rev: commitDiffRevision(options.rev, diff.commit.id),
                all: options.allFiles,
            }).queryKey,
            diff,
        );

        return diff;
    } catch {
        return null;
    }
}
