import React from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
    AlertTriangle,
    ChevronLeft,
    ChevronRight,
    GitCommitHorizontal,
    History,
    Undo2,
} from "lucide-react";
import type { Agent } from "#ui/api/api-client.ts";
import { browserRoute } from "#ui/state/browser-route.ts";
import { CopyableGitRef } from "./copyable-git-ref.tsx";
import { Tooltip } from "#ui/components/tooltip.tsx";
import { GitDiffResultView } from "#ui/features/git/git.tsx";
import {
    GitDiffCollapseControls,
    GitDiffFilterField,
    GitDiffList,
    useCollapsedGitDiffs,
    useGitDiffFilterQuery,
} from "#ui/features/git/diff/git-diff-list.tsx";
import type { GitDiffListFile } from "#ui/features/git/diff/git-diff-list.tsx";
import {
    AuthorAvatar,
    ChangeBadge,
    CommitAge,
    GitPanelBar,
    LineChangeTotals,
    changeLabel,
    TruncatedDiffNotice,
} from "#ui/features/git/git-parts.tsx";
import {
    commitDiffRevision,
    commitsOnlyRevision,
    displayRevision,
    isWorktreeRange,
    revisionRange,
    revisionRefKind,
    shortCommitId,
    WORKTREE_REVISION,
} from "./revisions.ts";
import type { GitChangeKind } from "#ui/features/git/git-parts.tsx";
import { formatModifiedAge } from "#ui/utils/modified-age.ts";
import { GitComparePicker } from "#ui/features/git/git-compare-picker.tsx";
import { SelectionSearch } from "#ui/features/files/selection-search.tsx";
import {
    gitCommitDiffQueryOptions,
    gitCommitNeighborsQueryOptions,
    gitContextQueryOptions,
} from "#ui/features/git/git-queries.ts";
import { cn } from "#ui/utils/cn.ts";
import { countPatchLines } from "#ui/features/git/diff/diff-parse.ts";
import { getErrorMessage } from "#ui/utils/error.ts";
import type { GitCommitDiffResponse } from "#bindings/GitCommitDiffResponse";
import type { GitCommitFileChange } from "#bindings/GitCommitFileChange";
import type { GitCommitRange } from "#bindings/GitCommitRange";
import type { GitCommitSummary } from "#bindings/GitCommitSummary";
import type { GitRevisionEntry } from "#bindings/GitRevisionEntry";
import type { GitTreeEntry } from "#bindings/GitTreeEntry";
import type { LsEntry } from "#bindings/LsEntry";

/**
 * Marks the page as a read-only view of history, directly below the breadcrumbs, so it is
 * impossible to mistake committed content for the working files. It also offers the way
 * back to the working tree, which drops only the revision from the URL. In a narrow column it
 * keeps to one row: the summary already heads the page's own views, and the links show their icons.
 */
export function RevisionBanner(props: {
    agent: Agent;
    path: string;
    rev: string;
    /** Absent while the revision could not be resolved. */
    commit: GitCommitSummary | null;
}) {
    const [now] = React.useState(Date.now);
    const commit = props.commit;
    const showsCommitId = commit !== null && !commit.id.startsWith(props.rev);

    // A name is copied as people type it; a hash is copied whole, though shown short.
    const copiedRevision =
        commit === null || showsCommitId
            ? {
                  kind: revisionRefKind(props.rev),
                  value: displayRevision(props.rev),
              }
            : { kind: "commit" as const, value: commit.id };

    return (
        <section
            aria-label="Git revision"
            className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border border-amber-700/60 bg-amber-950/30 px-3 py-2 text-sm"
        >
            <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-600/70 bg-amber-900/40 px-2 py-0.5 text-xs font-semibold text-amber-200">
                <History className="h-3.5 w-3.5" aria-hidden="true" />
                History
            </span>
            <span className="inline-flex min-w-0 flex-wrap items-center gap-x-1 text-amber-100">
                Viewing
                <CopyableGitRef
                    kind={copiedRevision.kind}
                    value={copiedRevision.value}
                >
                    <code
                        aria-label="Revision"
                        title={props.rev}
                        className="truncate rounded bg-amber-900/40 px-1 font-mono text-amber-50"
                    >
                        {displayRevision(props.rev)}
                    </code>
                </CopyableGitRef>
                {showsCommitId ? (
                    <CopyableGitRef
                        kind="commit"
                        value={commit.id}
                        className="text-amber-200/80"
                    >
                        <span className="font-mono text-xs">
                            ({shortCommitId(commit.id)})
                        </span>
                    </CopyableGitRef>
                ) : null}
            </span>
            {commit === null ? null : (
                <span className="min-w-0 flex-1 truncate text-slate-300 @max-xl:hidden">
                    <span title={commit.summary}>{commit.summary}</span>
                    <span className="text-slate-500">
                        {" "}
                        · {commit.author_name} ·{" "}
                        <time
                            dateTime={new Date(
                                commit.authored_at * 1000,
                            ).toISOString()}
                            title={new Date(
                                commit.authored_at * 1000,
                            ).toLocaleString()}
                        >
                            {formatModifiedAge(commit.authored_at, now)}
                        </time>
                    </span>
                </span>
            )}
            <span className="text-xs text-amber-200/80 @max-xl:hidden">
                Read-only
            </span>
            <div className="ml-auto flex shrink-0 items-center gap-1">
                {commit === null ? null : (
                    <Tooltip
                        content={
                            revisionRange(props.rev) === null
                                ? "Show the changes this commit made"
                                : "Show the changes of these commits as one diff"
                        }
                    >
                        <Link
                            {...browserRoute(props.agent, props.path)}
                            search={{ view: "git", rev: props.rev }}
                            className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-amber-100 hover:bg-amber-900/50 @max-xl:p-2"
                        >
                            <GitCommitHorizontal
                                className="h-3.5 w-3.5"
                                aria-hidden="true"
                            />
                            <span className="@max-xl:sr-only">
                                Commit changes
                            </span>
                        </Link>
                    </Tooltip>
                )}
                <Tooltip content="Leave history and show the current working files">
                    {/* Only the revision goes, so the reader stays on the same view, such as
                        the Git changes, instead of falling back to the file list. */}
                    <Link
                        {...browserRoute(props.agent, props.path)}
                        // The working tree is a new diff, so it starts at the quick default limit.
                        search={(previous) => ({
                            ...previous,
                            rev: undefined,
                            allFiles: undefined,
                        })}
                        className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-amber-100 hover:bg-amber-900/50 @max-xl:p-2"
                    >
                        <Undo2 className="h-3.5 w-3.5" aria-hidden="true" />
                        <span className="@max-xl:sr-only">Working tree</span>
                    </Link>
                </Tooltip>
            </div>
        </section>
    );
}

/**
 * Converts a committed tree listing into file-list rows, so a revision is listed by the same
 * component as a working directory. Git records no owner, group or modification time, so
 * those stay empty and the read-only list does not show them. Submodules are directories in
 * a checkout, so they list among the directories.
 */
export function revisionListingEntries(entries: GitTreeEntry[]): LsEntry[] {
    return entries.map((entry) => ({
        name: entry.name,
        type:
            entry.kind === "directory" || entry.kind === "submodule"
                ? "directory"
                : "file",
        size: entry.size ?? 0,
        owner: null,
        group: null,
        uid: 0,
        gid: 0,
        modified_at: 0,
    }));
}

/**
 * The Git revision a listing shows. Its entries can be selected and downloaded at the
 * commit, except names Git records as symlinks or submodules: Git stores a symlink as its
 * target and a submodule as a commit id, so neither has content a copy or download could
 * write.
 */
export type RevisionListing = {
    commitId: string;
    nonTransferableNames: ReadonlySet<string>;
};

/** Describes a committed directory listing for the shared file list. */
export function revisionListing(
    commitId: string,
    entry: Extract<GitRevisionEntry, { type: "directory" }>,
): RevisionListing {
    return {
        commitId,
        nonTransferableNames: new Set(
            entry.entries.flatMap((child) =>
                child.kind === "symlink" || child.kind === "submodule"
                    ? [child.name]
                    : [],
            ),
        ),
    };
}

/**
 * Explains a committed listing that is not complete. Without it a directory cut at the
 * listing limit, or one with names that cannot be linked, would look like it has no more
 * entries than are shown.
 */
export function RevisionListingNotice(props: {
    entry: Extract<GitRevisionEntry, { type: "directory" }>;
}) {
    const omitted = props.entry.omitted_non_utf8_entries;

    if (!props.entry.truncated && omitted === 0) {
        return null;
    }

    return (
        <div
            role="status"
            className="m-2 grid gap-1 rounded-lg border border-amber-700/60 bg-amber-950/30 p-3 text-sm text-amber-200 @4xl:m-4"
        >
            {props.entry.truncated ? (
                <p className="flex items-center gap-2">
                    <AlertTriangle className="h-4 w-4" aria-hidden="true" />
                    This directory has more entries than can be listed. Only the
                    first {props.entry.entries.length} are shown.
                </p>
            ) : null}
            {omitted === 0 ? null : (
                <p className="flex items-center gap-2">
                    <AlertTriangle className="h-4 w-4" aria-hidden="true" />
                    {omitted === 1
                        ? "1 entry is hidden because its name is not valid UTF-8."
                        : `${omitted} entries are hidden because their names are not valid UTF-8.`}
                </p>
            )}
        </div>
    );
}

/**
 * The badge a changed file gets: a merge preview's conflict outranks the kind of change,
 * because it is what needs attention before merging.
 */
function fileChangeKind(file: GitCommitFileChange): GitChangeKind {
    return file.conflicted ? "conflicted" : file.change;
}

/** Counts a commit's changed files per kind, in a stable order for the summary bar. */
function countChanges(diff: GitCommitDiffResponse) {
    const order: GitChangeKind[] = [
        "conflicted",
        "added",
        "modified",
        "deleted",
        "renamed",
        "copied",
        "type_changed",
    ];

    return order.flatMap((kind) => {
        const count = diff.files.filter(
            (file) => fileChangeKind(file) === kind,
        ).length;

        return count === 0 ? [] : [{ kind, count }];
    });
}

/**
 * Totals the lines every shown patch adds and removes, so the summary bar says how big the
 * change is and not only how many files it touches. Binary and oversized files have no patch
 * and add nothing, and a truncated diff only totals the files it lists.
 */
function countChangedLines(diff: GitCommitDiffResponse) {
    let added = 0;
    let removed = 0;

    for (const file of diff.files) {
        if (file.result.type === "text") {
            const counts = countPatchLines(file.result.unified_diff);
            added += counts.added;
            removed += counts.removed;
        }
    }

    return { added, removed };
}

/**
 * One side of the commit stepper. It names the neighbouring commit by its summary, because
 * a short id says nothing about where the step leads, and stays in place as a disabled
 * cell when there is no commit that way, so the other side never jumps across.
 */
function CommitStepLink(props: {
    agent: Agent;
    path: string;
    direction: "previous" | "next";
    commit: GitCommitSummary | null;
    /** Shown instead of a commit while the neighbours load or when there is none. */
    placeholder: string;
}) {
    const isPrevious = props.direction === "previous";
    const label = isPrevious ? "Previous" : "Next";
    const Icon = isPrevious ? ChevronLeft : ChevronRight;
    const commit = props.commit;

    const content = (
        <>
            <Icon
                className={cn(
                    "h-4 w-4 shrink-0",
                    isPrevious ? "order-first" : "order-last",
                )}
                aria-hidden="true"
            />
            <span
                className={cn(
                    "min-w-0 flex-1",
                    isPrevious ? "text-left" : "text-right",
                )}
            >
                <span className="block text-xs font-medium text-slate-400">
                    {label}
                </span>
                <span
                    className={cn(
                        "block truncate text-sm",
                        commit === null ? "text-slate-500" : "text-slate-100",
                    )}
                >
                    {commit === null
                        ? props.placeholder
                        : commit.summary || shortCommitId(commit.id)}
                </span>
            </span>
        </>
    );

    const cell =
        "flex w-full min-w-0 items-center gap-2 rounded-lg border px-2.5 py-2 @xl:px-3";

    if (commit === null) {
        return (
            <span
                aria-disabled="true"
                className={cn(cell, "border-slate-800/60 text-slate-600")}
            >
                {content}
            </span>
        );
    }

    return (
        <Tooltip
            content={`${isPrevious ? "Older" : "Newer"} change to this path: ${shortCommitId(commit.id)} ${commit.summary}`}
            className="min-w-0"
        >
            <Link
                {...browserRoute(props.agent, props.path)}
                search={{ view: "git", rev: commit.id }}
                aria-label={`${label} commit: ${commit.summary || shortCommitId(commit.id)}`}
                className={cn(
                    cell,
                    "border-slate-700 bg-slate-900/40 text-slate-300 transition-colors hover:border-blue-400/50 hover:bg-tint hover:text-blue-300",
                )}
            >
                {content}
            </Link>
        </Tooltip>
    );
}

/**
 * Steps to the commit before or after this one in the browsed path's history, the same
 * history the Commits tab lists, so a reader can page through changes without going back
 * to the list. The neighbours load apart from the diff because finding the newer one walks
 * from HEAD, which takes longer the older the commit is.
 */
function CommitStepper(props: {
    agent: Agent;
    path: string;
    commitId: string;
}) {
    const query = useQuery(
        gitCommitNeighborsQueryOptions(props.agent, props.path, props.commitId),
    );

    const placeholder = (none: string) =>
        query.isPending ? "Loading..." : query.isError ? "Unavailable" : none;

    return (
        <nav
            aria-label="Commit navigation"
            className="grid grid-cols-2 gap-2 @xl:grid-cols-[minmax(0,20rem)_minmax(0,20rem)] @xl:justify-between"
        >
            <CommitStepLink
                agent={props.agent}
                path={props.path}
                direction="previous"
                commit={query.data?.older ?? null}
                placeholder={placeholder("First change")}
            />
            <CommitStepLink
                agent={props.agent}
                path={props.path}
                direction="next"
                commit={query.data?.newer ?? null}
                placeholder={placeholder("Latest change")}
            />
        </nav>
    );
}

/**
 * Resolves a commit's changed files to the diff cards that show them. File names link to the
 * file at the commit, or at the parent for deleted files, which no longer exist at the
 * commit, and links keep the browsed revision so they follow a branch rather than pin it.
 * When the diff ends at the working tree, files link to the working copy itself, since that
 * is the version the diff shows and no commit holds it yet.
 */
function commitDiffFiles(options: {
    agent: Agent;
    rev: string;
    diff: GitCommitDiffResponse;
}): GitDiffListFile[] {
    const parentId = options.diff.parent_id;
    const newerRev = isWorktreeRange(options.rev) ? undefined : options.rev;

    return options.diff.files.map((file) => {
        // A conflicted file the merge preview left unmodified is listed only for its
        // conflict: its shown version is A's, and the branch may not have it at all.
        const onlyInParent =
            file.change === "deleted" || file.change === "unmodified";

        const reason = file.conflict_reason ?? null;

        return {
            path: file.path,
            relativePath: file.repository_relative_path,
            originalPath: null,
            change: fileChangeKind(file),
            link: {
                agent: options.agent,
                search: {
                    rev:
                        onlyInParent && parentId !== null ? parentId : newerRev,
                },
                hasWorkingCopy: !onlyInParent,
            },
            regionLabel: `Commit diff for ${file.repository_relative_path}`,
            searchSource: { type: "result", result: file.result },
            renderBody: (view) =>
                reason !== null && file.result.type === "no_changes" ? (
                    <ConflictReason reason={reason} />
                ) : (
                    <>
                        {reason === null ? null : (
                            <ConflictReason reason={reason} />
                        )}
                        <GitDiffResultView
                            result={file.result}
                            view={view}
                            editorFile={
                                onlyInParent
                                    ? undefined
                                    : { device: options.agent, path: file.path }
                            }
                        />
                    </>
                ),
        };
    });
}

/**
 * Says why merging conflicts at a file. A conflict that resolves to A's version has no diff
 * to show, so without this line the user would only see a badge and an empty card.
 */
function ConflictReason(props: { reason: string }) {
    return (
        <p
            role="note"
            className="mb-2 break-words rounded border border-red-400/40 bg-red-400/10 px-2 py-1.5 text-sm leading-snug text-red-100"
        >
            {props.reason}
        </p>
    );
}

/**
 * Shows what the revision's commit changed below the browsed path, compared with its first
 * parent: who made the commit and when, a way to step to the neighbouring commits, a
 * summary of the changed files, then each file's diff under a header naming it. It is laid
 * out for phones first: the header is a title over one line of facts, and the summary and
 * diff controls share one bar, so the first patch starts high on a small screen. File names
 * link to the file at the commit, or at the parent for deleted files, which no longer exist
 * at the commit. A range `A..B` shows the same way, with both of its ends heading the diff.
 */
export function GitCommitView(props: {
    agent: Agent;
    path: string;
    /** The revision as browsed, which links keep so they follow a branch rather than pin it. */
    rev: string;
    /** The commit `rev` resolved to, which the diff is fetched and cached by. */
    commitId: string;
    /** Whether the user opted into the agent's larger file limit for a truncated diff. */
    allFiles: boolean;
}) {
    const diffRevision = commitDiffRevision(props.rev, props.commitId);

    const diffQuery = useQuery(
        gitCommitDiffQueryOptions(props.agent, props.path, {
            rev: diffRevision,
            all: props.allFiles,
        }),
    );

    const scope = `${props.agent.id}:${props.path}:${diffRevision}`;

    // The commit's patches arrive in one response anyway, so they start expanded.
    const collapsed = useCollapsedGitDiffs({
        scope,
        initiallyCollapsed: false,
    });

    const filterQuery = useGitDiffFilterQuery(scope);

    // Built once per commit diff, so the memoized diff cards keep their props while the
    // filter or another file's state changes.
    const [now] = React.useState(Date.now);
    const files = React.useMemo(
        () =>
            diffQuery.data === undefined
                ? []
                : commitDiffFiles({
                      agent: props.agent,
                      rev: props.rev,
                      diff: diffQuery.data,
                  }),
        [props.agent, props.rev, diffQuery.data],
    );

    // Reads every patch, so it runs once per diff rather than on each filter keystroke.
    const changedLines = React.useMemo(
        () =>
            diffQuery.data === undefined
                ? null
                : countChangedLines(diffQuery.data),
        [diffQuery.data],
    );

    if (diffQuery.isPending) {
        return (
            <p
                role="status"
                className="px-4 py-10 text-center text-sm text-slate-400"
            >
                Loading commit changes...
            </p>
        );
    }

    if (diffQuery.isError) {
        return (
            <p
                role="alert"
                className="px-4 py-10 text-center text-sm text-red-300"
            >
                {getErrorMessage(
                    diffQuery.error,
                    "Failed to load commit changes",
                )}
            </p>
        );
    }

    const diff = diffQuery.data;
    const worktree = isWorktreeRange(props.rev);

    const subject = worktree
        ? "The working tree"
        : diff.range === null
          ? "This commit"
          : "These commits";

    // Compared with the very commit it is built on, a clean working tree adds nothing, which
    // is the one case where the comparison with the default branch has nothing to compare.
    const sameAsBase = worktree && diff.parent_id === diff.commit.id;

    const filter = filterQuery.filter;

    const shownFiles = files.filter((file) =>
        filter.matches(file.relativePath),
    );

    return (
        <>
            {diff.range === null ? (
                <CommitHeader
                    agent={props.agent}
                    path={props.path}
                    commitId={props.commitId}
                    diff={diff}
                    now={now}
                />
            ) : (
                <CommitRangeHeader
                    agent={props.agent}
                    path={props.path}
                    rev={props.rev}
                    diff={diff}
                    range={diff.range}
                    now={now}
                />
            )}
            <GitPanelBar
                actions={
                    <>
                        <GitDiffCollapseControls
                            collapsed={collapsed}
                            fileCount={diff.files.length}
                        />
                    </>
                }
            >
                <span className="font-medium text-slate-100">
                    {diff.files.length}
                    {diff.truncated ? "+" : ""}
                    <span className="hidden @xl:inline"> changed</span>
                    {diff.files.length === 1 ? " file" : " files"}
                </span>
                {countChanges(diff).map((entry) => (
                    <span
                        key={entry.kind}
                        className="inline-flex items-center gap-1 text-xs text-slate-400"
                    >
                        <ChangeBadge kind={entry.kind} />
                        {entry.count}
                        <span className="hidden @xl:inline">
                            {changeLabel(entry.kind).toLowerCase()}
                        </span>
                    </span>
                ))}
                {changedLines === null ? null : (
                    <LineChangeTotals changes={changedLines} />
                )}
            </GitPanelBar>
            <div className="grid grid-cols-[minmax(0,1fr)] gap-3 px-2 py-3 @xl:gap-4 @xl:px-5 @xl:py-4">
                {diff.files.length === 0 ? (
                    <p
                        role="status"
                        className="px-2 text-sm text-slate-300 @xl:px-0"
                    >
                        {sameAsBase
                            ? `Checkout is ${displayRevision(revisionRange(props.rev)?.base || "HEAD")} and has no uncommitted changes. There is nothing to compare.`
                            : `${subject} changed nothing below this path.`}
                    </p>
                ) : null}
                {diff.truncated ? (
                    <TruncatedDiffNotice
                        agent={props.agent}
                        path={props.path}
                        allFiles={props.allFiles}
                    >
                        {props.allFiles
                            ? `${subject} changed more files than can be shown. Open a subdirectory to see the rest.`
                            : `${subject} changed more files than are shown by default.`}
                    </TruncatedDiffNotice>
                ) : null}
                {files.length === 0 ? null : (
                    <GitDiffFilterField
                        query={filterQuery.query}
                        onChange={filterQuery.setQuery}
                        filter={filter}
                        shownCount={shownFiles.length}
                        totalCount={files.length}
                    />
                )}
                <GitDiffList
                    files={files}
                    collapsed={collapsed}
                    filter={filter}
                    scope={scope}
                />
            </div>
        </>
    );
}

/**
 * Heads the changes of a range `A..B` with both of its ends instead of a commit message. The
 * diff is the sum of every commit after A up to B, so B's message alone would only explain
 * the last of them. Each end links to that commit's own changes, and there is no stepper,
 * since a range has no single neighbouring commit.
 *
 * A symmetric range `A...B` is a merge preview: A compared with what merging B into it now
 * would produce, so work A already has under other commit ids, such as a squash, cancels out.
 * Its title names both refs to say whose work is shown, it offers pickers for both sides,
 * since it is a comparison of branches rather than a run of commits, and it still names the
 * merge base, linking to the history-style diff from there. When the agent could not merge
 * and fell back to that diff, a note says so, because squashed work then shows up again.
 *
 * When B is the working tree, the diff is what committing everything and merging it would
 * bring, so the header says so, names HEAD as the commit the working tree is on, and links to
 * the same comparison of commits only.
 */
function CommitRangeHeader(props: {
    agent: Agent;
    path: string;
    /** The range as browsed, whose ref names title a symmetric comparison. */
    rev: string;
    diff: GitCommitDiffResponse;
    range: GitCommitRange;
    now: number;
}) {
    const sides = revisionRange(props.rev);
    const base = props.range.base;
    const into = displayRevision(sides?.base || "HEAD");
    const worktree = isWorktreeRange(props.rev);

    const title = worktree
        ? `What your working tree adds to ${into}`
        : props.range.merge_base && sides !== null
          ? `What ${displayRevision(sides.head || "HEAD")} adds to ${into}`
          : "Changes of a commit range";

    // The history diff starts at the merge base and keeps the working tree as its newer side,
    // so it still includes the uncommitted changes the comparison is about.
    const historyEnd = worktree ? WORKTREE_REVISION : props.diff.commit.id;

    return (
        <header className="grid gap-2 border-b border-slate-800 px-4 py-3 @xl:px-5 @xl:py-4">
            <h2 className="text-base font-semibold leading-snug text-slate-50">
                {title}
            </h2>
            {props.range.merge_base ? (
                <p className="text-xs text-slate-400">
                    {props.range.merge_preview
                        ? worktree
                            ? `As if everything were committed and merged into ${into} now, uncommitted and untracked files included.`
                            : `As if merged into ${into} now.`
                        : "Changes since the merge base. The merge preview was not available, so work that already reached the other side under other commits may show again."}{" "}
                    <DefaultRemoteFreshness
                        agent={props.agent}
                        path={props.path}
                        rev={props.rev}
                        now={props.now}
                    />
                </p>
            ) : null}
            {props.range.merge_base ? (
                <GitComparePicker
                    agent={props.agent}
                    path={props.path}
                    repositoryRoot={props.diff.repository_root}
                    rev={props.rev}
                />
            ) : null}
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-1.5 text-xs">
                <dt className="font-medium text-slate-400">
                    {props.range.merge_base ? "Merge base" : "From"}
                </dt>
                <dd className="flex min-w-0 items-center gap-2">
                    {base === null ? (
                        <span className="text-slate-300">
                            Before the first commit
                        </span>
                    ) : (
                        <CommitRangeEnd
                            agent={props.agent}
                            path={props.path}
                            commit={base}
                            now={props.now}
                        />
                    )}
                    {props.range.merge_base && base !== null ? (
                        <Tooltip content="Show every change since the merge base, including work the other side already has">
                            <Link
                                {...browserRoute(props.agent, props.path)}
                                search={{
                                    view: "git",
                                    rev: `${base.id}..${historyEnd}`,
                                }}
                                className="shrink-0 text-blue-300 hover:underline"
                            >
                                History diff
                            </Link>
                        </Tooltip>
                    ) : null}
                </dd>
                <dt className="font-medium text-slate-400">To</dt>
                <dd className="flex min-w-0 items-center gap-2">
                    {worktree ? (
                        <span className="shrink-0 text-slate-300">
                            Working tree on
                        </span>
                    ) : null}
                    <CommitRangeEnd
                        agent={props.agent}
                        path={props.path}
                        commit={props.diff.commit}
                        now={props.now}
                    />
                    {worktree ? (
                        <Tooltip content="Compare only what is committed, leaving out uncommitted and untracked files">
                            <Link
                                {...browserRoute(props.agent, props.path)}
                                search={{
                                    view: "git",
                                    rev: commitsOnlyRevision(props.rev),
                                }}
                                className="shrink-0 text-blue-300 hover:underline"
                            >
                                Commits only
                            </Link>
                        </Tooltip>
                    ) : null}
                </dd>
            </dl>
            <CommitNotes
                agent={props.agent}
                path={props.path}
                diff={props.diff}
            />
        </header>
    );
}

/**
 * Says when the default remote branch was last fetched while a symmetric range compares the
 * checkout or its working tree with it, because the comparison is only as fresh as that
 * fetch. Other ranges name local refs and say nothing.
 */
function DefaultRemoteFreshness(props: {
    agent: Agent;
    path: string;
    rev: string;
    now: number;
}) {
    const context = useQuery(
        gitContextQueryOptions(props.agent, props.path),
    ).data;

    const branch =
        context?.status === "inside_worktree"
            ? context.default_remote_branch
            : null;

    const range = revisionRange(props.rev);

    // Both the working tree and the commits-only comparison are measured against it.
    if (
        branch === null ||
        branch.fetched_at === null ||
        range?.separator !== "..." ||
        range.base !== branch.full_name
    ) {
        return null;
    }

    return (
        <span>
            {displayRevision(branch.full_name)} fetched{" "}
            <CommitAge authoredAt={branch.fetched_at} now={props.now} />.
        </span>
    );
}

/** One end of a range: its id, linking to the commit's own changes, then its summary. */
function CommitRangeEnd(props: {
    agent: Agent;
    path: string;
    commit: GitCommitSummary;
    now: number;
}) {
    const commit = props.commit;

    return (
        <span className="flex min-w-0 items-center gap-1.5">
            <CopyableGitRef
                kind="commit"
                value={commit.id}
                className="shrink-0 align-middle"
            >
                <Link
                    {...browserRoute(props.agent, props.path)}
                    search={{ view: "git", rev: commit.id }}
                    aria-label={`Changes of commit ${shortCommitId(commit.id)}`}
                    className="font-mono text-blue-300 hover:underline"
                >
                    {shortCommitId(commit.id)}
                </Link>
            </CopyableGitRef>
            <span
                className="min-w-0 truncate text-slate-200"
                title={commit.summary}
            >
                {commit.summary || "(no message)"}
            </span>
            <span className="shrink-0 text-slate-500 @max-xl:hidden">
                <CommitAge authoredAt={commit.authored_at} now={props.now} />
            </span>
        </span>
    );
}

/**
 * Heads a single commit's changes: its message, who made it and when, and a way to step to
 * the neighbouring commits in the browsed path's history.
 */
function CommitHeader(props: {
    agent: Agent;
    path: string;
    commitId: string;
    diff: GitCommitDiffResponse;
    now: number;
}) {
    const diff = props.diff;
    const commit = diff.commit;
    const now = props.now;

    return (
        <header className="grid gap-3 border-b border-slate-800 px-4 py-3 @xl:px-5 @xl:py-4">
            <div className="min-w-0">
                {/* Names in a commit message are often worth looking up in the repository. */}
                <SelectionSearch>
                    <h2 className="break-words text-base font-semibold leading-snug text-slate-50">
                        {commit.summary || "(no message)"}
                    </h2>
                    {/* The body keeps its own line breaks, since commit messages are wrapped by hand. */}
                    {diff.body ? (
                        <p className="mt-1.5 whitespace-pre-wrap break-words text-xs leading-relaxed text-slate-300">
                            {diff.body}
                        </p>
                    ) : null}
                </SelectionSearch>
                <p className="mt-1.5 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-slate-400">
                    <AuthorAvatar name={commit.author_name} size="xs" />
                    <span
                        className="font-medium text-slate-200"
                        title={commit.author_email}
                    >
                        {commit.author_name}
                    </span>
                    <span>
                        <span className="hidden @xl:inline">committed </span>
                        <CommitAge authoredAt={commit.authored_at} now={now} />
                    </span>
                    {/* The dot wraps with the id, so no line ends in a dangling separator. */}
                    <span className="whitespace-nowrap">
                        <span aria-hidden="true" className="text-slate-600">
                            ·{" "}
                        </span>
                        <CopyableGitRef
                            kind="commit"
                            value={commit.id}
                            className="align-middle"
                        >
                            <code
                                aria-label="Commit id"
                                title={commit.id}
                                className="font-mono text-slate-300"
                            >
                                {shortCommitId(commit.id)}
                            </code>
                        </CopyableGitRef>
                    </span>
                </p>
                <CommitNotes
                    agent={props.agent}
                    path={props.path}
                    diff={diff}
                />
            </div>
            <CommitStepper
                agent={props.agent}
                path={props.path}
                commitId={props.commitId}
            />
        </header>
    );
}

/**
 * The facts about a commit that only some commits have: that it is the root, a merge
 * compared with one of its parents, or that the view leaves out changes outside the
 * browsed path. They read as small print under the header instead of crowding its line.
 */
function CommitNotes(props: {
    agent: Agent;
    path: string;
    diff: GitCommitDiffResponse;
}) {
    const diff = props.diff;
    const parentId = diff.parent_id;
    // A range is compared with its start, whatever the parents of its newest commit are.
    const isRange = diff.range !== null;
    const isRoot = parentId === null && !isRange;
    const isMerge = diff.commit.parent_ids.length > 1 && !isRange;
    const isScoped = diff.repository_relative_path !== "";

    if (!isRoot && !isMerge && !isScoped) {
        return null;
    }

    return (
        <ul className="mt-1.5 grid gap-0.5 text-xs text-slate-500">
            {isRoot ? (
                <li>Root commit: every file was added.</li>
            ) : isMerge && parentId !== null ? (
                // The stepper follows the path's history, so the compared parent gets its own link.
                <li>
                    Merge, compared with first parent{" "}
                    <CopyableGitRef
                        kind="commit"
                        value={parentId}
                        className="align-middle"
                    >
                        <Link
                            {...browserRoute(props.agent, props.path)}
                            search={{ view: "git", rev: parentId }}
                            className="font-mono text-blue-300 hover:underline"
                        >
                            {shortCommitId(parentId)}
                        </Link>
                    </CopyableGitRef>
                </li>
            ) : null}
            {isScoped ? (
                <li>
                    Only changes to{" "}
                    <code className="break-all font-mono text-slate-300">
                        {diff.repository_relative_path}
                    </code>
                </li>
            ) : null}
        </ul>
    );
}
