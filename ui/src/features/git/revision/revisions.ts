/** Shortens a commit id the way Git tools display it. */
export function shortCommitId(id: string): string {
    return id.slice(0, 12);
}

/**
 * The pseudo revision the agent reads as the working tree: HEAD plus every staged, unstaged
 * and untracked file that is not ignored, as committing everything would record it. It is
 * only valid as the right side of a range. A ref name cannot contain `:`, so no branch can
 * shadow it.
 */
export const WORKTREE_REVISION = ":worktree";

/** True for a range whose newer side is the working tree rather than a commit. */
export function isWorktreeRange(rev: string): boolean {
    return revisionRange(rev)?.head === WORKTREE_REVISION;
}

/**
 * The same comparison with the working tree swapped for HEAD, so it shows only what is
 * committed. Other revisions are returned unchanged.
 */
export function commitsOnlyRevision(rev: string): string {
    const range = revisionRange(rev);

    return range === null || range.head !== WORKTREE_REVISION
        ? rev
        : `${range.base}${range.separator}HEAD`;
}

/**
 * Splits a revision range `A..B` or `A...B` into its sides and separator, or returns null for
 * a single revision. Ref names cannot contain `..`, so the first one always separates the
 * sides, and a third dot right after it makes the range symmetric (compared with the merge
 * base). An empty side stays empty, which the agent reads as `HEAD` like Git does.
 */
export function revisionRange(
    rev: string,
): { base: string; head: string; separator: ".." | "..." } | null {
    const index = rev.indexOf("..");

    if (index === -1) {
        return null;
    }

    const separator = rev.startsWith("...", index) ? "..." : "..";

    return {
        base: rev.slice(0, index),
        head: rev.slice(index + separator.length),
        separator,
    };
}

/**
 * The revision a commit diff is fetched and cached by. A single revision is pinned to the
 * commit the tree resolved, so a moved branch is a new diff. A range is pinned at its newer
 * end the same way and keeps its start as typed; ranges picked from the history list name
 * both ends by commit id, so their diff never changes.
 */
export function commitDiffRevision(rev: string, commitId: string): string {
    const range = revisionRange(rev);

    if (range === null) {
        return commitId;
    }

    // The working tree has no commit to pin to; it changes with every edit, so its diff is
    // fetched again on every navigation instead.
    return range.head === WORKTREE_REVISION
        ? rev
        : `${range.base}${range.separator}${commitId}`;
}

/**
 * The range the Git view's "vs origin/main" tab opens: what the checkout would bring to the
 * default remote branch if everything in its working tree were committed and merged now.
 * Uncommitted work is included because that is what people are about to push, and a
 * checkout still on origin/main would otherwise have nothing to show. The branch is its full
 * remote-tracking name, so a local branch of the same short name can never stand in for it.
 */
export function defaultRemoteRevision(fullName: string): string {
    return `${fullName}...${WORKTREE_REVISION}`;
}

/**
 * The range that shows a run of consecutive commits as one change: from the parent of the
 * oldest to the newest. The agent reads the parent of a root commit as the empty tree, so a
 * run reaching the first commit still has a start.
 */
export function commitRunRevision(oldestId: string, newestId: string): string {
    return `${oldestId}^..${newestId}`;
}

/**
 * Full commit ids are unreadable in a banner, so they are shortened, also when followed by
 * a parent suffix such as `^`. Branch and tag lists link by full ref name to stay
 * unambiguous, so the ref namespace is dropped the way `git branch -a` shows names; anything
 * else stays as typed, except the working tree, which is named in words. A range shows both
 * of its sides that way.
 */
export function displayRevision(rev: string): string {
    const range = revisionRange(rev);

    if (range !== null) {
        return `${displayRevision(range.base)}${range.separator}${displayRevision(range.head)}`;
    }

    if (rev === WORKTREE_REVISION) {
        return "working tree";
    }

    const commit = /^([0-9a-f]{40,64})([~^].*)?$/i.exec(rev);

    if (commit !== null) {
        return `${shortCommitId(commit[1] ?? "")}${commit[2] ?? ""}`;
    }

    const namespace = ["refs/heads/", "refs/remotes/", "refs/tags/"].find(
        (prefix) => rev.startsWith(prefix),
    );

    return namespace === undefined ? rev : rev.slice(namespace.length);
}

/**
 * Tells what a browsed revision name refers to, so copying it is worded as the branch or tag
 * people would type. Anything else, such as `HEAD~2`, is only known to be some ref.
 */
export function revisionRefKind(rev: string): GitRefKind {
    if (rev.startsWith("refs/heads/") || rev.startsWith("refs/remotes/")) {
        return "branch";
    }

    if (rev.startsWith("refs/tags/")) {
        return "tag";
    }

    return "ref";
}

/** What a Git value names, which decides how it is shortened and how the copy is worded. */
export type GitRefKind = "commit" | "blob" | "branch" | "tag" | "ref";
