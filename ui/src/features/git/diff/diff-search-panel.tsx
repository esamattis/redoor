/*
 * Search across every diff of a list. It replaces find in page for diffs because find in page
 * only sees text that is loaded and rendered, while a diff list keeps files collapsed, folds
 * unchanged lines and fetches worktree patches only when they are opened. The search reads
 * the parsed patches instead, only their changed hunks, expands the file of
 * the match it steps to, and marks
 * matches with the CSS Custom Highlight API, which colours text without changing the DOM, so
 * the rows React renders are never touched.
 */
import React from "react";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { useRouterState } from "@tanstack/react-router";
import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import type { Agent } from "#ui/api/api-client.ts";
import { IconButton } from "#ui/components/icon-button.tsx";
import { InputControl } from "#ui/components/input-control.tsx";
import {
    HistoryEntryStore,
    historyEntryKey,
    useHistoryEntryState,
} from "#ui/state/history-entry-state.ts";
import {
    gitDiffQueryOptions,
    prefetchGitDiffs,
} from "#ui/features/git/git-queries.ts";
import { shortcutPriority } from "#ui/utils/shortcuts.ts";
import {
    commandChords,
    useCommandHints,
    useCommandShortcut,
    withHints,
} from "#ui/state/keybindings.ts";
import { useUserState } from "#ui/state/user-state.ts";
import { parseDiff } from "./diff-parse.ts";
import type { DiffFile } from "./diff-parse.ts";
import { diffMatchKey, findDiffMatches } from "./diff-search.ts";
import type {
    DiffSearchFile,
    DiffSearchMatch,
    DiffSearchResult,
} from "./diff-search.ts";
import {
    formatKeyChord,
    isSameChord,
    isTerminalInputTarget,
} from "#ui/utils/keyboard.ts";
import {
    DiffSearchHighlighter,
    firstMatchOnScreen,
    isAnchoredMatch,
} from "./diff-search-highlighter.ts";
import type { DiffSearchAnchor } from "./diff-search-highlighter.ts";
import type { GitDiffMode } from "#bindings/GitDiffMode";
import type { GitDiffResult } from "#bindings/GitDiffResult";

/**
 * Where the search reads one file's patch. A commit's patches arrive with the commit and a
 * Sync compare has its patch at hand, while a worktree file's patch is fetched on demand
 * into the same query its card uses, so the search and the card share one download.
 */
export type DiffSearchSource =
    | { type: "result"; result: GitDiffResult }
    | { type: "patch"; unifiedDiff: string; fullContext: boolean }
    | { type: "worktree"; agent: Agent; path: string; mode: GitDiffMode };

/** One file of the list as the search sees it. */
export interface DiffSearchListFile {
    path: string;
    source: DiffSearchSource;
    /** Whether its card shows similar lines as one row, which changes the rows' text. */
    mergeModifiedLines: boolean;
}

/**
 * A query the reader asked for, typed or searched from selected text, which steps to a match
 * once it has been searched. A query from selected text names where the selection was, so
 * that occurrence becomes current where it already is on screen, instead of scrolling to
 * another one.
 */
export interface RequestedQuery {
    text: string;
    anchor: DiffSearchAnchor | null;
}

/**
 * What a file holds for the search: a patch to search, nothing to search (an untracked or
 * unchanged file), text that cannot be searched (binary or too large), or a patch still
 * loading.
 */
type SearchablePatch =
    | { state: "patch"; unifiedDiff: string; fullContext: boolean }
    | { state: "none" }
    | { state: "unsearchable" }
    | { state: "loading" };

/** Reads what a Git comparison result offers the search. */
function resultPatch(result: GitDiffResult): SearchablePatch {
    switch (result.type) {
        case "text":
            return {
                state: "patch",
                unifiedDiff: result.unified_diff,
                fullContext: result.full_context,
            };
        case "no_changes":
        case "untracked":
        case "ignored":
            return { state: "none" };
        case "binary":
        case "too_large":
        case "unsupported_entry":
            return { state: "unsearchable" };
    }
}

/**
 * Every card's match count, shared by the search and the cards. It lives outside React state
 * so a change re-renders only the cards whose count changed, not the whole list of expanded
 * patches.
 */
export class DiffSearchStore {
    private counts: ReadonlyMap<string, number> = new Map();
    private readonly listeners = new Set<() => void>();
    private readonly searchRequestListeners = new Set<
        (request: RequestedQuery) => void
    >();

    /** Registers a listener for `useSyncExternalStore`. */
    subscribe = (listener: () => void) => {
        this.listeners.add(listener);

        return () => {
            this.listeners.delete(listener);
        };
    };

    /** How many matches a card holds, so a collapsed card shows it has some. */
    getCount = (path: string) => this.counts.get(path) ?? 0;

    setCounts(counts: ReadonlyMap<string, number>) {
        this.counts = counts;
        this.notify();
    }

    /**
     * Registers the search bar for searches started elsewhere in the list, such as from
     * selected text. A request is an event rather than state, so it is delivered once and
     * never replayed to a bar that mounts later.
     */
    onSearchRequest = (listener: (request: RequestedQuery) => void) => {
        this.searchRequestListeners.add(listener);

        return () => {
            this.searchRequestListeners.delete(listener);
        };
    };

    /** Opens the search bar on a query as if the reader had typed it. */
    requestSearch(request: RequestedQuery) {
        for (const listener of this.searchRequestListeners) {
            listener(request);
        }
    }

    private notify() {
        for (const listener of this.listeners) {
            listener();
        }
    }
}

/** The search store of the list around a card, or null outside a diff list. */
export const DiffSearchStoreContext =
    React.createContext<DiffSearchStore | null>(null);

/** A subscription for cards outside any list, whose counts never change. */
const noSubscription = () => () => {};

/** How many matches the search found in a card. */
export function useDiffSearchMatchCount(path: string): number {
    const store = React.useContext(DiffSearchStoreContext);

    return React.useSyncExternalStore(store?.subscribe ?? noSubscription, () =>
        store === null ? 0 : store.getCount(path),
    );
}

/** The search as the reader left it, kept per history entry. */
type DiffSearchState = {
    open: boolean;
    query: string;
    /** The `diffMatchKey` of the match last stepped to, so stepping goes on from it. */
    currentMatchKey: string | null;
};

const searchStates = new HistoryEntryStore<DiffSearchState>();

/** How long typing must pause before the search runs, so each keystroke stays instant. */
const SEARCH_DELAY_MS = 200;

/** Reads a worktree query's state as what it offers the search. */
function worktreePatch(result: {
    data: { diffs: Array<{ result: GitDiffResult }> } | undefined;
    isError: boolean;
}): SearchablePatch {
    const diffResult = result.data?.diffs[0]?.result;

    if (diffResult !== undefined) {
        return resultPatch(diffResult);
    }

    if (result.isError) {
        return { state: "unsearchable" };
    }

    // A response without the file says it has nothing to compare.
    return result.data === undefined ? { state: "loading" } : { state: "none" };
}

/**
 * Reads the worktree queries' states. It is a module function, so TanStack Query keeps its
 * result and shares it structurally, and the search reruns only when a patch changes.
 */
function combineWorktreePatches(
    results: Array<{
        data: { diffs: Array<{ result: GitDiffResult }> } | undefined;
        isError: boolean;
    }>,
): SearchablePatch[] {
    return results.map(worktreePatch);
}

/**
 * Reads every file's patch, in the order of `files`: the ones at hand directly and the
 * worktree ones from the query cache. The worktree queries are only observed, never fetched
 * here; the search fetches the missing ones in batches when it opens or its input gets focus.
 */
function useSearchablePatches(files: DiffSearchListFile[]): SearchablePatch[] {
    const worktreePatches = useQueries({
        queries: files.flatMap((file) =>
            file.source.type === "worktree"
                ? [
                      {
                          ...gitDiffQueryOptions(
                              file.source.agent,
                              [file.source.path],
                              file.source.mode,
                          ),
                          enabled: false,
                      },
                  ]
                : [],
        ),
        combine: combineWorktreePatches,
    });

    return React.useMemo(() => {
        let worktreeIndex = 0;

        return files.map((file): SearchablePatch => {
            if (file.source.type === "result") {
                return resultPatch(file.source.result);
            }

            if (file.source.type === "patch") {
                return {
                    state: "patch",
                    unifiedDiff: file.source.unifiedDiff,
                    fullContext: file.source.fullContext,
                };
            }

            // The worktree queries are observed in the order of the worktree files.
            const patch = worktreePatches[worktreeIndex];
            worktreeIndex += 1;

            return patch ?? { state: "loading" };
        });
    }, [files, worktreePatches]);
}

/** Fetches the worktree patches not cached yet, so the search can read every file. */
function loadWorktreePatches(
    queryClient: ReturnType<typeof useQueryClient>,
    files: DiffSearchListFile[],
) {
    const groups = new Map<
        string,
        { agent: Agent; mode: GitDiffMode; paths: string[] }
    >();

    for (const file of files) {
        if (file.source.type !== "worktree") {
            continue;
        }

        const key = JSON.stringify([file.source.agent.id, file.source.mode]);
        const group = groups.get(key);

        if (group === undefined) {
            groups.set(key, {
                agent: file.source.agent,
                mode: file.source.mode,
                paths: [file.source.path],
            });
        } else {
            group.paths.push(file.source.path);
        }
    }

    for (const group of groups.values()) {
        prefetchGitDiffs({
            queryClient,
            agent: group.agent,
            files: group.paths,
            mode: group.mode,
        });
    }
}

/** Changes the current match of the history entry the search is shown for. */
type UpdateCurrentMatchKey = (
    change: (previous: string | null) => string | null,
) => void;

/** Counts each card's matches for the badges in their headers. */
function countsByPath(matches: DiffSearchMatch[]): Map<string, number> {
    const counts = new Map<string, number>();

    for (const match of matches) {
        counts.set(match.path, (counts.get(match.path) ?? 0) + 1);
    }

    return counts;
}

/** What the bar says about the search, which is also announced to screen readers. */
function statusText(options: {
    query: string;
    result: DiffSearchResult;
    currentIndex: number;
    loading: number;
}): string {
    const { query, result, currentIndex, loading } = options;
    const total = `${String(result.matches.length)}${result.truncated ? "+" : ""}`;

    if (query === "") {
        return loading > 0 ? `Loading ${String(loading)} diffs` : "";
    }

    if (result.matches.length === 0) {
        return loading > 0 ? `Loading ${String(loading)} diffs` : "No matches";
    }

    if (currentIndex === -1) {
        return result.matches.length === 1 ? "1 match" : `${total} matches`;
    }

    return `${String(currentIndex + 1)} of ${total}`;
}

/** Caches parsed diffs by content and options so typing a query does not re-parse unchanged patches. */
const parsedDiffCache = new Map<string, DiffFile[]>();
const MAX_PARSED_DIFF_CACHE = 200;

/** Parses one unified diff once per `(unifiedDiff, mergeModifiedLines, fullContext)` tuple. */
function parseDiffCached(
    unifiedDiff: string,
    mergeModifiedLines: boolean,
    fullContext: boolean,
): DiffFile[] {
    const key = JSON.stringify([unifiedDiff, mergeModifiedLines, fullContext]);
    const cached = parsedDiffCache.get(key);

    if (cached !== undefined) {
        return cached;
    }

    const diffFiles = parseDiff(unifiedDiff, {
        mergeModifiedLines,
        fullContext,
    });

    if (parsedDiffCache.size >= MAX_PARSED_DIFF_CACHE) {
        const oldestKey = parsedDiffCache.keys().next().value;

        if (oldestKey !== undefined) {
            parsedDiffCache.delete(oldestKey);
        }
    }

    parsedDiffCache.set(key, diffFiles);

    return diffFiles;
}

/**
 * Runs the search: reads every file's patch, waits for typing to pause, parses each patch the
 * way its card does and finds the matches. Files still loading and files that cannot be
 * searched are counted, so the bar can say what the result does not cover yet.
 */
function useDiffSearchResult(files: DiffSearchListFile[], query: string) {
    const patches = useSearchablePatches(files);

    const [searched, setSearched] = React.useState(query);

    React.useEffect(() => {
        const timer = setTimeout(() => setSearched(query), SEARCH_DELAY_MS);

        return () => clearTimeout(timer);
    }, [query]);

    let loading = 0;
    let unsearchable = 0;

    for (const patch of patches) {
        if (patch.state === "loading") {
            loading += 1;
        } else if (patch.state === "unsearchable") {
            unsearchable += 1;
        }
    }

    const result = React.useMemo(() => {
        if (searched === "") {
            return findDiffMatches([], "");
        }

        const searchFiles: DiffSearchFile[] = [];

        files.forEach((file, index) => {
            const patch = patches[index];

            if (patch?.state !== "patch") {
                return;
            }

            // Parsed with the card's own options, so the rows match the ones it renders.
            const diffFiles = parseDiffCached(
                patch.unifiedDiff,
                file.mergeModifiedLines,
                patch.fullContext,
            );

            searchFiles.push({ path: file.path, diffFiles });
        });

        return findDiffMatches(searchFiles, searched);
    }, [searched, files, patches]);

    return { searched, result, loading, unsearchable };
}

/**
 * Steps through the matches: marks every match on the page and the current one through the
 * highlighter, and shares the counts with the cards through the store. Stepping to a match
 * expands its file and scrolls to it once its row renders, unless the reader selected that
 * very match on screen. A current match that back or forward restored is only marked, since
 * the expanded files and the scroll position are restored on their own.
 */
function useDiffSearchNavigation(options: {
    search: ReturnType<typeof useDiffSearchResult>;
    /** The query in the input, which `search` may not have searched yet. */
    query: string;
    currentMatchKey: string | null;
    updateCurrentMatchKey: UpdateCurrentMatchKey;
    store: DiffSearchStore;
    listRef: React.RefObject<HTMLElement | null>;
    expand: (path: string) => void;
    /** The query last typed or requested, which tells it from a restored query. */
    typedQuery: React.RefObject<RequestedQuery | null>;
    /** Counts requests from selected text, which may repeat the query being searched. */
    requestCount: number;
}) {
    const { listRef, typedQuery, updateCurrentMatchKey } = options;
    const { searched, result, loading } = options.search;
    const store = options.store;
    const expand = options.expand;
    const currentKey = options.currentMatchKey;

    const currentIndex =
        currentKey === null
            ? -1
            : result.matches.findIndex(
                  (match) => diffMatchKey(match) === currentKey,
              );

    const currentMatch = result.matches[currentIndex] ?? null;

    // Drop a match that a newer result no longer has, so a later result cannot revive it. A
    // restored match may be missing only because its patch still loads or because the result
    // is still the one of the previous query, so just a complete result can tell.
    const missingKey =
        currentMatch === null && loading === 0 && searched === options.query
            ? currentKey
            : null;

    React.useEffect(() => {
        if (missingKey !== null) {
            // A step made since this render chose another match, which must stay.
            updateCurrentMatchKey((key) => (key === missingKey ? null : key));
        }
    }, [missingKey, updateCurrentMatchKey]);

    const [highlighter, setHighlighter] =
        React.useState<DiffSearchHighlighter | null>(null);

    React.useEffect(() => {
        const root = listRef.current;

        if (root === null) {
            return;
        }

        const created = new DiffSearchHighlighter(root);
        setHighlighter(created);

        return () => {
            created.dispose();
            store.setCounts(new Map());
        };
    }, [listRef, store]);

    React.useEffect(() => {
        highlighter?.setMatches(result.matches);
        store.setCounts(countsByPath(result.matches));
    }, [highlighter, result, store]);

    const goTo = React.useCallback(
        (match: DiffSearchMatch, scroll: boolean) => {
            updateCurrentMatchKey(() => diffMatchKey(match));
            expand(match.path);
            highlighter?.setCurrent(match, scroll);
        },
        [expand, highlighter, updateCurrentMatchKey],
    );

    // Marks a restored match and clears the mark when no match is current. It runs before the
    // jump below, so a new query's first match replaces the old one instead of being cleared
    // with it.
    React.useEffect(() => {
        highlighter?.setCurrent(currentMatch, false);
    }, [currentMatch, highlighter]);

    // A query typed in this bar jumps to its first match on screen once it has one, which may
    // only be after the patches load. A query searched from selected text makes the selected
    // occurrence current without scrolling, since the reader is already looking at it. A query
    // restored by back, also while the bar stays open between commits, does neither, so the
    // restored scroll position stays where the reader left it.
    const jumpPending = React.useRef<RequestedQuery | null>(null);
    const lastSearched = React.useRef(searched);
    const requestCount = options.requestCount;

    const entry = useRouterState({
        select: (state) => historyEntryKey(state.location),
    });

    const lastEntry = React.useRef(entry);

    // A jump still waiting for its search or patches ends when the reader leaves the history
    // entry, so it neither moves the match of the next one nor runs on coming back.
    React.useEffect(() => {
        if (lastEntry.current !== entry) {
            lastEntry.current = entry;
            typedQuery.current = null;
            jumpPending.current = null;
        }
    }, [entry, typedQuery]);

    // Runs on a new request too, since selecting another occurrence of the searched text
    // leaves the query as it is and must still move the current match.
    React.useEffect(() => {
        const typed = typedQuery.current;

        if (searched !== "" && searched === typed?.text) {
            jumpPending.current = typed;
            // Typing jumps once; the same text restored later by back or forward must not.
            typedQuery.current = null;
        } else if (searched !== lastSearched.current) {
            jumpPending.current = null;
        }

        lastSearched.current = searched;
    }, [searched, typedQuery, requestCount]);

    React.useEffect(() => {
        const root = listRef.current;
        const pending = jumpPending.current;

        if (pending === null || root === null || highlighter === null) {
            return;
        }

        const anchor = pending.anchor;

        const index =
            anchor === null
                ? firstMatchOnScreen(root, result.matches)
                : result.matches.findIndex((match) =>
                      isAnchoredMatch(match, anchor),
                  );

        const match = result.matches[index];

        if (match !== undefined) {
            jumpPending.current = null;
            goTo(match, anchor === null);
        } else if (loading === 0) {
            jumpPending.current = null;
        }
    }, [result, loading, goTo, highlighter, listRef, requestCount]);

    /** Steps forwards or backwards, starting from the screen when no match is current yet. */
    const step = (direction: 1 | -1) => {
        const count = result.matches.length;
        const root = listRef.current;

        if (count === 0 || root === null) {
            return;
        }

        const next =
            currentIndex === -1
                ? firstMatchOnScreen(root, result.matches)
                : (currentIndex + direction + count) % count;

        const match = result.matches[next];

        if (match !== undefined) {
            goTo(match, true);
        }
    };

    return { currentIndex, step };
}

/**
 * The open search bar and the search behind it. It mounts only while open, so a closed search
 * observes no queries, parses nothing and leaves no highlights behind.
 */
function DiffSearchBar(props: {
    files: DiffSearchListFile[];
    query: string;
    onQueryChange: (query: string) => void;
    currentMatchKey: string | null;
    updateCurrentMatchKey: UpdateCurrentMatchKey;
    onClose: () => void;
    /** Whether the bar must take focus, such as after Ctrl+F, also when it is open already. */
    focusRequested: boolean;
    /** Ends the focus request, so a bar that back mounts again does not repeat it. */
    onFocused: () => void;
    inputRef: React.RefObject<HTMLInputElement | null>;
    /**
     * The query last typed or requested. The search around the bar owns it, so a query
     * requested while the bar is closed still counts as typed once the bar mounts.
     */
    typedQuery: React.RefObject<RequestedQuery | null>;
    requestCount: number;
    store: DiffSearchStore;
    listRef: React.RefObject<HTMLElement | null>;
    /** Expands a collapsed card, so the match being stepped to can render. */
    expand: (path: string) => void;
}) {
    const { inputRef, typedQuery, listRef, onFocused } = props;
    const queryClient = useQueryClient();
    const search = useDiffSearchResult(props.files, props.query);

    const navigation = useDiffSearchNavigation({
        search,
        query: props.query,
        currentMatchKey: props.currentMatchKey,
        updateCurrentMatchKey: props.updateCurrentMatchKey,
        store: props.store,
        listRef,
        expand: props.expand,
        typedQuery,
        requestCount: props.requestCount,
    });

    // The cache drops patches a while after the reader leaves the list. The current match was
    // found with all of them loaded, so they load again to find it and its place among the
    // others.
    const currentIsIncomplete =
        props.currentMatchKey !== null && search.loading > 0;

    const files = props.files;

    React.useEffect(() => {
        if (currentIsIncomplete) {
            loadWorktreePatches(queryClient, files);
        }
    }, [currentIsIncomplete, queryClient, files]);

    // Only a request focuses the input, so a bar restored by back does not open a phone's
    // keyboard by itself.
    React.useLayoutEffect(() => {
        const input = inputRef.current;

        if (!props.focusRequested || input === null) {
            return;
        }

        input.focus();
        input.select();
        onFocused();
    }, [props.focusRequested, onFocused, inputRef]);

    const status = statusText({
        query: search.searched,
        result: search.result,
        currentIndex: navigation.currentIndex,
        loading: search.loading,
    });

    const hasMatches = search.result.matches.length > 0;
    const unsearchable = search.unsearchable;

    return (
        <div
            role="search"
            aria-label="Search in diffs"
            className="group pointer-events-auto flex w-full max-w-lg flex-col gap-1 rounded-lg border border-slate-700 bg-surface-raised p-2 shadow-lg shadow-black/40"
        >
            <div className="flex items-center gap-1">
                <InputControl
                    ref={inputRef}
                    type="search"
                    aria-label="Search in diffs"
                    placeholder="Search in diffs"
                    value={props.query}
                    codeMode
                    enterKeyHint="search"
                    // Focus is when the reader means to search, so every patch loads then.
                    onFocus={() =>
                        loadWorktreePatches(queryClient, props.files)
                    }
                    onChange={(event) => {
                        typedQuery.current = {
                            text: event.target.value,
                            anchor: null,
                        };
                        props.onQueryChange(event.target.value);
                    }}
                    onKeyDown={(event) => {
                        if (event.key === "Escape") {
                            event.preventDefault();
                            props.onClose();
                        } else if (event.key === "Enter") {
                            event.preventDefault();
                            navigation.step(event.shiftKey ? -1 : 1);
                        }
                    }}
                    className="h-10 min-w-0 flex-1 px-3 py-0 text-sm placeholder:text-slate-500"
                />
                <span
                    role="status"
                    aria-label="Diff search status"
                    className="w-20 shrink-0 text-center text-xs text-slate-400 tabular-nums"
                >
                    {status}
                </span>
                <IconButton
                    type="button"
                    variant="ghost"
                    size="md"
                    label="Previous match"
                    tooltip="Previous match (Shift+Enter)"
                    disabled={!hasMatches}
                    onClick={() => navigation.step(-1)}
                >
                    <ChevronUp className="h-5 w-5" aria-hidden="true" />
                </IconButton>
                <IconButton
                    type="button"
                    variant="ghost"
                    size="md"
                    label="Next match"
                    tooltip="Next match (Enter)"
                    disabled={!hasMatches}
                    onClick={() => navigation.step(1)}
                >
                    <ChevronDown className="h-5 w-5" aria-hidden="true" />
                </IconButton>
                <IconButton
                    type="button"
                    variant="ghost"
                    size="md"
                    label="Close search"
                    tooltip="Close search (Escape)"
                    onClick={props.onClose}
                >
                    <X className="h-5 w-5" aria-hidden="true" />
                </IconButton>
            </div>
            <PageFindTip />
            {/* Files that cannot be searched are named, so no match never means "not looked at". */}
            {unsearchable === 0 ? null : (
                <p className="px-1 text-xs text-slate-500">
                    {unsearchable === 1
                        ? "1 file could not be searched (binary, too large or failed to load)."
                        : `${String(unsearchable)} files could not be searched (binary, too large or failed to load).`}
                </p>
            )}
        </div>
    );
}

/** The browsers' own find in page, which no setting of ours can move. */
const browserFindChord = { key: "f", mod: true };

/**
 * The bar takes the find shortcut, so readers who want the browser's own find in page are told
 * the key still reaches it. It shows only while typing in the bar, where a second press goes to
 * the browser, only with a keyboard at hand, and only if the bar uses the browser's key.
 */
function PageFindTip() {
    const [userState] = useUserState();

    const takesBrowserKey = commandChords(
        userState.keybindings,
        "find.open",
    ).some((chord) => isSameChord(chord, browserFindChord));

    return takesBrowserKey ? (
        <p className="hidden px-1 text-xs text-slate-400 pointer-fine:group-has-[input:focus]:block">
            Press {formatKeyChord(browserFindChord)} again to search the page
        </p>
    ) : null;
}

/**
 * The search of a diff list: a floating button, or the open bar, pinned to the bottom of the
 * screen while the list is in view. The find shortcut opens it, and pressing it again while its
 * input has focus falls through to the browser's own find in page, for text outside the
 * diffs. The query, the current match and whether the bar is open are kept per history entry,
 * so back from a file shows the search as it was.
 */
export function DiffSearch(props: {
    /** The list's identity, such as one commit; the query carries over to the next one. */
    scope: string;
    /** The files the list shows, in page order; ones its filter hides are not searched. */
    files: DiffSearchListFile[];
    store: DiffSearchStore;
    listRef: React.RefObject<HTMLElement | null>;
    expand: (path: string) => void;
}) {
    const [state, update] = useHistoryEntryState<DiffSearchState>({
        store: searchStates,
        scope: props.scope,
        initial: (previous) => ({
            open: previous?.open ?? false,
            query: previous?.query ?? "",
            // The match is a place in one list's patches, so another list starts without one.
            currentMatchKey: null,
        }),
    });

    const openHints = useCommandHints("find.open");
    const inputRef = React.useRef<HTMLInputElement>(null);
    const typedQuery = React.useRef<RequestedQuery | null>(null);
    const [focusRequested, setFocusRequested] = React.useState(false);
    const [requestCount, setRequestCount] = React.useState(0);
    const queryClient = useQueryClient();

    // It writes to the history entry it was created for, so a write that comes late during a
    // navigation cannot land on the next entry.
    const updateCurrentMatchKey: UpdateCurrentMatchKey = React.useCallback(
        (change) =>
            update((previous) => ({
                ...previous,
                currentMatchKey: change(previous.currentMatchKey),
            })),
        [update],
    );

    const focused = React.useCallback(() => setFocusRequested(false), []);

    const open = () => {
        update((previous) => ({ ...previous, open: true }));
        setFocusRequested(true);
        loadWorktreePatches(queryClient, props.files);
    };

    // A search requested from selected text counts as typed, so its selected occurrence
    // becomes current. It leaves focus where it is, because focusing the input would open a
    // phone's keyboard over the diff the reader is looking at, and the bar's buttons step
    // through the matches.
    const searchRequested = React.useEffectEvent((request: RequestedQuery) => {
        typedQuery.current = request;
        setRequestCount((count) => count + 1);
        update((previous) => ({
            ...previous,
            open: true,
            query: request.text,
        }));
        loadWorktreePatches(queryClient, props.files);
    });

    React.useEffect(
        () =>
            props.store.onSearchRequest((request) => searchRequested(request)),
        [props.store],
    );

    useCommandShortcut(
        "find.open",
        {
            phase: "bubble",
            priority: shortcutPriority.view,
            when: (event) =>
                !event.defaultPrevented &&
                !isTerminalInputTarget(event.target) &&
                // Pressed again in the search, the key goes to the browser's find in page.
                event.target !== inputRef.current,
            run: open,
        },
        // A list with nothing to search leaves the key to the browser.
        props.files.length > 0,
    );

    if (props.files.length === 0) {
        return null;
    }

    return (
        // A sticky row at the end of the list pins its content to the bottom of the screen
        // while the list scrolls under it. It keeps its own room below the last card, so at the
        // end of the list it never covers that card's controls.
        <div className="pointer-events-none sticky bottom-3 z-20 mt-3">
            <div className="flex w-full justify-end px-2 @xl:px-0">
                {state.open ? (
                    <DiffSearchBar
                        files={props.files}
                        query={state.query}
                        onQueryChange={(query) =>
                            update((previous) => ({ ...previous, query }))
                        }
                        currentMatchKey={state.currentMatchKey}
                        updateCurrentMatchKey={updateCurrentMatchKey}
                        // Closing ends the stepping, so a reopened bar starts from the screen.
                        onClose={() =>
                            update((previous) => ({
                                ...previous,
                                open: false,
                                currentMatchKey: null,
                            }))
                        }
                        focusRequested={focusRequested}
                        onFocused={focused}
                        inputRef={inputRef}
                        typedQuery={typedQuery}
                        requestCount={requestCount}
                        store={props.store}
                        listRef={props.listRef}
                        expand={props.expand}
                    />
                ) : (
                    <IconButton
                        type="button"
                        variant="outline"
                        size="xl"
                        label="Search in diffs"
                        tooltip={withHints("Search in diffs", openHints)}
                        className="pointer-events-auto h-11 w-11 rounded-full bg-surface-raised shadow-lg shadow-black/40"
                        onClick={open}
                    >
                        <Search className="h-5 w-5" aria-hidden="true" />
                    </IconButton>
                )}
            </div>
        </div>
    );
}
