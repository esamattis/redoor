import * as React from "react";
import { hashKey, useQuery } from "@tanstack/react-query";
import type { QueryKey, UseQueryResult } from "@tanstack/react-query";
import { getRouteApi, Link, useNavigate } from "@tanstack/react-router";
import { FolderOpen } from "lucide-react";

import type { ContentGrepResponse } from "#bindings/ContentGrepResponse";
import type { FileSearchResponse } from "#bindings/FileSearchResponse";
import type { GitContextResponse } from "#bindings/GitContextResponse";
import type { Agent } from "#ui/api/api-client.ts";
import { getImmediateParentPath } from "#ui/utils/path.ts";
import { Dialog } from "#ui/components/dialog.tsx";
import { PathBreadcrumbs } from "#ui/components/path-breadcrumbs.tsx";
import { SearchResultList } from "./search-results.tsx";
import {
    GitRootToggle,
    SearchFilters,
    SearchQueryBar,
} from "./search-controls.tsx";
import { Tooltip } from "#ui/components/tooltip.tsx";
import { resultRoute, useRestoredResults } from "./use-restored-results.ts";
import type { ResultPlace, ResultTarget } from "./use-restored-results.ts";
import {
    contentGrepQueryOptions,
    fileSearchQueryOptions,
} from "./search-queries.ts";
import { gitContextQueryOptions } from "#ui/features/git/git-queries.ts";
import type { ContentGrepParams } from "#ui/api/query-cache.ts";
import type { AgentSearch } from "./agent-search.ts";
import {
    HistoryEntryStore,
    useHistoryEntryState,
} from "#ui/state/history-entry-state.ts";
import { useAgentSearchNavigation } from "./search-navigation.ts";
import { useBrowserLocation } from "#ui/features/files/use-browser-location.ts";
import type { BrowserLocation } from "#ui/features/files/use-browser-location.ts";
import { useUserState } from "#ui/state/user-state.ts";
import { shortcutPriority, useShortcut } from "#ui/utils/shortcuts.ts";
import { isPlainKey } from "#ui/utils/keyboard.ts";
import { cn } from "#ui/utils/cn.ts";
import { useArrayKeyboardFocus } from "#ui/utils/use-array-keyboard-focus.ts";

const agentRoute = getRouteApi("/_app/agents/$deviceName");

/** Reads worktree root from already-loaded browser context so searching never probes git again. */
function gitRootFromContext(gitContext: GitContextResponse | undefined) {
    return gitContext?.status === "inside_worktree"
        ? gitContext.repository_root
        : null;
}

/** Derives the agent-wide search scope from the browsed location, with cwd as fallback. */
function useSearchScope(agent: Agent) {
    const browser = useBrowserLocation();

    // The browser route caches repository discovery under its requested path.
    const gitContextPath = browser?.isConnected ? browser.path : null;

    // Reading the cached context means searching never probes git again.
    const gitRootQuery = useQuery({
        ...gitContextQueryOptions(agent, gitContextPath ?? ""),
        enabled: gitContextPath !== null,
        select: gitRootFromContext,
    });

    return {
        directory: resolveSearchDirectory(agent, browser),
        gitRoot: gitRootQuery.data ?? null,
    };
}

/** Searches the directory on screen, the folder of the open file, or the agent's home. */
function resolveSearchDirectory(
    agent: Agent,
    browser: BrowserLocation | null,
): string | null {
    if (browser?.entry === "directory") {
        return browser.resolvedPath;
    }

    if (browser?.entry === "file" && browser.resolvedPath !== null) {
        return getImmediateParentPath(browser.resolvedPath) ?? "/";
    }

    // A revision page browses a folder of the worktree too, so the reader expects to search
    // there rather than in the agent's home. Search reads the disk, so a folder the commit
    // has but the worktree lacks fails the search instead of showing committed results.
    if (browser?.revision?.entry === "directory") {
        return browser.path;
    }

    if (browser?.revision?.entry === "file") {
        return getImmediateParentPath(browser.path) ?? "/";
    }

    return agent.status === "connected" ? agent.cwd : null;
}

/** Shared ?q= seeds the field; keystrokes stay local so the caret is not reset. */
function useSearchQuery(urlQuery: string | undefined) {
    const [query, setQuery] = React.useState(urlQuery ?? "");
    const [debouncedQuery, setDebouncedQuery] = React.useState(query);

    const [seededFrom, setSeededFrom] = React.useState(urlQuery);

    // Editor search and opened/shared URLs populate the input without controlling it. Seeding
    // while rendering, only when the URL value changes, avoids an effect and a frame that shows
    // the old text.
    if (seededFrom !== urlQuery) {
        setSeededFrom(urlQuery);
        setQuery(urlQuery ?? "");
    }

    React.useEffect(() => {
        const timer = window.setTimeout(() => setDebouncedQuery(query), 200);

        return () => window.clearTimeout(timer);
    }, [query]);

    return { query, setQuery, debouncedQuery };
}

/** Cmd/Ctrl+K stays available in text controls; unmodified s does not intercept typing. */
function useOpenSearchShortcut(isOpen: boolean) {
    const { openSearch } = useAgentSearchNavigation();

    const open = () => {
        void openSearch();
    };

    useShortcut(
        {
            name: "open-search-command-k",
            phase: "bubble",
            priority: shortcutPriority.app,
            match: (event) =>
                event.key.toLowerCase() === "k" &&
                !event.altKey &&
                !event.shiftKey &&
                (event.metaKey || event.ctrlKey),
            run: open,
        },
        !isOpen,
    );

    useShortcut(
        {
            name: "open-search-s",
            phase: "bubble",
            priority: shortcutPriority.app,
            skipTypingTargets: true,
            match: (event) => isPlainKey(event, "s", { allowShift: true }),
            run: open,
        },
        !isOpen,
    );
}

/** The results a search showed, tagged with their mode so each query only takes its own kind. */
type SearchViewResults =
    | { mode: "path"; response: FileSearchResponse }
    | { mode: "content"; response: ContentGrepResponse };

/**
 * Finished results of a search. Back shows them instead of searching again, which could
 * reorder the list under the reader and keep the agent busy for nothing on a large tree.
 */
type KeptSearchResults = {
    /** Hash of the query key the results answer, so another query or option searches again. */
    queryHash: string;
    /** Kept here so the results outlive the query cache dropping results nobody observes. */
    results: SearchViewResults;
};

/** How the reader left a search when they opened a result. */
type SearchView = {
    place: ResultPlace;
    /** Missing when the result was opened before the search finished, so Back searches again. */
    kept: KeptSearchResults | undefined;
};

/**
 * What a history entry remembers of its search. The view sits in an object because the store
 * cannot tell an undefined value from a missing one, and a dismissed view must stay dismissed.
 */
type RestoredSearch = { view?: SearchView };

/** Holds few entries, because content search results with context lines can be large. */
const restoredSearches = new HistoryEntryStore<RestoredSearch>(20);

/**
 * The view to restore on the history entry on screen. The open dialog mounts when it opens and
 * unmounts when it closes, so the entry is the one Back or Forward returned to, and opening a
 * result never carries the view over to the file's entry. A replace that keeps the dialog open,
 * such as writing the typed query into the URL, carries it over to the replacing entry.
 * Changing the search dismisses the view, so the same query typed again later searches.
 */
function useRestoredSearchView(scope: string) {
    const [restored, update] = useHistoryEntryState<RestoredSearch>({
        store: restoredSearches,
        scope,
        initial: () => ({}),
    });

    const view = restored.view;

    return {
        view,
        dismiss: () => {
            if (view !== undefined) {
                update(() => ({}));
            }
        },
        /**
         * Stores the view on the entry on screen. It must run before a navigation replaces
         * the entry, which carries the view over to the replacing one.
         */
        save: (next: SearchView) => update(() => ({ view: next })),
    };
}

/**
 * The results on screen that Back may show again, once their search finished. A previous
 * query's results shown while searching are not this query's, and a list still streaming in,
 * or one whose stream failed, is partial: restoring it would show it as if the search had
 * found nothing more. A search paused while the browser is offline is just as unfinished.
 */
function finishedSearchResults(options: {
    isContentSearch: boolean;
    pathSearch: UseQueryResult<FileSearchResponse>;
    contentSearch: UseQueryResult<ContentGrepResponse>;
    activeQueryKey: QueryKey;
    kept: KeptSearchResults | undefined;
}): KeptSearchResults | undefined {
    const queryHash = hashKey(options.activeQueryKey);

    // Restored results are already on screen, whatever the cache knows about their query.
    if (options.kept?.queryHash === queryHash) {
        return options.kept;
    }

    const { pathSearch, contentSearch } = options;
    const activeSearch = options.isContentSearch ? contentSearch : pathSearch;

    if (
        !activeSearch.isSuccess ||
        activeSearch.isPlaceholderData ||
        activeSearch.fetchStatus !== "idle"
    ) {
        return undefined;
    }

    if (options.isContentSearch) {
        return contentSearch.data
            ? {
                  queryHash,
                  results: { mode: "content", response: contentSearch.data },
              }
            : undefined;
    }

    return pathSearch.data
        ? { queryHash, results: { mode: "path", response: pathSearch.data } }
        : undefined;
}

/**
 * The restored results for a query, if they were kept for that exact query. While they are
 * shown the query is static, so neither its observer nor an invalidation, such as the one
 * every finished upload or edit sends, asks for them again. They are selected over the
 * cache, which may hold newer results of the same search run from another entry.
 */
function restoredSearchOptions<T>(
    response: T | undefined,
    kept: KeptSearchResults | undefined,
    queryKey: QueryKey,
) {
    const matches =
        response !== undefined && kept?.queryHash === hashKey(queryKey);

    return {
        initialData: matches ? response : undefined,
        select: matches ? (cached: T) => response ?? cached : undefined,
        staleTime: matches ? ("static" as const) : 0,
    };
}

/** Runs the search the dialog shows, showing kept results as they were. */
function useSearchQueries(options: {
    agent: Agent;
    directory: string;
    isContentSearch: boolean;
    canSearch: boolean;
    params: ContentGrepParams;
    directoriesOnly: boolean;
    kept: KeptSearchResults | undefined;
}) {
    const kept = options.kept;
    const searchesPaths = options.canSearch && !options.isContentSearch;
    const searchesContent = options.canSearch && options.isContentSearch;

    // Path search keeps its own fields, so a content-only option never searches paths again.
    const pathOptions = fileSearchQueryOptions(
        options.agent,
        options.directory,
        {
            query: searchesPaths ? options.params.query : "",
            timeoutSeconds: options.params.timeoutSeconds,
            includeHidden: options.params.includeHidden,
            respectGitignore: options.params.respectGitignore,
            caseSensitivity: options.params.caseSensitivity,
            directoriesOnly: options.directoriesOnly,
        },
    );

    const contentOptions = contentGrepQueryOptions(
        options.agent,
        options.directory,
        {
            ...options.params,
            query: searchesContent ? options.params.query : "",
        },
    );

    const pathSearch = useQuery({
        ...pathOptions,
        ...restoredSearchOptions(
            kept?.results.mode === "path" ? kept.results.response : undefined,
            kept,
            pathOptions.queryKey,
        ),
        enabled: searchesPaths,
    });

    const contentSearch = useQuery({
        ...contentOptions,
        ...restoredSearchOptions(
            kept?.results.mode === "content"
                ? kept.results.response
                : undefined,
            kept,
            contentOptions.queryKey,
        ),
        enabled: searchesContent,
    });

    return {
        pathSearch,
        contentSearch,
        activeQueryKey: options.isContentSearch
            ? contentOptions.queryKey
            : pathOptions.queryKey,
    };
}

/**
 * Focuses and selects the query once a requested switch to content search has mounted its
 * field, so the reader can type what to find in a picked folder at once. The switch remounts
 * the field, which is why the request waits for the mode instead of acting immediately.
 */
function useQuerySelectionOnContentSearch(isContentSearch: boolean) {
    const inputRef = React.useRef<HTMLInputElement>(null);
    const requested = React.useRef(false);

    React.useEffect(() => {
        if (!isContentSearch || !requested.current) {
            return;
        }

        requested.current = false;
        inputRef.current?.focus();
        inputRef.current?.select();
    }, [isContentSearch]);

    return {
        inputRef,
        request: () => {
            requested.current = true;
        },
    };
}

/** Owns the single route-wide path and content search workflow. */
export function SearchDialog(props: { agent: Agent }) {
    const isOpen = agentRoute.useSearch({
        select: (search) => search.q !== undefined,
    });

    useOpenSearchShortcut(isOpen);

    // Mounting the dialog only while open binds its restored view to the entry it opened on.
    return isOpen ? <OpenSearchDialog agent={props.agent} /> : null;
}

/** The search dialog while the URL has it open. */
function OpenSearchDialog(props: { agent: Agent }) {
    const search = agentRoute.useSearch();
    const navigate = useNavigate();
    const { updateSearch } = useAgentSearchNavigation();
    const { directory, gitRoot } = useSearchScope(props.agent);
    const [userState, setUserState] = useUserState();
    const isContentSearch = search.mode === "content";
    const { query, setQuery, debouncedQuery } = useSearchQuery(search.q);

    const timeoutSeconds =
        search.timeout ?? userState.recursiveSearchTimeoutSeconds;

    const includeHidden =
        search.hidden ?? userState.recursiveSearchIncludeHidden;

    const respectGitignore =
        search.gitignore ?? userState.recursiveSearchRespectGitignore;

    const regex = search.regex ?? false;
    const directoriesOnly = search.dirs ?? false;
    const contextSize = search.context ?? 2;
    const caseSensitivity = search.case ?? "smart";
    const chosenDirectory = search.dir ?? null;

    // A folder the reader picked wins over the Git root, which wins over the browsed folder.
    const searchFromGitRoot =
        chosenDirectory === null &&
        gitRoot !== null &&
        (search.gitroot ?? false);

    const searchDirectory =
        chosenDirectory ?? (searchFromGitRoot ? gitRoot : directory);

    const resultsRef = React.useRef<HTMLDivElement>(null);

    // Phones fold the filters away so the results keep room above the on-screen keyboard.
    // Plain state is enough: the dialog remounts on Back, and folded is the right default.
    const [showsOptions, setShowsOptions] = React.useState(false);
    const optionsId = React.useId();

    const queryFocus = useQuerySelectionOnContentSearch(isContentSearch);

    const canSearch =
        props.agent.status === "connected" &&
        searchDirectory !== null &&
        debouncedQuery.trim() !== "";

    const getResults = React.useCallback(
        () =>
            resultsRef.current
                ? [...resultsRef.current.querySelectorAll<HTMLElement>("a")]
                : [],
        [],
    );

    const restored = useRestoredSearchView(props.agent.id);

    const { pathSearch, contentSearch, activeQueryKey } = useSearchQueries({
        agent: props.agent,
        directory: searchDirectory ?? "",
        isContentSearch,
        canSearch,
        params: {
            query: debouncedQuery,
            timeoutSeconds,
            includeHidden,
            respectGitignore,
            regex,
            contextSize,
            caseSensitivity,
        },
        directoriesOnly,
        kept: restored.view?.kept,
    });

    const finished = finishedSearchResults({
        isContentSearch,
        pathSearch,
        contentSearch,
        activeQueryKey,
        kept: restored.view?.kept,
    });

    const { takePlace } = useRestoredResults({
        resultsRef,
        place: restored.view?.place,
        // Until the debounced query catches up, the results still answer the previous one.
        isReady: finished !== undefined && query === debouncedQuery,
    });

    useArrayKeyboardFocus(getResults, true, shortcutPriority.modal);

    /**
     * Snapshots the typed query onto this history entry, and the place in the results with
     * the results themselves if they are complete, so Back can restore the search as the
     * reader left it.
     */
    const openSelectedResult = async (target: ResultTarget) => {
        restored.save({ place: takePlace(target), kept: finished });

        if (query !== (search.q ?? "")) {
            await updateSearch({ q: query });
        }

        await navigate({
            ...resultRoute(props.agent, target),
        });
    };

    /** A change the reader makes searches again, even if it leads back to the same query. */
    const changeSearch = (changes: AgentSearch, replace?: boolean) => {
        restored.dismiss();

        return updateSearch(changes, replace);
    };

    const close = () =>
        void updateSearch({
            q: undefined,
            mode: undefined,
            timeout: undefined,
            hidden: undefined,
            gitignore: undefined,
            regex: undefined,
            context: undefined,
            gitroot: undefined,
            dir: undefined,
            dirs: undefined,
            case: undefined,
        });

    /** Replaces the search scope with a folder the reader chose, keeping the query. */
    const searchInFolder = (folder: string) =>
        void changeSearch({ dir: folder, gitroot: undefined });

    /**
     * A folder picked from path results is where the reader wants to look inside files next.
     * The new entry lets Back return to the folder list.
     */
    const searchContentsOfFolder = (folder: string) => {
        queryFocus.request();
        void changeSearch(
            { dir: folder, gitroot: undefined, mode: "content" },
            false,
        );
    };

    /** Persists common traversal defaults while keeping the current URL shareable. */
    const updateOption = (
        changes: AgentSearch,
        preferenceChanges: Partial<typeof userState>,
    ) => {
        setUserState((current) => ({ ...current, ...preferenceChanges }));
        void changeSearch(changes);
    };

    return (
        <Dialog
            isOpen
            title="Search device"
            description={
                searchDirectory
                    ? undefined
                    : "Search is unavailable while this device is disconnected."
            }
            closeAriaLabel="Close search"
            size="search"
            onClose={close}
        >
            <div className="mt-4 grid gap-3">
                <SearchQueryBar
                    query={query}
                    isContentSearch={isContentSearch}
                    regex={regex}
                    caseSensitivity={caseSensitivity}
                    disabled={directory === null}
                    queryInputRef={queryFocus.inputRef}
                    optionsId={optionsId}
                    showsOptions={showsOptions}
                    onShowOptionsChange={setShowsOptions}
                    onModeChange={(checked) =>
                        void changeSearch(
                            { mode: checked ? "content" : undefined },
                            false,
                        )
                    }
                    onQueryChange={(next) => {
                        restored.dismiss();
                        setQuery(next);
                    }}
                    onUpdate={changeSearch}
                />
                {/* Where and how to search share one quiet panel, so the query stays the focus. */}
                <div className="grid divide-y divide-slate-800 rounded-lg border border-slate-800 bg-slate-900/40">
                    {searchDirectory ? (
                        <SearchScope
                            agent={props.agent}
                            directory={searchDirectory}
                            gitRoot={gitRoot}
                            searchFromGitRoot={searchFromGitRoot}
                            onDismissRestoredView={restored.dismiss}
                            onChange={searchInFolder}
                            onUpdate={changeSearch}
                        />
                    ) : null}
                    <SearchFilters
                        id={optionsId}
                        className={cn(!showsOptions && "max-sm:hidden")}
                        isContentSearch={isContentSearch}
                        timeoutSeconds={timeoutSeconds}
                        includeHidden={includeHidden}
                        respectGitignore={respectGitignore}
                        directoriesOnly={directoriesOnly}
                        contextSize={contextSize}
                        onUpdate={changeSearch}
                        onUpdateOption={updateOption}
                    />
                </div>
                <SearchStatus
                    isContentSearch={isContentSearch}
                    query={query}
                    debouncedQuery={debouncedQuery}
                    pathSearch={pathSearch}
                    contentSearch={contentSearch}
                />
                <SearchResultList
                    agent={props.agent}
                    resultsRef={resultsRef}
                    isContentSearch={isContentSearch}
                    pathResults={pathSearch.data?.results}
                    contentResults={contentSearch.data?.results}
                    onOpen={(target) => {
                        void openSelectedResult(target);
                    }}
                    onSearchInFolder={searchContentsOfFolder}
                />
            </div>
        </Dialog>
    );
}

/**
 * Shows the folder being searched as breadcrumbs, so the reader can widen the search to an
 * ancestor or type another folder without leaving the dialog. Segments are links that keep
 * the rest of the search, so a modified click opens the same search in a new tab.
 */
function SearchScope(props: {
    agent: Agent;
    directory: string;
    gitRoot: string | null;
    searchFromGitRoot: boolean;
    /** A changed scope must search again instead of showing a restored result list. */
    onDismissRestoredView: () => void;
    onChange: (directory: string) => void;
    onUpdate: (changes: AgentSearch) => Promise<void>;
}) {
    return (
        <div className="flex min-w-0 items-center gap-2 px-3 py-1.5 text-sm text-slate-400">
            <FolderOpen
                className="h-4 w-4 shrink-0 text-slate-500"
                aria-hidden="true"
            />
            {/* Phones need the width for the path; the folder icon still marks the row. */}
            <span className="sr-only shrink-0 text-xs sm:not-sr-only">
                Search in{" "}
            </span>
            <PathBreadcrumbs
                // A changed scope closes an open editor.
                key={props.directory}
                path={props.directory}
                home={props.agent.cwd}
                repositoryRoot={props.gitRoot}
                labels={{
                    navigation: "Search folder",
                    input: "Search folder path",
                    submit: "Search in this folder",
                    copy: "Copy search folder path",
                    edit: "Edit search folder",
                }}
                renderLink={(link) => (
                    <Link
                        to="."
                        hash
                        replace
                        search={(previous) => ({
                            ...previous,
                            dir: link.path,
                            gitroot: undefined,
                        })}
                        aria-label={`Search in ${link.path}`}
                        className={link.className}
                        onClick={props.onDismissRestoredView}
                    >
                        {link.children}
                    </Link>
                )}
                onSubmitPath={props.onChange}
            />
            {props.gitRoot ? (
                <GitRootToggle
                    pressed={props.searchFromGitRoot}
                    onUpdate={props.onUpdate}
                />
            ) : null}
        </div>
    );
}

/** Announces progress and mode-specific bounded-result conditions. */
function SearchStatus(props: {
    isContentSearch: boolean;
    query: string;
    debouncedQuery: string;
    pathSearch: UseQueryResult<FileSearchResponse>;
    contentSearch: UseQueryResult<ContentGrepResponse>;
}) {
    const activeSearch = props.isContentSearch
        ? props.contentSearch
        : props.pathSearch;

    if (props.query.trim() === "") {
        return (
            <p role="status" className="px-1 text-xs text-slate-500">
                {props.isContentSearch
                    ? "Enter text to search file contents."
                    : "Enter text to search file paths."}
            </p>
        );
    }

    if (props.query !== props.debouncedQuery || activeSearch.isFetching) {
        // Results stream in while the device searches, so the count tells the reader the
        // list is still growing. It stays out of the live region, which would otherwise
        // announce every batch.
        const found =
            props.query === props.debouncedQuery &&
            activeSearch.data !== undefined &&
            !activeSearch.isPlaceholderData
                ? activeSearch.data.results.length
                : null;

        return (
            <p role="status" className="px-1 text-xs text-slate-500">
                Searching…
                {found === null ? null : (
                    <span aria-hidden="true"> {found} found</span>
                )}
            </p>
        );
    }

    if (activeSearch.isError) {
        return (
            <p role="alert" className="px-1 text-xs text-red-300">
                {props.isContentSearch
                    ? "Content search failed."
                    : "Path search failed."}
            </p>
        );
    }

    if (props.isContentSearch) {
        const data = props.contentSearch.data;

        if (!data) return null;

        const notices = [
            data.timed_out ? "Search timed out." : null,
            data.cancelled ? "Search was cancelled." : null,
            data.truncated ? "Results were truncated." : null,
            data.omitted_long_lines > 0
                ? `${data.omitted_long_lines} long lines omitted.`
                : null,
        ].filter((notice): notice is string => notice !== null);

        return (
            <SearchResultSummary
                count={data.results.length}
                durationMs={data.duration_ms}
                notices={notices}
            />
        );
    }

    const data = props.pathSearch.data;

    if (!data) return null;

    return (
        <SearchResultSummary
            count={data.results.length}
            countTooltip="100 is the maximum number of results a search can return."
            durationMs={data.duration_ms}
            notices={data.timed_out ? ["Search timed out."] : []}
        />
    );
}

/**
 * Gives path and content search the same result line, so both tell how long the device spent
 * searching and a slow search is noticed whichever mode found it.
 */
function SearchResultSummary(props: {
    count: number;
    countTooltip?: string;
    durationMs: number;
    notices: string[];
}) {
    const count = <span>{props.count}</span>;

    return (
        <p role="status" className="px-1 text-xs text-slate-500">
            Found{" "}
            {props.countTooltip === undefined ? (
                count
            ) : (
                <Tooltip content={props.countTooltip}>{count}</Tooltip>
            )}{" "}
            {props.count === 1 ? "result" : "results"} in{" "}
            <Tooltip content="Search duration was measured on the device.">
                <span>{props.durationMs}ms</span>
            </Tooltip>
            . {props.notices.join(" ")}
        </p>
    );
}
