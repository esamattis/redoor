import React from "react";
import type { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { ViewUpdate } from "@codemirror/view";
import { toggleComment } from "@codemirror/commands";
import { getRouteApi } from "@tanstack/react-router";
import { useAtomValue } from "jotai";
import { EditorContextMenu } from "./editor-context-menu.tsx";
import type { SelectionSearch } from "./file-views.tsx";
import { EditorSearch } from "#ui/features/editor/codemirror/editor-search.tsx";
import type { EditorSearchHandle } from "#ui/features/editor/codemirror/editor-search.tsx";
import { parseEditorPosition } from "#ui/utils/editor-position.ts";
import type { EditorLink } from "#ui/utils/editor-position.ts";
import type {
    EditorHandlers,
    LineTargets,
} from "#ui/features/editor/open-files/editor-workspace.ts";
import type { GitGutterSource } from "#ui/features/editor/codemirror/git-line-marks.ts";
import type { StoredBuffer } from "#ui/features/editor/open-files/stored-buffer.ts";
import { shortcutPriority, useShortcut } from "#ui/utils/shortcuts.ts";
import {
    useCommandMatcher,
    useCommandShortcut,
} from "#ui/state/keybindings.ts";
import { languageServerActions } from "#ui/features/language-server/editor/editor-actions.ts";
import type { LanguageServerActions } from "#ui/features/language-server/editor/editor-actions.ts";
import { resolvedThemeAtom } from "#ui/state/theme-state.ts";
import { useTerminals } from "#ui/features/terminal/use-terminals.ts";
import type { OpenFileReveal } from "#ui/state/user-state.ts";
import {
    isEditorInputTarget,
    isTerminalInputTarget,
    isTextEntryElement,
} from "#ui/utils/keyboard.ts";

const rootRouteApi = getRouteApi("__root__");

/**
 * Focuses the editor from anywhere on the page, the shell included, so the
 * keyboard gets back to the file without a click. Other text fields keep the chord for their
 * own typing, and the editor itself keeps it, since it already has focus. A pending delayed
 * correction is dropped when a newer terminal activation arrives, which must win.
 */
function useFocusEditorShortcut(view: EditorView | null) {
    const terminals = useTerminals();
    const opensTerminal = useCommandMatcher("terminal.open");
    const focusesTerminal = useCommandMatcher("terminal.focus");
    const focusCorrectionTimer = React.useRef<number | undefined>(undefined);

    React.useEffect(() => {
        return () => window.clearTimeout(focusCorrectionTimer.current);
    }, []);

    // A watcher in the observer tier, so it still sees keys that the terminal shortcuts claim.
    useShortcut(
        {
            name: "editor-cancel-focus-correction",
            phase: "capture",
            priority: shortcutPriority.observer,
            match: (event) => opensTerminal(event) || focusesTerminal(event),
            run: () => {
                window.clearTimeout(focusCorrectionTimer.current);

                return false;
            },
        },
        view !== null,
    );

    useCommandShortcut(
        "editor.focus",
        {
            phase: "capture",
            priority: shortcutPriority.editor,
            run: (event) => {
                // Whatever the key's target, the user went back to the editor, so a terminal
                // that finishes connecting later must not take focus again.
                terminals.cancelPendingFocus();

                if (
                    view === null ||
                    isEditorInputTarget(event.target) ||
                    (isTextEntryElement(event.target) &&
                        !isTerminalInputTarget(event.target))
                ) {
                    return false;
                }

                view.focus();
                window.clearTimeout(focusCorrectionTimer.current);

                focusCorrectionTimer.current = window.setTimeout(() => {
                    // The terminal may settle focus asynchronously, so reclaim it only if that won.
                    if (isTerminalInputTarget(document.activeElement)) {
                        view.focus();
                    }
                }, 0);
            },
        },
        view !== null,
    );
}

/**
 * Runs the editor's own commands from the text. They are taken in the capture phase, because
 * Vim's key handling would otherwise consume a chord such as Alt+C first.
 */
function useEditorCommandShortcuts(view: EditorView | null) {
    const shared = {
        phase: "capture",
        priority: shortcutPriority.editor,
        effect: "swallow",
        // Vim's command line is a text field inside the editor.
        when: (event: KeyboardEvent) =>
            isEditorInputTarget(event.target) &&
            !isTextEntryElement(event.target),
    } as const;

    /** Asks about the caret's symbol; without a language server the key stays unclaimed. */
    const askLanguageServer = (action: keyof LanguageServerActions) => {
        const actions = view?.state.facet(languageServerActions) ?? null;

        if (view === null || actions === null) {
            return false;
        }

        actions[action](view, view.state.selection.main.head);

        return true;
    };

    useCommandShortcut("editor.goToDefinition", {
        ...shared,
        run: () => askLanguageServer("goToDefinition"),
    });

    useCommandShortcut("editor.showReferences", {
        ...shared,
        run: () => askLanguageServer("showReferences"),
    });

    useCommandShortcut("editor.toggleComment", {
        ...shared,
        run: () => {
            if (view === null || !view.state.facet(EditorView.editable)) {
                return false;
            }

            toggleComment(view);
        },
    });
}

/** Reads the main selection's text, which the selection actions outside the editor act on. */
function selectedTextFromState(state: EditorState): string | null {
    const selection = state.selection.main;

    return selection.empty
        ? null
        : state.sliceDoc(selection.from, selection.to);
}

/** The props the shared view reads when a file is shown, kept in a ref between renders. */
type CodeEditorProps = {
    /** Identifies the file's buffer, the same key as its entry in the open files list. */
    bufferKey: string;
    /**
     * The file's full path rather than its name, because the language of some files, such as
     * systemd drop-ins, depends on the directory they are in.
     */
    filePath: string;
    /** The file's repository root, or null outside one; the context menu copies repository references from it. */
    repositoryRoot: string | null;
    /** The device text; a clean buffer follows it, a dirty one only reports a conflict. */
    deviceContent: string;
    /** The buffer stored on the server, which restores unsaved edits after a reload. */
    stored: StoredBuffer | null;
    editable: boolean;
    vimMode: boolean;
    vimConfig: string;
    wrapLines: boolean;
    link: EditorLink;
    /** The open files list's request to show a line, once, when the file was opened elsewhere. */
    reveal?: OpenFileReveal;
    onFocus: () => void;
    onSave: () => void;
    /** The first edit of a clean buffer, which opens the file. */
    onBecameDirty: () => void;
    /**
     * A double click anywhere in the editor, which opens the file without changing it. The
     * click still selects a word as usual, so reading is never interrupted.
     */
    onDoubleClick?: () => void;
    searchHandleRef: React.RefObject<EditorSearchHandle | null>;
    /**
     * Whether a preview hides the editor. Find keys go to the browser then, and a pending
     * focus request is dropped instead of focusing an editor nobody sees.
     */
    isBehindPreview: boolean;
    /** What the Git gutter shows; a stable value, since a new one recomputes the marks. */
    gitGutter: GitGutterSource;
    /** Reports the selected text, which the toolbar's selection search acts on. */
    onSelectionChange: (selectedText: string | null) => void;
    /** Searches the selection on the agent; null when the file must not be. */
    onSearchSelection: SelectionSearch | null;
};

/**
 * Shows one file in the page's single CodeMirror view. The view and the file's buffer belong
 * to the editor workspace, so this component only attaches the view while mounted and feeds
 * it the file's device text, server copy and preferences. A bounded height lets CodeMirror
 * virtualize the viewport instead of growing the page.
 */
export function CodeEditor(props: CodeEditorProps) {
    const { editor: workspace } = rootRouteApi.useRouteContext();
    // Suspends the first editor of the page until CodeMirror has loaded, so the workspace can
    // build the view and buffers synchronously in the effects below.
    React.use(workspace.loadEngine());
    const resolvedTheme = useAtomValue(resolvedThemeAtom);

    const containerRef = React.useRef<HTMLDivElement>(null);
    const propsRef = React.useRef(props);
    const hasReceivedFocusRef = React.useRef(false);
    const [view, setView] = React.useState<EditorView | null>(null);
    const [documentRevision, setDocumentRevision] = React.useState(0);
    const [caretLine, setCaretLine] = React.useState<number | null>(null);
    const [selectedText, setSelectedText] = React.useState<string | null>(null);

    const [contextMenuPosition, setContextMenuPosition] = React.useState<{
        x: number;
        y: number;
    } | null>(null);

    const settings = {
        vimMode: props.vimMode,
        vimConfig: props.vimConfig,
        wrapLines: props.wrapLines,
        theme: resolvedTheme,
        editable: props.editable,
    };

    const settingsRef = React.useRef(settings);

    const { reveal } = props;
    // The id also stands for the position, which never changes within one request.
    const revealId = reveal?.id;
    const linkPosition = parseEditorPosition(props.link.hash);

    const lineTargets: LineTargets = {
        entry: props.link.entry,
        link:
            linkPosition === null
                ? null
                : { position: linkPosition, entry: props.link.entry },
        reveal:
            reveal === undefined
                ? null
                : { position: reveal, entry: reveal.id },
    };

    const lineTargetsRef = React.useRef(lineTargets);

    React.useLayoutEffect(() => {
        propsRef.current = props;
        settingsRef.current = settings;
        lineTargetsRef.current = lineTargets;
    });

    /** Mirrors the editor's caret and selection into the chrome and the accessible spans. */
    const syncFromState = React.useCallback((state: EditorState) => {
        setDocumentRevision((revision) => revision + 1);
        setCaretLine(state.doc.lineAt(state.selection.main.head).number);
        const nextSelectedText = selectedTextFromState(state);
        setSelectedText(nextSelectedText);
        propsRef.current.onSelectionChange(nextSelectedText);
    }, []);

    // The workspace calls these for whichever file is shown, so they read the latest props.
    const handlersRef = React.useRef<EditorHandlers>({
        onUpdate: (update: ViewUpdate) => {
            if (update.docChanged || update.selectionSet) {
                syncFromState(update.state);
            }
        },
        onFocus: () => {
            // The initial load is already fresh, so only later focus entries refetch.
            if (hasReceivedFocusRef.current) {
                propsRef.current.onFocus();
            } else {
                hasReceivedFocusRef.current = true;
            }
        },
        onSave: () => propsRef.current.onSave(),
        onBecameDirty: () => propsRef.current.onBecameDirty(),
        onStateReplaced: (state: EditorState) => syncFromState(state),
    });

    // Swaps this file's buffer into the shared view; leaving stashes it with its scroll.
    React.useLayoutEffect(() => {
        const container = containerRef.current;

        if (container === null) {
            return;
        }

        const current = propsRef.current;

        const shown = workspace.activate({
            container,
            key: current.bufferKey,
            fileName: current.filePath,
            deviceContent: current.deviceContent,
            stored: current.stored,
            settings: settingsRef.current,
            lineTargets: lineTargetsRef.current,
            handlers: handlersRef,
        });

        setView(shown);
        syncFromState(shown.state);

        return () => workspace.deactivate(container);
    }, [props.bufferKey, syncFromState, workspace]);

    React.useLayoutEffect(() => {
        workspace.applyDeviceContent(props.bufferKey, props.deviceContent);
    }, [props.bufferKey, props.deviceContent, workspace]);

    React.useLayoutEffect(() => {
        workspace.receiveStored(props.bufferKey, props.stored);
    }, [props.bufferKey, props.stored, workspace]);

    // After activation, which creates the buffer the gutter belongs to.
    React.useLayoutEffect(() => {
        workspace.setGitGutter(props.bufferKey, props.gitGutter);
    }, [props.bufferKey, props.gitGutter, workspace]);

    React.useLayoutEffect(() => {
        workspace.applySettings({
            vimMode: props.vimMode,
            vimConfig: props.vimConfig,
            wrapLines: props.wrapLines,
            theme: resolvedTheme,
            editable: props.editable,
        });
    }, [
        props.editable,
        props.vimMode,
        props.vimConfig,
        props.wrapLines,
        resolvedTheme,
        workspace,
    ]);

    // The targets are rebuilt from these values each render, so the ref holds the current ones.
    React.useLayoutEffect(() => {
        workspace.goToTarget(props.bufferKey, lineTargetsRef.current);
    }, [
        props.link.entry,
        props.link.hash,
        props.bufferKey,
        revealId,
        workspace,
    ]);

    // After activation, which puts this file's buffer in the view the request focuses.
    React.useLayoutEffect(() => {
        workspace.takeFocusRequest(props.bufferKey, !props.isBehindPreview);
    }, [props.bufferKey, props.isBehindPreview, workspace]);

    useFocusEditorShortcut(view);
    useEditorCommandShortcuts(view);

    return (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <EditorSearch
                view={view}
                bufferKey={props.bufferKey}
                editable={props.editable}
                documentRevision={documentRevision}
                handleRef={props.searchHandleRef}
                captureFindKeys={!props.isBehindPreview}
            />
            <div
                data-file-editor=""
                data-vim-mode={props.vimMode ? "true" : "false"}
                data-wrap-lines={props.wrapLines ? "true" : "false"}
                role="region"
                aria-label="Editor viewport"
                onDoubleClick={props.onDoubleClick}
                onContextMenu={(event) => {
                    // Shift keeps the browser menu reachable, as in the terminal.
                    if (event.shiftKey || view === null) {
                        return;
                    }

                    event.preventDefault();
                    setContextMenuPosition({
                        x: event.clientX,
                        y: event.clientY,
                    });
                }}
                className="relative min-h-0 flex-1 overflow-hidden after:pointer-events-none after:absolute after:inset-0 after:z-20 after:border after:border-transparent focus-within:after:border-blue-500"
            >
                {caretLine === null ? null : (
                    <span className="sr-only" aria-label="Editor caret line">
                        {String(caretLine)}
                    </span>
                )}
                {selectedText === null ? null : (
                    <span className="sr-only" aria-label="Editor selected text">
                        {selectedText}
                    </span>
                )}
                <div ref={containerRef} className="h-full min-h-0" />
            </div>
            {view === null ? null : (
                <EditorContextMenu
                    view={view}
                    filePath={props.filePath}
                    repositoryRoot={props.repositoryRoot}
                    editable={props.editable}
                    position={contextMenuPosition}
                    onFindInFile={() => props.searchHandleRef.current?.open()}
                    onSearchSelection={props.onSearchSelection}
                    onClose={() => setContextMenuPosition(null)}
                />
            )}
        </div>
    );
}
