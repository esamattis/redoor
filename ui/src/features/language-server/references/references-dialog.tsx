import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { getRouteApi, useRouterState } from "@tanstack/react-router";
import { FolderOpen, X } from "lucide-react";

import type { ContentGrepMatch } from "#bindings/ContentGrepMatch";
import type { Agent } from "#ui/api/api-client.ts";
import { Button } from "#ui/components/button.tsx";
import { Dialog } from "#ui/components/dialog.tsx";
import { IconButton } from "#ui/components/icon-button.tsx";
import { SearchField } from "#ui/features/search/search-controls.tsx";
import {
    ContentResult,
    SearchResultFrame,
} from "#ui/features/search/search-results.tsx";
import { useRestoredResults } from "#ui/features/search/use-restored-results.ts";
import type { ResultTarget } from "#ui/features/search/use-restored-results.ts";
import { historyEntryKey } from "#ui/state/history-entry-state.ts";
import { ROWS_PER_PAGE } from "./reference-searches.ts";
import type { ReferenceSearch } from "./reference-searches.ts";
import { missingCodeRequest, referenceRows } from "./references.ts";
import type { FoundReference, ReferenceRow } from "./references.ts";
import { lineExcerptsQueryOptions } from "#ui/features/search/search-queries.ts";
import { shortcutPriority, useShortcut } from "#ui/utils/shortcuts.ts";
import { getOpenFileKey } from "#ui/features/editor/open-files/open-file-list.ts";
import { isPlainKey, isTypingTarget } from "#ui/utils/keyboard.ts";
import { useArrayKeyboardFocus } from "#ui/utils/use-array-keyboard-focus.ts";
import { useTextFilter } from "#ui/utils/use-text-filter.ts";

const rootRouteApi = getRouteApi("__root__");

/** Stand for lists that are not there yet, with one identity so nothing is computed again. */
const NO_REFERENCES: FoundReference[] = [];
const NO_CODE: ContentGrepMatch[] = [];

/** How far reading the code from the device got. */
type CodeState = "loading" | "failed" | "incomplete" | "loaded";

/**
 * Shows the reference search of the history entry on screen. The resolved entry decides, since
 * the live one changes as soon as a navigation starts: the list would vanish before the opened
 * file is there, and another entry's list would show over the page being left.
 */
export function ReferencesDialog(props: { agent: Agent }) {
    const { referenceSearches } = rootRouteApi.useRouteContext();

    const entry = useRouterState({
        select: (state) =>
            historyEntryKey(state.resolvedLocation ?? state.location),
    });

    const search = React.useSyncExternalStore(referenceSearches.subscribe, () =>
        referenceSearches.get(entry),
    );

    // Another search must not inherit the focus and scroll handling of the previous one.
    return search?.agentId === props.agent.id ? (
        <OpenReferencesDialog
            key={search.id}
            agent={props.agent}
            entry={entry}
            search={search}
        />
    ) : null;
}

/**
 * Reads the code that did not come with the references, or takes the code kept with the search
 * so that Back shows the same rows at once and without asking the device.
 */
function useReferenceCode(agent: Agent, search: ReferenceSearch) {
    const references =
        search.status.type === "found"
            ? search.status.references
            : NO_REFERENCES;

    const request = React.useMemo(
        () => missingCodeRequest(references),
        [references],
    );

    const query = useQuery({
        ...lineExcerptsQueryOptions(agent, search.id, request),
        initialData: search.code,
    });

    let state: CodeState = "loaded";

    if (request.files.length > 0) {
        if (query.fetchStatus !== "idle" || query.isPending) {
            state = "loading";
        } else if (query.isError) {
            state = "failed";
        } else if (query.data?.timed_out !== false || query.data.cancelled) {
            state = "incomplete";
        }
    }

    return { response: query.data, state };
}

/**
 * Puts the keyboard in the editor once the dialog is gone. While the dialog is open the page
 * behind it cannot take focus, so an editor that asked for it when its file was shown got
 * nothing. Returns a function that names the file whose editor should get it.
 */
function useFocusEditorAfterwards(agentId: string) {
    const { editor } = rootRouteApi.useRouteContext();
    const nextFile = React.useRef<string>(null);

    React.useEffect(() => {
        const next = nextFile;

        return () => {
            if (next.current !== null) {
                editor.requestFocus(next.current);
            }
        };
    }, [editor]);

    return React.useCallback(
        (path: string) => {
            nextFile.current = getOpenFileKey({ agentId, path });
        },
        [agentId],
    );
}

/** The dialog of one search, from waiting for the server until a result is opened. */
function OpenReferencesDialog(props: {
    agent: Agent;
    entry: string;
    search: ReferenceSearch;
}) {
    const { agent, entry, search } = props;
    const { languageServers, referenceSearches } =
        rootRouteApi.useRouteContext();
    const inputRef = React.useRef<HTMLInputElement>(null);
    const resultsRef = React.useRef<HTMLDivElement>(null);
    const found = search.status.type === "found" ? search.status : null;
    const server = found?.target ?? null;
    const code = useReferenceCode(agent, search);
    const filter = useTextFilter(search.filter, search.id);
    const focusEditorOf = useFocusEditorAfterwards(agent.id);

    const loadedCode = code.response?.results ?? NO_CODE;

    const rows = React.useMemo(
        () =>
            found === null
                ? []
                : referenceRows(found.references, {
                      projectRoot: found.target.projectRoot,
                      loaded: loadedCode,
                  }),
        [found, loadedCode],
    );

    const matchingRows = React.useMemo(
        () =>
            filter.isActive
                ? rows.filter((row) => filter.matchesLowercase(row.searchText))
                : rows,
        [rows, filter],
    );

    const { takePlace } = useRestoredResults({
        resultsRef,
        place: search.place,
        // The code changes the height of the rows, so the scroll offset has to wait for it.
        isReady: found !== null && code.state !== "loading",
    });

    const getResults = React.useCallback(
        () => [
            ...(resultsRef.current?.querySelectorAll<HTMLElement>("a") ?? []),
        ],
        [],
    );

    useArrayKeyboardFocus(getResults, true, shortcutPriority.modal);

    // The device search replaces the history entry it opens on, which would lose this list.
    useShortcut({
        name: "references-keep-list",
        phase: "bubble",
        priority: shortcutPriority.modal,
        match: (event) =>
            (event.key.toLowerCase() === "k" &&
                (event.ctrlKey || event.metaKey)) ||
            (isPlainKey(event, "s", { allowShift: true }) &&
                !isTypingTarget(event.target)),
        run: () => undefined,
    });

    // Unfinished code is not kept, also when reading it failed midway, so Back reads it again.
    const finishedCode =
        code.response?.cancelled === false ? code.response : undefined;

    const openResult = React.useCallback(
        (target: ResultTarget) => {
            if (server === null || target.position === undefined) {
                return;
            }

            referenceSearches.update(entry, {
                place: takePlace(target),
                code: finishedCode,
            });
            focusEditorOf(target.path);
            languageServers.openLocation(server, {
                path: target.path,
                position: target.position,
            });
        },
        [
            entry,
            finishedCode,
            focusEditorOf,
            languageServers,
            referenceSearches,
            server,
            takePlace,
        ],
    );

    const openInBackground = React.useCallback(
        (target: ResultTarget) => {
            if (server !== null) {
                languageServers.recordOrigin(server, target.path);
            }
        },
        [languageServers, server],
    );

    /** Starts the list from its top, as the place in it belonged to the previous filter. */
    const changeFilter = (next: string) =>
        referenceSearches.update(entry, {
            filter: next,
            drawnRows: ROWS_PER_PAGE,
            place: undefined,
        });

    /** Keeps the keyboard at the end of the drawn rows, as the pressed button may go away. */
    const showMore = () => {
        getResults().at(-1)?.focus({ preventScroll: true });
        referenceSearches.update(entry, {
            drawnRows: search.drawnRows + ROWS_PER_PAGE,
        });
    };

    const hiddenRows = matchingRows.length - search.drawnRows;

    return (
        <Dialog
            isOpen
            title={
                search.symbol === ""
                    ? "References"
                    : `References to ${search.symbol}`
            }
            closeAriaLabel="Close references"
            size="search"
            onClose={() => {
                focusEditorOf(search.path);
                referenceSearches.close(entry);
            }}
        >
            <div className="mt-4 grid grid-cols-[minmax(0,1fr)] gap-3">
                <SearchField
                    inputRef={inputRef}
                    label="Filter references"
                    value={search.filter}
                    placeholder="Filter by code or path, -word hides"
                    disabled={false}
                    className="pr-11 sm:pr-10"
                    onChange={changeFilter}
                >
                    {search.filter === "" ? null : (
                        <IconButton
                            type="button"
                            label="Clear filter"
                            variant="quiet"
                            size="lg"
                            onClick={() => {
                                changeFilter("");
                                inputRef.current?.focus();
                            }}
                        >
                            <X className="h-4 w-4" aria-hidden="true" />
                        </IconButton>
                    )}
                </SearchField>
                {server === null ? null : (
                    <p className="flex min-w-0 items-start gap-2 px-1 text-sm text-slate-400">
                        <FolderOpen
                            className="mt-0.5 h-4 w-4 shrink-0 text-slate-500"
                            aria-hidden="true"
                        />
                        <span className="sr-only">Project folder</span>
                        <span className="min-w-0 font-mono text-xs leading-5 wrap-anywhere">
                            {server.projectRoot}
                        </span>
                    </p>
                )}
                <ReferencesStatus
                    search={search}
                    codeState={code.state}
                    matchingRows={matchingRows}
                    isFiltered={filter.isActive}
                />
                <SearchResultFrame
                    resultsRef={resultsRef}
                    label="References"
                    hasResults={matchingRows.length > 0}
                >
                    {matchingRows.slice(0, search.drawnRows).map((row) => (
                        <ContentResult
                            key={`${row.path}:${String(row.line)}`}
                            path={row.path}
                            line={row.line}
                            uses={row.uses}
                            folder={row.folder}
                            code={row.code}
                            agent={agent}
                            onOpen={openResult}
                            onOpenInBackground={openInBackground}
                        />
                    ))}
                </SearchResultFrame>
                {hiddenRows > 0 ? (
                    <Button
                        type="button"
                        variant="secondary"
                        className="min-h-11 w-full"
                        onClick={showMore}
                    >
                        Show more ({hiddenRows} not shown)
                    </Button>
                ) : null}
            </div>
        </Dialog>
    );
}

/** What reading the code still lacks, for the status line. */
const codeNotices = {
    loading: "Loading code…",
    failed: "The code could not be read.",
    incomplete: "Reading the code did not finish, so some of it is missing.",
    loaded: null,
} satisfies Record<CodeState, string | null>;

/** Writes a count with its noun, such as "1 file" and "2 files". */
function counted(count: number, noun: string) {
    return `${String(count)} ${noun}${count === 1 ? "" : "s"}`;
}

/** Says how the search stands, how much the filter leaves and what may be missing. */
function ReferencesStatus(props: {
    search: ReferenceSearch;
    codeState: CodeState;
    matchingRows: readonly ReferenceRow[];
    isFiltered: boolean;
}) {
    const { status } = props.search;

    if (status.type === "failed") {
        return (
            <p role="alert" className="px-1 text-xs wrap-anywhere text-red-300">
                {status.message}
            </p>
        );
    }

    if (status.type === "searching") {
        return (
            <p role="status" className="px-1 text-xs text-slate-500">
                Finding references…
            </p>
        );
    }

    const kept = status.references.length;
    const files = new Set(props.matchingRows.map((row) => row.path)).size;

    const count =
        kept === 0
            ? "No references found"
            : `${props.isFiltered ? `${String(props.matchingRows.length)} of ` : ""}${counted(kept, "reference")} in ${counted(files, "file")}`;

    const notices = [
        status.total > kept
            ? `Only the first ${String(kept)} of ${String(status.total)} are listed.`
            : null,
        status.omitted > 0
            ? `${counted(status.omitted, "more place")} without a file on the device.`
            : null,
        codeNotices[props.codeState],
        status.hint === null ? null : `${status.hint}.`,
    ].filter((notice) => notice !== null);

    return (
        <p role="status" className="px-1 text-xs text-slate-500">
            {`${count}. ${notices.join(" ")}`.trim()}
        </p>
    );
}
