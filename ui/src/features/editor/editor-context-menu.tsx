import React from "react";
import { toggleComment } from "@codemirror/commands";
import type { EditorView } from "@codemirror/view";
import { useMutation } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import {
    ClipboardCopy,
    ClipboardPaste,
    Copy,
    CornerRightDown,
    Info,
    Link as LinkIcon,
    ListTree,
    MessageSquareCode,
    Scissors,
    FolderGit2,
    Search,
    TextSearch,
} from "lucide-react";
import {
    ContextMenu,
    ContextMenuItem,
    ContextMenuSeparator,
} from "#ui/components/context-menu.tsx";
import { repositoryRelativePath } from "#ui/components/copy-path-menu.tsx";
import { Toast } from "#ui/components/toast.tsx";
import { Tooltip } from "#ui/components/tooltip.tsx";
import type { SelectionSearch } from "./file-views.tsx";
import { useCommandHints } from "#ui/state/keybindings.ts";
import { formatEditorPosition } from "#ui/utils/editor-position.ts";
import type { EditorPosition } from "#ui/utils/editor-position.ts";
import { languageServerActions } from "#ui/features/language-server/editor/editor-actions.ts";
import type { LanguageServerActions } from "#ui/features/language-server/editor/editor-actions.ts";
import { getErrorMessage } from "#ui/utils/error.ts";
import { formatFileReference } from "./file-reference.ts";
import { formatKeyChord, isApplePlatform } from "#ui/utils/keyboard.ts";

/** The clipboard work behind each menu action, so one mutation reports all their failures. */
type EditorClipboardAction =
    | "copy"
    | "cut"
    | "paste"
    | "copy-link"
    | "copy-reference"
    | "copy-repo-reference";

/** Names each failed action in its error toast, since the clipboard API gives no reason. */
const failureMessages = {
    copy: "Could not copy the selection",
    cut: "Could not cut the selection",
    paste: "Could not paste into the editor",
    "copy-link": "Could not copy the link",
    "copy-reference": "Could not copy the reference",
    "copy-repo-reference": "Could not copy the repo reference",
} satisfies Record<EditorClipboardAction, string>;

/** Confirms each link or reference copy by its form, since the clipboard shows nothing. */
const copySuccessMessages: Partial<Record<EditorClipboardAction, string>> = {
    "copy-link": "Copied link",
    "copy-reference": "Copied reference",
    "copy-repo-reference": "Copied repo reference",
};

/**
 * Wraps the editor's CodeMirror view with the operations the context menu offers. Reading
 * the view at call time rather than at render time keeps the actions on the live selection,
 * which the user may have changed while the menu was open via the keyboard.
 */
class EditorMenuActions {
    constructor(
        private readonly view: EditorView,
        private readonly file: {
            path: string;
            /** The path within the file's repository, or null outside one. */
            repositoryPath: string | null;
            /** Builds the address that opens the file at a position. */
            linkTo: (position: EditorPosition) => string;
        },
    ) {}

    /** Whether the file is inside a repository, which the repo reference needs. */
    hasRepositoryPath(): boolean {
        return this.file.repositoryPath !== null;
    }

    /** Whether any selection range has text, which copy and cut need. */
    hasSelection(): boolean {
        return this.view.state.selection.ranges.some((range) => !range.empty);
    }

    /** Joins every selection range, the way CodeMirror's own copy handles multiple cursors. */
    private selectedText(): string {
        const state = this.view.state;

        return state.selection.ranges
            .filter((range) => !range.empty)
            .map((range) => state.sliceDoc(range.from, range.to))
            .join(state.lineBreak);
    }

    /** Copies before deleting, so a refused clipboard never loses the user's text. */
    async run(action: EditorClipboardAction): Promise<void> {
        switch (action) {
            case "copy":
                await navigator.clipboard.writeText(this.selectedText());

                return;
            case "cut":
                await navigator.clipboard.writeText(this.selectedText());
                this.view.dispatch({
                    ...this.view.state.replaceSelection(""),
                    userEvent: "delete.cut",
                    scrollIntoView: true,
                });

                return;
            case "paste": {
                const text = await navigator.clipboard.readText();

                if (text) {
                    this.view.dispatch({
                        ...this.view.state.replaceSelection(text),
                        userEvent: "input.paste",
                        scrollIntoView: true,
                    });
                }

                return;
            }

            case "copy-link":
                await navigator.clipboard.writeText(
                    this.file.linkTo(this.selectedPosition()),
                );

                return;
            case "copy-reference":
                await navigator.clipboard.writeText(
                    this.fileReference(this.file.path),
                );

                return;
            case "copy-repo-reference":
                if (this.file.repositoryPath === null) {
                    throw new Error("The file is not in a repository");
                }

                await navigator.clipboard.writeText(
                    this.fileReference(this.file.repositoryPath),
                );

                return;
        }
    }

    /**
     * Formats the lines of the main selection as a fenced block headed by `path#Lline`, which
     * AI agents resolve back to the file and line the snippet came from. Whole lines are copied
     * because a reference names lines, so a partial first or last line would misquote them, and
     * an empty selection copies the cursor's line so a single line needs no selecting at all.
     * The path is a parameter because an agent working in the repository resolves the
     * repository-relative form, while the absolute one works from anywhere on the device.
     */
    private fileReference(path: string): string {
        const state = this.view.state;
        const selection = state.selection.main;
        const startLine = state.doc.lineAt(selection.from);
        let endLine = state.doc.lineAt(selection.to);

        // A selection dragged to the start of the next line does not mean to include that line.
        if (
            !selection.empty &&
            selection.to === endLine.from &&
            endLine.number > startLine.number
        ) {
            endLine = state.doc.line(endLine.number - 1);
        }

        return formatFileReference(
            path,
            startLine.number,
            state.sliceDoc(startLine.from, endLine.to),
        );
    }

    /**
     * Describes the main selection for a link, or the caret's line without one. A selection of
     * whole lines leaves out the columns, so the link reads as the lines it means.
     */
    private selectedPosition(): EditorPosition {
        const { doc, selection } = this.view.state;
        const { from, to, empty } = selection.main;
        const start = doc.lineAt(from);
        const end = doc.lineAt(to);

        if (empty) {
            return { line: start.number };
        }

        // Selecting a line with its line break ends at the start of the next one.
        const endsAtLineStart = to === end.from && end.number > start.number;

        if (from === start.from && (to === end.to || endsAtLineStart)) {
            return {
                line: start.number,
                end: { line: endsAtLineStart ? end.number - 1 : end.number },
            };
        }

        return {
            line: start.number,
            column: from - start.from + 1,
            end: { line: end.number, column: to - end.from + 1 },
        };
    }

    /** Comments or uncomments the selected lines with the file language's comment syntax. */
    toggleComment(): void {
        toggleComment(this.view);
    }

    /** Whether a language server is connected to the file, which its actions need. */
    hasLanguageServer(): boolean {
        return this.view.state.facet(languageServerActions) !== null;
    }

    /**
     * Asks the language server about the place the menu was opened at, which a right click
     * does not always move the caret to, or about the caret beside the text.
     */
    askLanguageServer(
        action: keyof LanguageServerActions,
        coordinates: { x: number; y: number } | null,
    ): void {
        const clicked =
            coordinates === null ? null : this.view.posAtCoords(coordinates);

        // A jump and a list of references start from the caret, where Back returns to.
        if (action !== "showHover" && clicked !== null) {
            this.view.dispatch({ selection: { anchor: clicked } });
        }

        this.view.state
            .facet(languageServerActions)
            ?.[action](
                this.view,
                clicked ?? this.view.state.selection.main.head,
            );
    }

    /** Hands the keyboard back so typing continues where the user right-clicked. */
    focus(): void {
        this.view.focus();
    }
}

/** What the file's language server can tell about the place the menu was opened at. */
function LanguageServerItems(props: {
    onAsk: (action: keyof LanguageServerActions) => void;
}) {
    const [definitionHint] = useCommandHints("editor.goToDefinition");
    const [referencesHint] = useCommandHints("editor.showReferences");

    return (
        <>
            <Tooltip
                content={`Also with ${isApplePlatform() ? "⌘" : "Ctrl"}+click on a word`}
            >
                <ContextMenuItem
                    icon={<CornerRightDown className="h-4 w-4" />}
                    shortcut={definitionHint}
                    onClick={() => props.onAsk("goToDefinition")}
                >
                    Go to definition
                </ContextMenuItem>
            </Tooltip>
            <ContextMenuItem
                icon={<ListTree className="h-4 w-4" />}
                shortcut={referencesHint}
                onClick={() => props.onAsk("showReferences")}
            >
                Show references
            </ContextMenuItem>
            <ContextMenuItem
                icon={<Info className="h-4 w-4" />}
                onClick={() => props.onAsk("showHover")}
            >
                Show hover information
            </ContextMenuItem>
        </>
    );
}

/** Copies where the selection is instead of its text, as a link or for a prompt. */
function CopyLocationItems(props: {
    hasSelection: boolean;
    hasRepositoryPath: boolean;
    onCopy: (action: EditorClipboardAction) => void;
}) {
    return (
        <>
            <Tooltip
                content={
                    props.hasSelection
                        ? "Copy a link that opens this file with the selected text"
                        : "Copy a link that opens this file at the caret's line"
                }
            >
                <ContextMenuItem
                    icon={<LinkIcon className="h-4 w-4" />}
                    onClick={() => props.onCopy("copy-link")}
                >
                    {props.hasSelection
                        ? "Copy link to selection"
                        : "Copy link to line"}
                </ContextMenuItem>
            </Tooltip>
            <Tooltip content="Copy as an /absolute/path#Lline code block for AI prompts">
                <ContextMenuItem
                    icon={<ClipboardCopy className="h-4 w-4" />}
                    onClick={() => props.onCopy("copy-reference")}
                >
                    Copy reference
                </ContextMenuItem>
            </Tooltip>
            {props.hasRepositoryPath ? (
                <Tooltip content="Copy as a repo/relative/path#Lline code block for AI prompts">
                    <ContextMenuItem
                        icon={<ClipboardCopy className="h-4 w-4" />}
                        onClick={() => props.onCopy("copy-repo-reference")}
                    >
                        Copy repo reference
                    </ContextMenuItem>
                </Tooltip>
            ) : null}
        </>
    );
}

/**
 * Replaces the browser's context menu in the code editor with clipboard, search, comment and
 * AI reference actions. The browser menu cannot cut or paste through CodeMirror's own
 * transactions, and the selection actions belong next to the selection they act on.
 */
export function EditorContextMenu(props: {
    view: EditorView;
    filePath: string;
    /** The file's repository root, or null outside one, where the repository actions are hidden. */
    repositoryRoot: string | null;
    editable: boolean;
    position: { x: number; y: number } | null;
    onClose: () => void;
    /** Opens the editor's own find panel, which picks up a one-line selection as its query. */
    onFindInFile: () => void;
    /** Null when the file must not be searched on the agent, such as an encrypted one. */
    onSearchSelection: SelectionSearch | null;
}) {
    const router = useRouter();
    const [findHint] = useCommandHints("find.open");
    const [searchHint] = useCommandHints("editor.searchSelection");
    const [commentHint] = useCommandHints("editor.toggleComment");

    /** Links to the shown file, at its revision if it is one, without the reader's own view. */
    const linkTo = (position: EditorPosition) => {
        const { href } = router.buildLocation({
            from: "/agents/$deviceName/browser/$",
            to: ".",
            search: (previous) => ({
                rev: previous.rev,
                // An explicit undefined, because the route keeps an absent one.
                fullWindow: undefined,
            }),
            hash: formatEditorPosition(position),
        });

        return new URL(href, window.location.origin).href;
    };

    const actions = new EditorMenuActions(props.view, {
        path: props.filePath,
        repositoryPath: repositoryRelativePath(
            props.filePath,
            props.repositoryRoot,
        ),
        linkTo,
    });

    const hasSelection = props.position !== null && actions.hasSelection();

    const clipboardMutation = useMutation({
        mutationFn: (action: EditorClipboardAction) => actions.run(action),
    });

    /** Closes the menu first, so focus returns to the editor while the clipboard settles. */
    const runClipboardAction = (action: EditorClipboardAction) => {
        props.onClose();
        actions.focus();
        clipboardMutation.mutate(action);
    };

    const failedAction = clipboardMutation.isError
        ? clipboardMutation.variables
        : undefined;

    /** Closes the menu before the answer arrives, since a tooltip would open beneath it. */
    const askLanguageServer = (action: keyof LanguageServerActions) => {
        const position = props.position;
        props.onClose();
        actions.focus();
        actions.askLanguageServer(action, position);
    };

    return (
        <>
            <ContextMenu
                isOpen={props.position !== null}
                title="Editor context menu"
                closeAriaLabel="Close editor context menu"
                position={props.position}
                onClose={() => {
                    props.onClose();
                    actions.focus();
                }}
            >
                {() => (
                    <>
                        <ContextMenuItem
                            icon={<Scissors className="h-4 w-4" />}
                            shortcut={formatKeyChord({ mod: true, key: "x" })}
                            disabled={!props.editable || !hasSelection}
                            onClick={() => runClipboardAction("cut")}
                        >
                            Cut
                        </ContextMenuItem>
                        <ContextMenuItem
                            icon={<Copy className="h-4 w-4" />}
                            shortcut={formatKeyChord({ mod: true, key: "c" })}
                            disabled={!hasSelection}
                            onClick={() => runClipboardAction("copy")}
                        >
                            Copy
                        </ContextMenuItem>
                        <ContextMenuItem
                            icon={<ClipboardPaste className="h-4 w-4" />}
                            shortcut={formatKeyChord({ mod: true, key: "v" })}
                            disabled={!props.editable}
                            onClick={() => runClipboardAction("paste")}
                        >
                            Paste
                        </ContextMenuItem>
                        <ContextMenuSeparator />
                        {props.position !== null &&
                        actions.hasLanguageServer() ? (
                            <>
                                <LanguageServerItems
                                    onAsk={askLanguageServer}
                                />
                                <ContextMenuSeparator />
                            </>
                        ) : null}
                        <ContextMenuItem
                            icon={<TextSearch className="h-4 w-4" />}
                            shortcut={findHint}
                            onClick={() => {
                                props.onClose();
                                props.onFindInFile();
                            }}
                        >
                            Find in file
                        </ContextMenuItem>
                        <Tooltip content="Search the selected text in file contents">
                            <ContextMenuItem
                                icon={<Search className="h-4 w-4" />}
                                shortcut={searchHint}
                                disabled={
                                    !hasSelection ||
                                    props.onSearchSelection === null
                                }
                                onClick={() => {
                                    props.onClose();
                                    props.onSearchSelection?.("directory");
                                }}
                            >
                                Search in file&apos;s directory
                            </ContextMenuItem>
                        </Tooltip>
                        {props.repositoryRoot === null ? null : (
                            <Tooltip content="Search the selected text in file contents from the Git repository root">
                                <ContextMenuItem
                                    icon={<FolderGit2 className="h-4 w-4" />}
                                    disabled={
                                        !hasSelection ||
                                        props.onSearchSelection === null
                                    }
                                    onClick={() => {
                                        props.onClose();
                                        props.onSearchSelection?.("repository");
                                    }}
                                >
                                    Search in repository
                                </ContextMenuItem>
                            </Tooltip>
                        )}
                        <ContextMenuSeparator />
                        <ContextMenuItem
                            icon={<MessageSquareCode className="h-4 w-4" />}
                            shortcut={commentHint}
                            disabled={!props.editable}
                            onClick={() => {
                                props.onClose();
                                actions.toggleComment();
                                actions.focus();
                            }}
                        >
                            Toggle comment
                        </ContextMenuItem>
                        <ContextMenuSeparator />
                        <CopyLocationItems
                            hasSelection={hasSelection}
                            hasRepositoryPath={actions.hasRepositoryPath()}
                            onCopy={runClipboardAction}
                        />
                    </>
                )}
            </ContextMenu>
            {failedAction !== undefined ? (
                <Toast
                    tone="error"
                    dismissAriaLabel="Dismiss editor clipboard message"
                    onDismiss={() => clipboardMutation.reset()}
                >
                    {getErrorMessage(
                        clipboardMutation.error,
                        failureMessages[failedAction],
                    )}
                </Toast>
            ) : null}
            {clipboardMutation.isSuccess &&
            copySuccessMessages[clipboardMutation.variables] !== undefined ? (
                <Toast
                    tone="success"
                    icon={<ClipboardCopy className="h-4 w-4" />}
                    dismissAriaLabel="Dismiss copy message"
                    onDismiss={() => clipboardMutation.reset()}
                >
                    {copySuccessMessages[clipboardMutation.variables]}
                </Toast>
            ) : null}
        </>
    );
}
