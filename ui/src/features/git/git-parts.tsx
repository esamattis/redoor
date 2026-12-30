import { AlertTriangle } from "lucide-react";
import type { GitChangeState } from "#bindings/GitChangeState";
import type { GitLineChanges } from "#bindings/GitLineChanges";
import type { Agent } from "#ui/api/api-client.ts";
import { browserRoute } from "#ui/state/browser-route.ts";
import { LinkButton } from "#ui/components/link-button.tsx";
import { Tooltip } from "#ui/components/tooltip.tsx";
import { formatModifiedAge } from "#ui/utils/modified-age.ts";
import { cn } from "#ui/utils/cn.ts";
import { shortCommitId } from "#ui/features/git/revision/revisions.ts";

/** Every state a changed file can be listed in, worktree status and commits alike. */
export type GitChangeKind = GitChangeState | "conflicted" | "untracked";

/**
 * The letter `git status --short` uses for each state, so the badges read like the tool
 * people already know, with a color per kind of change.
 */
const changeStyles = {
    unmodified: {
        letter: "·",
        label: "Unmodified",
        className: "border-slate-700 text-slate-500",
    },
    added: {
        letter: "A",
        label: "Added",
        className: "border-emerald-400/40 bg-emerald-400/10 text-emerald-300",
    },
    modified: {
        letter: "M",
        label: "Modified",
        className: "border-amber-400/40 bg-amber-400/10 text-amber-300",
    },
    deleted: {
        letter: "D",
        label: "Deleted",
        className: "border-red-400/40 bg-red-400/10 text-red-300",
    },
    renamed: {
        letter: "R",
        label: "Renamed",
        className: "border-blue-400/40 bg-blue-400/10 text-blue-300",
    },
    copied: {
        letter: "C",
        label: "Copied",
        className: "border-blue-400/40 bg-blue-400/10 text-blue-300",
    },
    type_changed: {
        letter: "T",
        label: "Type changed",
        className: "border-blue-400/40 bg-blue-400/10 text-blue-300",
    },
    conflicted: {
        letter: "U",
        label: "Conflicted",
        className: "border-red-400/60 bg-red-400/20 text-red-200",
    },
    untracked: {
        letter: "?",
        label: "Untracked",
        className: "border-slate-600 bg-slate-800/60 text-slate-300",
    },
} satisfies Record<
    GitChangeKind,
    { letter: string; label: string; className: string }
>;

/** Names a change state in words, for counts and accessible text. */
export function changeLabel(kind: GitChangeKind): string {
    return changeStyles[kind].label;
}

/**
 * A compact status letter for one changed file. The letter is decorative; assistive
 * technology hears the state's name instead.
 */
export function ChangeBadge(props: { kind: GitChangeKind }) {
    const style = changeStyles[props.kind];

    return (
        <span
            title={style.label}
            className={`inline-flex h-5 w-5 shrink-0 items-center justify-center rounded border font-mono text-[11px] font-bold ${style.className}`}
        >
            <span aria-hidden="true">{style.letter}</span>
            <span className="sr-only">{style.label}</span>
        </span>
    );
}

/** Shows when a commit was authored, relative for scanning and exact on hover. */
export function CommitAge(props: { authoredAt: number; now: number }) {
    const date = new Date(props.authoredAt * 1000);

    return (
        <time dateTime={date.toISOString()} title={date.toLocaleString()}>
            {formatModifiedAge(props.authoredAt, props.now)}
        </time>
    );
}

/**
 * A round initial standing in for an author's avatar. Git records no picture, and the hue
 * follows the name so one author's commits are recognisable down a long list.
 */
export function AuthorAvatar(props: {
    name: string;
    /** `xs` fits inside a line of text, such as a commit's byline. */
    size?: "xs" | "sm" | "md";
}) {
    const initial = props.name.trim().charAt(0).toUpperCase() || "?";

    const hues = [
        "bg-blue-400/20 text-blue-300",
        "bg-emerald-400/20 text-emerald-300",
        "bg-amber-400/20 text-amber-300",
        "bg-red-400/20 text-red-300",
    ];

    let hash = 0;

    for (let index = 0; index < props.name.length; index += 1) {
        hash += props.name.charCodeAt(index);
    }

    const size = {
        xs: "h-5 w-5 text-xs",
        sm: "h-7 w-7 text-xs",
        md: "h-9 w-9 text-sm",
    }[props.size ?? "sm"];

    return (
        <span
            aria-hidden="true"
            className={`inline-flex shrink-0 items-center justify-center rounded-full font-semibold ${size} ${hues[hash % hues.length] ?? ""}`}
        >
            {initial}
        </span>
    );
}

/**
 * The short strip that opens every Git panel: a count or title on the left and the panel's
 * own controls on the right. It replaces a second card header under the repository header.
 */
export function GitPanelBar(props: {
    children: React.ReactNode;
    actions?: React.ReactNode;
}) {
    return (
        <div className="flex min-h-12 flex-wrap items-center gap-x-3 gap-y-2 border-b border-slate-800 px-4 py-2 @xl:px-5">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1 text-sm text-slate-300">
                {props.children}
            </div>
            {props.actions === undefined ? null : (
                // Actions wrap so several controls still fit a phone-width bar.
                <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
                    {props.actions}
                </div>
            )}
        </div>
    );
}

/**
 * Says how many lines a change set adds and removes, for the summary bar of a Git panel, so
 * its size shows and not only how many files it touches. Nothing shows when no line changed,
 * such as a set of binary files, because "+0 −0" would only add noise.
 */
export function LineChangeTotals(props: { changes: GitLineChanges }) {
    const added = props.changes.added;
    const removed = props.changes.removed;

    if (added === 0 && removed === 0) {
        return null;
    }

    return (
        <Tooltip
            content={`${added} ${added === 1 ? "line" : "lines"} added and ${removed} removed across the files that could be counted`}
        >
            <span className="inline-flex items-center gap-1.5 font-mono text-xs tabular-nums">
                <span className="text-emerald-400">+{added}</span>
                <span className="text-red-400">−{removed}</span>
            </span>
        </Tooltip>
    );
}

/**
 * Warns that the agent cut a Git view's file list short. The agent's default limit keeps an
 * accidental look at a huge change set from taking long to load, so until the user has opted
 * into the larger limit this offers a "Show all" that raises it through the URL, where it
 * survives a reload and Back but is dropped when another path opens.
 */
export function TruncatedDiffNotice(props: {
    agent: Agent;
    path: string;
    /** Whether the larger limit is already in use, so there is nothing more to opt into. */
    allFiles: boolean;
    children: React.ReactNode;
}) {
    return (
        <div
            role="status"
            className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-amber-400/40 bg-amber-400/10 px-3 py-2 text-sm text-amber-300"
        >
            <p className="flex min-w-0 flex-1 basis-60 items-center gap-2">
                <AlertTriangle
                    className="h-4 w-4 shrink-0"
                    aria-hidden="true"
                />
                <span className="min-w-0">{props.children}</span>
            </p>
            {props.allFiles ? null : (
                <Tooltip content="Load every changed file. A large change set can take a while to load.">
                    <LinkButton
                        {...browserRoute(props.agent, props.path)}
                        search={(previous) => ({ ...previous, allFiles: true })}
                        // Hovering must not start the large request the user has not opted into.
                        preload={false}
                        variant="warning"
                        size="sm"
                    >
                        Show all
                    </LinkButton>
                </Tooltip>
            )}
        </div>
    );
}

/** A short status line for the loading, error and empty states every Git list shares. */
export function ListMessage(props: {
    role: "status" | "alert";
    children: string;
}) {
    return (
        <p
            role={props.role}
            className={cn(
                "px-4 py-10 text-center text-sm @xl:px-5",
                props.role === "alert" ? "text-red-300" : "text-slate-400",
            )}
        >
            {props.children}
        </p>
    );
}

/**
 * Marks an item that comes from Git history rather than the working tree, wherever the
 * selection is listed, so copying it is never mistaken for copying the current file.
 */
export function RevisionBadge(props: { commitId: string }) {
    return (
        <span
            aria-label={`At commit ${shortCommitId(props.commitId)}`}
            title={props.commitId}
            className="ml-1.5 inline-flex shrink-0 items-center rounded border border-amber-600/60 bg-amber-900/30 px-1 font-mono text-xs font-normal text-amber-200"
        >
            @{shortCommitId(props.commitId)}
        </span>
    );
}
