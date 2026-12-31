import * as React from "react";
import { Link } from "@tanstack/react-router";
import { File, Folder, FolderSearch } from "lucide-react";

import type { ContentGrepContextLine } from "#bindings/ContentGrepContextLine";
import type { ContentGrepMatch } from "#bindings/ContentGrepMatch";
import type { FileSearchEntry } from "#bindings/FileSearchEntry";
import type { Agent } from "#ui/api/api-client.ts";
import {
    OpenInBackgroundButton,
    useBackgroundOpen,
} from "#ui/features/editor/open-files/open-file-actions.tsx";
import { IconButton } from "#ui/components/icon-button.tsx";
import { resultRoute, resultTargetAttributes } from "./use-restored-results.ts";
import type { ResultTarget } from "./use-restored-results.ts";
import type { LineSpan } from "#ui/features/language-server/references/references.ts";
import { cn } from "#ui/utils/cn.ts";
import { getBaseName, getParentPath } from "#ui/utils/path.ts";

/**
 * One result row: the link fills it and the row's action, opening a file in the background or
 * searching in a folder, stays at its right edge, also while a wide preview scrolls sideways.
 * The button sits beside the link, never inside it, and arrow-key focus only walks the links.
 */
function SearchResultRow(props: {
    agent: Agent;
    target: ResultTarget;
    /** Directories have nothing to open in the editor. */
    canOpenInBackground: boolean;
    /** Hears about a file that is opened in the background, which `onOpen` does not. */
    onOpenInBackground?: (target: ResultTarget) => void;
    /** Narrows the search to a directory result, offered in place of opening in the background. */
    onSearchInFolder?: () => void;
    children: React.ReactNode;
}) {
    const background = useBackgroundOpen(
        props.canOpenInBackground
            ? {
                  agentId: props.agent.id,
                  agentName: props.agent.name,
                  path: props.target.path,
                  name: getBaseName(props.target.path),
              }
            : null,
    );

    return (
        <div className="flex items-start border-b border-slate-800 last:border-b-0">
            {props.children}
            {background === null ? null : (
                <div className="sticky right-0 shrink-0 self-stretch px-2 py-2">
                    <OpenInBackgroundButton
                        target={{
                            ...background,
                            open: (position) => {
                                props.onOpenInBackground?.(props.target);
                                background.open(position);
                            },
                        }}
                        position={props.target.position}
                    />
                </div>
            )}
            {props.onSearchInFolder === undefined ? null : (
                <div className="sticky right-0 shrink-0 self-stretch px-2 py-2">
                    <IconButton
                        type="button"
                        variant="ghost"
                        size="xs"
                        label={`Search in ${props.target.path}`}
                        tooltip="Search in this folder instead"
                        onClick={props.onSearchInFolder}
                    >
                        <FolderSearch className="h-4 w-4" />
                    </IconButton>
                </div>
            )}
        </div>
    );
}

/** Leaves modified clicks on the real href so middle-click and new-tab still work. */
function handleSearchResultClick(
    event: React.MouseEvent<HTMLAnchorElement>,
    openSelectedResult: () => void,
) {
    if (
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
    ) {
        return;
    }

    event.preventDefault();
    openSelectedResult();
}

/** Presents one fuzzy path match with enough context to distinguish duplicate names. */
function PathResult(props: {
    result: FileSearchEntry;
    agent: Agent;
    target: ResultTarget;
    onOpen: (target: ResultTarget) => void;
    onSearchInFolder: () => void;
}) {
    const isDirectory = props.result.type === "directory";
    const ResultIcon = isDirectory ? Folder : File;

    return (
        <SearchResultRow
            agent={props.agent}
            target={props.target}
            canOpenInBackground={!isDirectory}
            onSearchInFolder={isDirectory ? props.onSearchInFolder : undefined}
        >
            <Link
                {...resultRoute(props.agent, props.target)}
                {...resultTargetAttributes(props.target)}
                className="flex min-w-0 flex-1 items-start gap-3 rounded-none px-3 py-2 text-left focus:bg-blue-500/10 focus:outline-none"
                aria-label={`Open path ${props.result.path}`}
                onClick={(event) =>
                    handleSearchResultClick(event, () =>
                        props.onOpen(props.target),
                    )
                }
            >
                <ResultIcon className="mt-0.5 h-5 w-5 shrink-0 text-blue-400" />
                <span className="min-w-0">
                    <span className="block text-sm font-medium text-blue-300 sm:text-base">
                        {props.result.name}
                    </span>
                    <span className="block whitespace-nowrap font-mono text-[11px] font-normal text-slate-500 sm:text-xs">
                        {props.result.path}
                    </span>
                </span>
            </Link>
        </SearchResultRow>
    );
}

/** Marks the given parts of a line, so a result shows what it is about and not only where. */
function markedText(text: string, spans: readonly LineSpan[]) {
    const parts: React.ReactNode[] = [];
    let end = 0;

    for (const span of spans) {
        // A server may report a place twice, and a cut line may lack it.
        const from = Math.max(span.from, end);
        const marked = text.slice(from, Math.max(from, span.to));

        if (marked !== "") {
            parts.push(
                text.slice(end, from),
                <mark
                    key={from}
                    className="rounded-sm bg-amber-400/30 text-inherit"
                >
                    {marked}
                </mark>,
            );
            end = from + marked.length;
        }
    }

    return [...parts, text.slice(end)];
}

/** Draws one line of code beside its number. */
function CodeLine(props: {
    line: ContentGrepContextLine;
    isMatch: boolean;
    marks?: readonly LineSpan[];
}) {
    return (
        <span
            className={cn(
                "grid grid-cols-[3rem_minmax(0,1fr)]",
                props.isMatch
                    ? "bg-blue-500/10 text-slate-200"
                    : "text-slate-500",
            )}
        >
            <span
                className={cn(
                    "pr-3 text-right select-none",
                    props.isMatch && "text-blue-300",
                )}
            >
                {props.line.line_number}
            </span>
            <span className="whitespace-pre">
                {markedText(props.line.line, props.marks ?? [])}
                {props.line.line_truncated ? "…" : ""}
            </span>
        </span>
    );
}

/**
 * Presents a line of a file with its code and exact navigation destination. It is memoized,
 * because typing in a filter renders a list of hundreds of them again.
 */
export const ContentResult = React.memo(function ContentResult(props: {
    path: string;
    line: number;
    /**
     * The parts of the line the result is about, when known, in order. They are marked, and
     * the caret lands on the first.
     */
    uses?: readonly LineSpan[];
    /** The folder as shown, for a list that shows paths relative to a project. */
    folder?: string;
    /** Missing while the code still loads or when it cannot be read. */
    code: ContentGrepMatch | undefined;
    agent: Agent;
    onOpen: (target: ResultTarget) => void;
    onOpenInBackground?: (target: ResultTarget) => void;
}) {
    const { code } = props;
    const firstUse = props.uses?.[0];
    const position = {
        line: props.line,
        column: firstUse === undefined ? undefined : firstUse.from + 1,
    };
    const target: ResultTarget = { path: props.path, position };

    return (
        <SearchResultRow
            agent={props.agent}
            target={target}
            canOpenInBackground
            onOpenInBackground={props.onOpenInBackground}
        >
            <Link
                {...resultRoute(props.agent, target)}
                {...resultTargetAttributes(target)}
                className="block min-w-0 flex-1 rounded-none px-3 py-2 text-left focus:bg-blue-500/10 focus:outline-none"
                aria-label={`Open ${props.path} at line ${props.line}`}
                onClick={(event) =>
                    handleSearchResultClick(event, () => props.onOpen(target))
                }
            >
                {/* The file name leads, so a narrow screen that cuts the row still shows it. */}
                <span className="flex items-baseline gap-2 whitespace-nowrap">
                    <span className="text-sm font-medium text-blue-300">
                        {getBaseName(props.path)}:{props.line}
                    </span>
                    <span className="font-mono text-[11px] text-slate-500 sm:text-xs">
                        {props.folder ?? getParentPath(props.path)}
                    </span>
                </span>
                {code === undefined ? null : (
                    <span className="mt-1 block font-mono text-xs font-normal sm:text-sm">
                        {code.before_context.map((line) => (
                            <CodeLine
                                key={line.line_number}
                                line={line}
                                isMatch={false}
                            />
                        ))}
                        <CodeLine line={code} isMatch marks={props.uses} />
                        {code.after_context.map((line) => (
                            <CodeLine
                                key={line.line_number}
                                line={line}
                                isMatch={false}
                            />
                        ))}
                    </span>
                )}
            </Link>
        </SearchResultRow>
    );
});

/**
 * Frames result rows and scrolls them sideways together, since code lines are often wider than
 * the dialog. Only the result links are anchors, so the dialog's arrow-key focus can walk them
 * through `resultsRef`.
 */
export function SearchResultFrame(props: {
    resultsRef: React.RefObject<HTMLDivElement | null>;
    /** Names the list for assistive technology. */
    label?: string;
    hasResults: boolean;
    children: React.ReactNode;
}) {
    const { resultsRef } = props;

    return (
        <div
            ref={resultsRef}
            aria-label={props.label ?? "Search results"}
            // Without results the list is empty, and a border would draw a stray line under the status.
            className={cn(
                "overflow-x-auto rounded-lg",
                props.hasResults && "border border-slate-800",
            )}
        >
            {/*
             * This shared width makes every row as wide as the widest preview line. Rows clamp their
             * sticky actions to their own right edge, so without it the actions would sit at
             * different places whenever the list scrolls sideways.
             */}
            <div className="flex w-max min-w-full flex-col">
                {props.children}
            </div>
        </div>
    );
}

/** The results of the active search mode. */
export function SearchResultList(props: {
    agent: Agent;
    resultsRef: React.RefObject<HTMLDivElement | null>;
    isContentSearch: boolean;
    pathResults: FileSearchEntry[] | undefined;
    contentResults: ContentGrepMatch[] | undefined;
    onOpen: (target: ResultTarget) => void;
    onSearchInFolder: (path: string) => void;
}) {
    const results = props.isContentSearch
        ? props.contentResults
        : props.pathResults;

    return (
        <SearchResultFrame
            resultsRef={props.resultsRef}
            hasResults={results !== undefined && results.length > 0}
        >
            {props.isContentSearch
                ? props.contentResults?.map((result) => (
                      <ContentResult
                          key={`${result.path}:${result.line_number}:${result.line}`}
                          path={result.path}
                          line={result.line_number}
                          code={result}
                          agent={props.agent}
                          onOpen={props.onOpen}
                      />
                  ))
                : props.pathResults?.map((result) => (
                      <PathResult
                          key={result.path}
                          result={result}
                          agent={props.agent}
                          target={{ path: result.path }}
                          onOpen={props.onOpen}
                          onSearchInFolder={() =>
                              props.onSearchInFolder(result.path)
                          }
                      />
                  ))}
        </SearchResultFrame>
    );
}
