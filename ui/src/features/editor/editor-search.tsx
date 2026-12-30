import React from "react";
import {
    findNext,
    findPrevious,
    replaceAll,
    replaceNext,
    SearchQuery,
    setSearchQuery,
} from "@codemirror/search";
import type { EditorView } from "@codemirror/view";
import {
    ChevronDown,
    ChevronUp,
    Replace,
    ReplaceAll,
    SlidersHorizontal,
    X,
} from "lucide-react";
import { Checkbox } from "#ui/components/checkbox.tsx";
import { Button } from "#ui/components/button.tsx";
import { InputControl } from "#ui/components/input-control.tsx";
import { Tooltip } from "#ui/components/tooltip.tsx";
import { ToggleButton } from "#ui/components/toggle-button.tsx";
import {
    HistoryEntryStore,
    useHistoryEntryState,
} from "#ui/state/history-entry-state.ts";
import { shortcutPriority, useShortcut } from "#ui/utils/shortcuts.ts";
import { isTerminalInputTarget } from "#ui/utils/keyboard.ts";

export type EditorSearchHandle = {
    open: () => void;
    close: () => boolean;
    findNext: () => boolean;
    findPrevious: () => boolean;
};

/** The find panel as the reader left it, kept per history entry and file. */
type EditorSearchState = {
    open: boolean;
    /** Whether the replacement field and the options are shown; hidden options do not apply. */
    advanced: boolean;
    search: string;
    replace: string;
    caseSensitive: boolean;
    regexp: boolean;
    wholeWord: boolean;
};

/** How the panel of a newly opened file starts. */
const CLOSED_SEARCH: EditorSearchState = {
    open: false,
    advanced: false,
    search: "",
    replace: "",
    caseSensitive: false,
    regexp: false,
    wholeWord: false,
};

/**
 * Lives in memory only, because the text searched for in an encrypted file may be part of its
 * content and must not reach the URL or the browser's storage.
 */
const searchStates = new HistoryEntryStore<EditorSearchState>();

/**
 * Keeps the panel's state with the history entry and the file. The returned function changes
 * the given fields and keeps the rest.
 */
function useEditorSearchState(
    bufferKey: string,
): [EditorSearchState, (fields: Partial<EditorSearchState>) => void] {
    const [state, update] = useHistoryEntryState<EditorSearchState>({
        store: searchStates,
        scope: bufferKey,
        // Another file's search does not follow the reader into this one.
        initial: () => CLOSED_SEARCH,
    });

    const change = React.useCallback(
        (fields: Partial<EditorSearchState>) =>
            update((previous) => ({ ...previous, ...fields })),
        [update],
    );

    return [state, change];
}

/**
 * Focuses the search field and selects its text, once per call of the returned function. Each
 * request is served only once, so a panel that history reopens later does not take focus.
 */
function useFocusOnRequest(
    inputRef: React.RefObject<HTMLInputElement | null>,
    open: boolean,
) {
    const servedRequest = React.useRef(0);
    const [request, setRequest] = React.useState(0);

    React.useLayoutEffect(() => {
        const input = inputRef.current;

        if (!open || input === null || request === servedRequest.current) {
            return;
        }

        servedRequest.current = request;
        input.focus();
        input.select();
    }, [inputRef, open, request]);

    return React.useCallback(() => setRequest((count) => count + 1), []);
}

/**
 * Replaces CodeMirror's unstyled search panel with app-styled find/replace above the editor.
 * Going back or forward to a file brings its panel back as it was left. That marks the matches
 * again but never moves the caret or takes focus, which would open a phone's keyboard.
 */
export function EditorSearch(props: {
    view: EditorView | null;
    /** The shown file's buffer, whose panel this is, since all files share one view. */
    bufferKey: string;
    editable: boolean;
    documentRevision: number;
    handleRef: React.RefObject<EditorSearchHandle | null>;
    captureFindKeys: boolean;
}) {
    const searchInputRef = React.useRef<HTMLInputElement>(null);
    const [state, change] = useEditorSearchState(props.bufferKey);

    const {
        open,
        advanced,
        search,
        replace,
        caseSensitive,
        regexp,
        wholeWord,
    } = state;

    const requestFocus = useFocusOnRequest(searchInputRef, open);

    const query = React.useMemo(
        () =>
            new SearchQuery({
                search,
                replace,
                caseSensitive: advanced && caseSensitive,
                regexp: advanced && regexp,
                wholeWord: advanced && wholeWord,
            }),
        [search, replace, advanced, caseSensitive, regexp, wholeWord],
    );

    const canSearch = query.valid;
    const selection = props.view?.state.selection.main;

    const selectedText =
        selection === undefined
            ? ""
            : (props.view?.state.sliceDoc(selection.from, selection.to) ?? "");

    const canFindNext =
        canSearch ||
        (search === "" && selectedText !== "" && !selectedText.includes("\n"));

    const canReplace = props.editable && advanced && canSearch;

    const matchCount = currentMatchStatus(props.view, query, open);

    const applyQuery = React.useCallback(
        (nextQuery: SearchQuery) => {
            applySearchQuery(props.view, nextQuery);
        },
        [props.view],
    );

    const openSearch = React.useCallback(() => {
        const view = props.view;
        const opened: Partial<EditorSearchState> = { open: true };

        if (view !== null) {
            const selected = view.state.sliceDoc(
                view.state.selection.main.from,
                view.state.selection.main.to,
            );

            if (selected !== "" && !selected.includes("\n")) {
                opened.search = selected;
            }
        }

        change(opened);
        requestFocus();
    }, [change, props.view, requestFocus]);

    const closeSearch = React.useCallback(() => {
        if (!open) {
            return false;
        }

        change({ open: false, advanced: false });
        props.view?.focus();

        return true;
    }, [change, open, props.view]);

    const findNextMatch = React.useCallback(() => {
        const view = props.view;

        if (view === null) {
            return false;
        }

        let nextQuery = query;

        if (search === "") {
            const selection = view.state.selection.main;
            const selected = view.state.sliceDoc(selection.from, selection.to);

            if (selected === "" || selected.includes("\n")) {
                return false;
            }

            nextQuery = new SearchQuery({
                search: selected,
                replace: query.replace,
                caseSensitive: query.caseSensitive,
                regexp: query.regexp,
                wholeWord: query.wholeWord,
            });
            change({ search: selected });
        }

        if (!nextQuery.valid) {
            return false;
        }

        applyQuery(nextQuery);

        return findNext(view);
    }, [applyQuery, change, props.view, query, search]);

    const findPreviousMatch = React.useCallback(() => {
        if (props.view === null || !query.valid) {
            return false;
        }

        applyQuery(query);

        return findPrevious(props.view);
    }, [applyQuery, props.view, query]);

    // Also runs once the view exists and when another file's state is swapped into it, since
    // each file's state carries the query last applied to it.
    React.useEffect(() => {
        if (!open) {
            applySearchQuery(props.view, new SearchQuery({ search: "" }));

            return;
        }

        applySearchQuery(props.view, query);
    }, [open, props.bufferKey, props.view, query]);

    useEditorSearchWindowShortcuts({
        captureFindKeys: props.captureFindKeys,
        openSearch,
        closeSearch,
        findNextMatch,
        findPreviousMatch,
    });

    // The owner drives search from the toolbar through this handle, so it follows the commands.
    React.useImperativeHandle(
        props.handleRef,
        () => ({
            open: openSearch,
            close: closeSearch,
            findNext: findNextMatch,
            findPrevious: findPreviousMatch,
        }),
        [closeSearch, findNextMatch, findPreviousMatch, openSearch],
    );

    if (!open) {
        return null;
    }

    return (
        <div className="shrink-0 p-3">
            <section aria-label="Search & Replace" className="space-y-2">
                <div className="space-y-2">
                    <SearchReplaceFields
                        advanced={advanced}
                        canSearch={canSearch}
                        canFindNext={canFindNext}
                        canReplace={canReplace}
                        editable={props.editable}
                        onAdvancedChange={() => change({ advanced: !advanced })}
                        search={search}
                        replace={replace}
                        searchInputRef={searchInputRef}
                        matchCount={matchCount}
                        queryValid={query.valid}
                        onSearchChange={(text) => change({ search: text })}
                        onReplaceChange={(text) => change({ replace: text })}
                        onFindNext={findNextMatch}
                        onFindPrevious={findPreviousMatch}
                        onReplaceNext={() => {
                            if (props.view === null || !canReplace) {
                                return;
                            }

                            applyQuery(query);
                            replaceNext(props.view);
                        }}
                        onReplaceAll={() => {
                            if (props.view === null || !canReplace) {
                                return;
                            }

                            applyQuery(query);
                            replaceAll(props.view);
                        }}
                        onClose={() => {
                            closeSearch();
                        }}
                    />
                    {advanced && (
                        <SearchOptions
                            caseSensitive={caseSensitive}
                            regexp={regexp}
                            wholeWord={wholeWord}
                            onCaseSensitiveChange={(checked) =>
                                change({ caseSensitive: checked })
                            }
                            onRegexpChange={(checked) =>
                                change({ regexp: checked })
                            }
                            onWholeWordChange={(checked) =>
                                change({ wholeWord: checked })
                            }
                        />
                    )}
                </div>
            </section>
        </div>
    );
}

/**
 * The single owner of the editor-wide find keys, whether or not CodeMirror has focus.
 * The listener runs in the capture phase and consumes the key, so it also beats the editor's
 * own handlers, such as Vim's Ctrl-F paging, and no second binding inside CodeMirror is needed.
 * Markdown preview keeps the editor mounted and hidden, so capture must turn
 * off there or native Cmd/Ctrl+F never reaches the browser.
 */
function useEditorSearchWindowShortcuts(props: {
    captureFindKeys: boolean;
    openSearch: () => void;
    closeSearch: () => boolean;
    findNextMatch: () => boolean;
    findPreviousMatch: () => boolean;
}) {
    /**
     * Leaves the key alone while the editor is hidden, or the terminal or another handler owns
     * it. Capture would also take it from an open dialog, whose Escape has to close the dialog
     * and not the find panel behind it.
     */
    const canClaim = (event: KeyboardEvent) =>
        props.captureFindKeys &&
        !event.defaultPrevented &&
        !isTerminalInputTarget(event.target) &&
        !event.altKey &&
        document.querySelector("dialog[open]") === null;

    const isMod = (event: KeyboardEvent) => event.ctrlKey || event.metaKey;

    useShortcut({
        name: "editor-find",
        phase: "capture",
        priority: shortcutPriority.editor,
        effect: "swallow",
        match: (event) =>
            canClaim(event) && isMod(event) && event.key.toLowerCase() === "f",
        run: props.openSearch,
    });

    useShortcut({
        name: "editor-find-next-previous",
        phase: "capture",
        priority: shortcutPriority.editor,
        effect: "swallow",
        match: (event) =>
            canClaim(event) &&
            ((isMod(event) && event.key.toLowerCase() === "g") ||
                event.key === "F3"),
        run: (event) => {
            if (event.shiftKey) {
                props.findPreviousMatch();
            } else {
                props.findNextMatch();
            }
        },
    });

    // Escape is only claimed when it closes the panel; otherwise Vim still needs it.
    useShortcut({
        name: "editor-find-close",
        phase: "capture",
        priority: shortcutPriority.editor,
        effect: "swallow",
        match: (event) => canClaim(event) && event.key === "Escape",
        run: () => props.closeSearch(),
    });
}

/**
 * Keeps basic navigation on one row and replacement actions next to their input.
 */
function SearchReplaceFields(props: {
    advanced: boolean;
    canSearch: boolean;
    canFindNext: boolean;
    canReplace: boolean;
    editable: boolean;
    onAdvancedChange: () => void;
    search: string;
    replace: string;
    searchInputRef: React.RefObject<HTMLInputElement | null>;
    matchCount: string;
    queryValid: boolean;
    onSearchChange: (value: string) => void;
    onReplaceChange: (value: string) => void;
    onFindNext: () => void;
    onFindPrevious: () => void;
    onReplaceNext: () => void;
    onReplaceAll: () => void;
    onClose: () => void;
}) {
    const { searchInputRef } = props;

    return (
        <div className="space-y-2">
            <div className="flex items-center gap-2">
                <label className="min-w-0 flex-1">
                    <InputControl
                        ref={searchInputRef}
                        type="search"
                        codeMode
                        aria-label="Find in file"
                        placeholder="Find in file"
                        value={props.search}
                        onChange={(event) =>
                            props.onSearchChange(event.target.value)
                        }
                        onKeyDown={(event) => {
                            if (event.key !== "Enter") {
                                return;
                            }

                            event.preventDefault();

                            if (event.shiftKey) {
                                props.onFindPrevious();

                                return;
                            }

                            props.onFindNext();
                        }}
                        className="h-9 w-full bg-slate-900 px-3 py-0 text-sm placeholder:text-slate-500 focus:ring-1 focus:ring-blue-500"
                    />
                </label>
                <SearchActionButton
                    label="Find previous"
                    tooltip="Find previous (Shift+Ctrl+G)"
                    icon={<ChevronUp className="h-4 w-4" aria-hidden="true" />}
                    disabled={!props.canSearch}
                    onClick={props.onFindPrevious}
                />
                <SearchActionButton
                    label="Find next"
                    tooltip="Find next (Ctrl+G)"
                    icon={
                        <ChevronDown className="h-4 w-4" aria-hidden="true" />
                    }
                    disabled={!props.canFindNext}
                    onClick={props.onFindNext}
                />
                <ToggleButton
                    pressed={props.advanced}
                    label="Advanced"
                    tooltip={
                        props.advanced
                            ? "Hide advanced search options"
                            : "Show advanced search options"
                    }
                    onClick={props.onAdvancedChange}
                    className="h-9 w-9 shrink-0 p-0"
                >
                    <SlidersHorizontal className="h-4 w-4" aria-hidden="true" />
                </ToggleButton>
                <span
                    aria-label="Search match count"
                    className="flex h-9 w-20 shrink-0 items-center justify-center text-center text-xs text-slate-500 tabular-nums"
                >
                    {props.search === ""
                        ? null
                        : props.queryValid
                          ? props.matchCount
                          : "Invalid regular expression"}
                </span>
                {/* The toolbar has no search toggle and phones have no Escape key, so the
                    panel carries its own way out. */}
                <SearchActionButton
                    label="Close search"
                    tooltip="Close search (Esc)"
                    icon={<X className="h-4 w-4" aria-hidden="true" />}
                    disabled={false}
                    onClick={props.onClose}
                />
            </div>
            {props.advanced && props.editable && (
                <div className="flex items-center gap-2">
                    <label className="min-w-0 flex-1">
                        <InputControl
                            type="text"
                            codeMode
                            aria-label="Replace with"
                            placeholder="Replace with"
                            value={props.replace}
                            onChange={(event) =>
                                props.onReplaceChange(event.target.value)
                            }
                            onKeyDown={(event) => {
                                if (event.key !== "Enter") {
                                    return;
                                }

                                event.preventDefault();
                                props.onReplaceNext();
                            }}
                            className="h-9 w-full bg-slate-900 px-3 py-0 text-sm placeholder:text-slate-500 focus:ring-1 focus:ring-blue-500"
                        />
                    </label>
                    <SearchActionButton
                        label="Replace"
                        tooltip="Replace the current match"
                        icon={
                            <Replace className="h-4 w-4" aria-hidden="true" />
                        }
                        disabled={!props.canReplace}
                        onClick={props.onReplaceNext}
                    />
                    <SearchActionButton
                        label="Replace all"
                        tooltip="Replace all matches"
                        icon={
                            <ReplaceAll
                                className="h-4 w-4"
                                aria-hidden="true"
                            />
                        }
                        disabled={!props.canReplace}
                        onClick={props.onReplaceAll}
                    />
                </div>
            )}
        </div>
    );
}

/**
 * Keeps optional search constraints behind Advanced so basic find stays compact.
 */
function SearchOptions(props: {
    caseSensitive: boolean;
    regexp: boolean;
    wholeWord: boolean;
    onCaseSensitiveChange: (checked: boolean) => void;
    onRegexpChange: (checked: boolean) => void;
    onWholeWordChange: (checked: boolean) => void;
}) {
    return (
        <div className="flex flex-wrap items-center gap-2">
            <div className="flex flex-wrap gap-2">
                <Tooltip
                    content={
                        props.caseSensitive
                            ? "Ignore letter case"
                            : "Match the exact letter case"
                    }
                >
                    <Checkbox
                        checked={props.caseSensitive}
                        onCheckedChange={props.onCaseSensitiveChange}
                        label="Match case"
                        title={false}
                    >
                        Match case
                    </Checkbox>
                </Tooltip>
                <Tooltip
                    content={
                        props.regexp
                            ? "Search as literal text"
                            : "Interpret the query as a regular expression"
                    }
                >
                    <Checkbox
                        checked={props.regexp}
                        onCheckedChange={props.onRegexpChange}
                        label="Regular expression"
                        title={false}
                    >
                        Regular expression
                    </Checkbox>
                </Tooltip>
                <Tooltip
                    content={
                        props.wholeWord
                            ? "Allow partial word matches"
                            : "Match whole words only"
                    }
                >
                    <Checkbox
                        checked={props.wholeWord}
                        onCheckedChange={props.onWholeWordChange}
                        label="Match whole word"
                        title={false}
                    >
                        Whole word
                    </Checkbox>
                </Tooltip>
            </div>
        </div>
    );
}

/**
 * Shares button chrome so search actions stay visually consistent with the rest of the app.
 */
function SearchActionButton(props: {
    label: string;
    tooltip: string;
    icon: React.ReactNode;
    disabled: boolean;
    onClick: () => void;
}) {
    return (
        <Button
            tooltip={props.tooltip}
            type="button"
            variant="secondary"
            size="sm"
            aria-label={props.label}
            disabled={props.disabled}
            onClick={props.onClick}
            className="h-9 w-9 shrink-0 rounded-md p-0"
        >
            {props.icon}
        </Button>
    );
}

/**
 * Pushes the React query into CodeMirror so match highlighting uses the same engine as the commands.
 */
function applySearchQuery(view: EditorView | null, query: SearchQuery) {
    if (view === null) {
        return;
    }

    view.dispatch({ effects: setSearchQuery.of(query) });
}

/**
 * Reports the selected match without walking the document while the section is closed.
 */
function currentMatchStatus(
    view: EditorView | null,
    query: SearchQuery,
    open: boolean,
) {
    if (!open || view === null || !query.valid) {
        return "No matches";
    }

    const matches = collectSearchMatches(view, query);

    if (matches.length === 0) {
        return "No matches";
    }

    const selection = view.state.selection.main;

    const currentIndex = matches.findIndex(
        (match) => match.from === selection.from && match.to === selection.to,
    );

    if (currentIndex === -1) {
        return `${matches.length} matches`;
    }

    return `${currentIndex + 1} of ${matches.length}`;
}

/**
 * Uses CodeMirror's cursor so the count stays consistent with next/previous wrapping.
 */
function collectSearchMatches(view: EditorView, query: SearchQuery) {
    const matches: Array<{ from: number; to: number }> = [];
    const cursor = query.getCursor(view.state);

    while (true) {
        const step = cursor.next();

        if (step.done === true) {
            break;
        }

        matches.push(step.value);
    }

    return matches;
}
