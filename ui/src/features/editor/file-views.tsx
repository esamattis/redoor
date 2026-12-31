import React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getRouteApi, useRouterState } from "@tanstack/react-router";
import { useAtom } from "jotai";
import { Image as ImageIcon, X } from "lucide-react";
import type { Agent } from "#ui/api/api-client.ts";
import type { GitContextResponse } from "#bindings/GitContextResponse";
import { shortcutPriority, useShortcut } from "#ui/utils/shortcuts.ts";
import { BrowserViewCard } from "#ui/components/browser-view-card.tsx";
import { ViewCardHeader } from "#ui/components/view-card-header.tsx";
import { Button } from "#ui/components/button.tsx";
import { ConfirmationDialog } from "#ui/components/confirmation-dialog.tsx";
import { useEditorOpenFile } from "#ui/features/editor/open-files/open-file-actions.tsx";
import type { EditorSearchHandle } from "#ui/features/editor/codemirror/editor-search.tsx";
import type { EditorWorkspace } from "#ui/features/editor/open-files/editor-workspace.ts";
import { PersistentPathActions } from "#ui/features/files/path-actions.tsx";
import { getErrorMessage } from "#ui/utils/error.ts";
import { cn } from "#ui/utils/cn.ts";
import { historyEntryKey } from "#ui/state/history-entry-state.ts";
import { DeletePathDialog } from "#ui/features/files/delete-path-dialog.tsx";
import { useEditorFullWindow } from "./editor-full-window.tsx";
import { IconButton } from "#ui/components/icon-button.tsx";
import { fileContentQueryOptions } from "#ui/features/files/file-queries.ts";
import {
    gitFileBasesQueryOptions,
    gitRevisionContentQueryOptions,
} from "#ui/features/git/git-queries.ts";
import { useEditorRefreshRegistration } from "#ui/features/files/refresh.tsx";
import { openSideMenuAtom } from "#ui/state/side-menu-state.ts";
import {
    isEditorInputTarget,
    isPlainKey,
    isTerminalInputTarget,
} from "#ui/utils/keyboard.ts";
import type { KeyChord } from "#ui/utils/keyboard.ts";
import { useAgentSearchNavigation } from "#ui/features/search/search-navigation.ts";
import { getOpenFileKey } from "#ui/features/editor/open-files/open-file-list.ts";
import { usePreviewApproval } from "#ui/features/preview/preview-approval.ts";
import { useUserState } from "#ui/state/user-state.ts";
import type { OpenFileReveal } from "#ui/state/user-state.ts";
import { editorBufferQueryOptions } from "#ui/features/editor/open-files/stored-buffer.ts";
import type { StoredBuffer } from "#ui/features/editor/open-files/stored-buffer.ts";
import {
    GIT_GUTTER_EMPTY,
    GIT_GUTTER_HIDDEN,
    gitGutterSource,
} from "#ui/features/editor/codemirror/git-line-marks.ts";
import type { EditorLink } from "#ui/utils/editor-position.ts";
import type { GitGutterSource } from "#ui/features/editor/codemirror/git-line-marks.ts";
import { SandboxedPreview } from "#ui/features/preview/sandboxed-preview.tsx";
import { filePreviewKind } from "#ui/features/preview/sandboxed-preview-document.ts";
import type { FilePreviewKind } from "#ui/features/preview/sandboxed-preview-document.ts";
import { useEditorLanguageServerChrome } from "#ui/features/language-server/editor/editor-chrome.tsx";
import { FileEditHeader } from "./file-edit-toolbar.tsx";
import {
    useVaultFile,
    VaultFileBanners,
    VaultLockedPanel,
} from "./vault-file-editor.tsx";
import { vaultFileContentQueryOptions } from "#ui/features/vault/vault-files.ts";
import { isVaultPath } from "#ui/features/vault/vault-path.ts";
import { useSystemdReloadOffer } from "#ui/features/systemd/systemd-reload-banner.tsx";

const rootRouteApi = getRouteApi("__root__");

/**
 * Searches the selection in the file's directory. Shift+S because plain Mod+S saves, and the
 * shortcut binding below matches this chord so the menu hint stays truthful.
 */
export const directorySearchChord: KeyChord = {
    mod: true,
    shift: true,
    key: "s",
};

/**
 * Where a search for the editor's selection starts. The repository is offered beside the
 * file's directory because uses of a name are often elsewhere in the checkout.
 */
export type SelectionSearchScope = "directory" | "repository";

/** Starts a search for the selection; false without one, so a shortcut can leave its key. */
export type SelectionSearch = (scope: SelectionSearchScope) => boolean;

/** Puts the editor exit on the rendered page so it stays with the document, not the toolbar. */
function ClosePreviewButton(props: { onClose: () => void }) {
    return (
        <IconButton
            type="button"
            label="Close preview"
            tooltip="Edit the source (Esc)"
            onClick={props.onClose}
            variant="ghost"
            size="lg"
            className="bg-surface/90 text-slate-300 hover:text-slate-50"
        >
            <X className="h-4 w-4" aria-hidden="true" />
        </IconButton>
    );
}

/**
 * Loaded the first time a markdown file is previewed, so the markdown and HTML parsers stay
 * out of the bundle every page has to download.
 */
const MarkdownPreview = React.lazy(async () => ({
    default: (await import("#ui/features/preview/markdown-preview.tsx"))
        .MarkdownPreview,
}));

/**
 * Loaded the first time a file is shown in the editor, together with CodeMirror, Vim and the
 * editor's menus, which pages that never edit a file do not need.
 */
const CodeEditor = React.lazy(async () => ({
    default: (await import("./code-editor.tsx")).CodeEditor,
}));

/**
 * Shows the rendered form of the editor's text. Markdown is rendered by React and can stay
 * mounted while hidden; an HTML or SVG document only exists while it is shown, so a page
 * whose scripts were enabled does not keep running behind the editor.
 */
function FilePreview(props: {
    kind: FilePreviewKind;
    shown: boolean;
    content: string;
    agentId: string;
    deviceName: string;
    filePath: string;
    repositoryRoot: string | null;
    imageUrl: (path: string) => string;
    onClose: () => void;
}) {
    const [imagesApproved, setImagesApproved] = usePreviewApproval({
        agentId: props.agentId,
        path: props.filePath,
        kind: "images",
    });

    // The resolved location, because the live one moves to the next entry as soon as a
    // navigation starts, while this preview is still on screen. Selected apart, so each stays
    // a primitive and an unrelated location change keeps them.
    const hash = useRouterState({
        select: (state) => (state.resolvedLocation ?? state.location).hash,
    });

    const entryKey = useRouterState({
        select: (state) =>
            historyEntryKey(state.resolvedLocation ?? state.location),
    });

    if (props.kind === "markdown") {
        return (
            <React.Suspense
                fallback={
                    <p className="p-4 text-sm text-slate-400">
                        Loading preview...
                    </p>
                }
            >
                <MarkdownPreview
                    content={props.content}
                    deviceName={props.deviceName}
                    filePath={props.filePath}
                    repositoryRoot={props.repositoryRoot}
                    imagesApproved={imagesApproved}
                    onImagesApprovedChange={setImagesApproved}
                    imageUrl={props.imageUrl}
                    actions={<ClosePreviewButton onClose={props.onClose} />}
                    shown={props.shown}
                    initialScroll={{ entryKey, hash }}
                />
            </React.Suspense>
        );
    }

    if (!props.shown) {
        return null;
    }

    return (
        <SandboxedPreview
            kind={props.kind}
            content={props.content}
            agentId={props.agentId}
            filePath={props.filePath}
            actions={<ClosePreviewButton onClose={props.onClose} />}
        />
    );
}

/**
 * Switches between the preview and the source of a file that has one. Leaving the preview,
 * by its close button, the toolbar toggle or Escape, puts the keyboard in the editor so
 * typing can go on at once.
 */
function usePreviewControls(args: {
    editor: EditorWorkspace;
    bufferKey: string;
    fileName: string;
    preview: boolean;
    onPreviewChange: (preview: boolean) => void;
}) {
    const kind = filePreviewKind(args.fileName);
    const isShown = kind !== null && args.preview;

    const close = () => {
        args.editor.requestFocus(args.bufferKey);
        args.onPreviewChange(false);
    };

    // Bubble and view tier, so open dialogs, menus and text fields handle Escape first.
    useShortcut(
        {
            name: "close-file-preview",
            phase: "bubble",
            priority: shortcutPriority.view,
            skipTypingTargets: true,
            match: (event) => isPlainKey(event, "Escape"),
            run: close,
        },
        isShown,
    );

    const setPreview = (preview: boolean) =>
        preview ? args.onPreviewChange(true) : close();

    return {
        kind,
        isShown,
        close,
        /** Undefined for a file without a preview, so the toolbar hides its toggle. */
        setPreview: kind === null ? undefined : setPreview,
    };
}

/**
 * The single owner of Mod-S, whether or not CodeMirror has focus, so the browser's save-page
 * dialog never opens over the editor. The capture phase runs before the editor's own handlers,
 * which is why CodeMirror needs no binding of its own. The terminal keeps its keystrokes.
 */
function useFileSaveShortcut(onSave: () => void) {
    useShortcut({
        name: "editor-save",
        phase: "capture",
        priority: shortcutPriority.editor,
        effect: "swallow",
        match: (event) =>
            (event.ctrlKey || event.metaKey) &&
            !event.altKey &&
            // Mod+Shift+S is the editor's directory search, and macOS reports it as "s".
            !event.shiftKey &&
            event.key === "s" &&
            !event.defaultPrevented &&
            !isTerminalInputTarget(event.target),
        run: onSave,
    });
}

/**
 * Searches the editor's selected text in file contents, for the editor's context menu, the
 * toolbar's actions menu (which phones can reach) and Mod+Shift+S. The shortcut starts from
 * the file's directory, since the search dialog can widen the search to the Git repository
 * root; the menus offer both. Returns null for encrypted vault files, which never offer
 * it: the search runs on the agent, which must never see their plaintext.
 */
function useSelectionSearch(args: {
    filePath: string;
    selectedText: string | null;
    /** False while a preview hides the editor, so the key reaches the browser instead. */
    enabled: boolean;
}): SelectionSearch | null {
    const { updateSearch } = useAgentSearchNavigation();
    const available = !isVaultPath(args.filePath);
    const selectedText = args.selectedText;

    /** Reports false without a selection, so the shortcut leaves the key unclaimed. */
    const search: SelectionSearch = (scope) => {
        if (selectedText === null) {
            return false;
        }

        // The dialog searches the open file's directory unless an earlier search picked a
        // folder or the Git root, so those choices are replaced.
        void updateSearch({
            q: selectedText,
            mode: "content",
            dir: undefined,
            gitroot: scope === "repository" ? true : undefined,
        });

        return true;
    };

    // Only from inside the editor, since the key acts on the editor's selection.
    useShortcut(
        {
            name: "editor-search-directory",
            phase: "capture",
            priority: shortcutPriority.editor,
            effect: "swallow",
            match: (event) =>
                (event.ctrlKey || event.metaKey) &&
                event.shiftKey &&
                !event.altKey &&
                event.key.toLowerCase() === directorySearchChord.key &&
                !event.defaultPrevented &&
                isEditorInputTarget(event.target),
            run: () => search("directory"),
        },
        args.enabled && available,
    );

    return available ? search : null;
}

/**
 * Owns the editor's selection search and the handle to its find panel, which the editor's
 * context menu and the toolbar's actions menu both offer. The menu actions are null while
 * they cannot run, so the toolbar can show them disabled.
 */
function useEditorSearchActions(args: {
    filePath: string;
    hasEditor: boolean;
    /** A preview hides the editor, its find panel and its selection. */
    isPreviewShown: boolean;
}) {
    const handleRef = React.useRef<EditorSearchHandle | null>(null);

    const [selectedText, setSelectedText] = React.useState<string | null>(null);

    const searchSelection = useSelectionSearch({
        filePath: args.filePath,
        selectedText,
        enabled: !args.isPreviewShown,
    });

    const isEditorShown = args.hasEditor && !args.isPreviewShown;

    return {
        handleRef,
        setSelectedText,
        searchSelection,
        findInFile: isEditorShown ? () => handleRef.current?.open() : null,
        searchShownSelection:
            isEditorShown && selectedText !== null ? searchSelection : null,
    };
}

/**
 * Warns that the device changed under unsaved browser edits. The browser version wins until
 * the user decides, so the device text is only loaded when they discard their changes;
 * keeping them dismisses the warning, and saving overwrites the device.
 */
function DeviceChangedBanner(props: {
    deviceName: string;
    onKeep: () => void;
    onDiscard: () => void;
}) {
    return (
        <div
            role="alert"
            aria-label="File changed on device"
            className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm text-amber-200"
        >
            <span>
                This file changed on {props.deviceName} after your unsaved edits
                started. Saving overwrites the device version.
            </span>
            <div className="flex gap-2">
                <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    tooltip="Dismiss this warning and keep editing the browser version"
                    onClick={props.onKeep}
                >
                    Keep my changes
                </Button>
                <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    tooltip="Throw away the unsaved browser changes and load the file from the device"
                    onClick={props.onDiscard}
                >
                    Discard my changes
                </Button>
            </div>
        </div>
    );
}

/** Selects the editor body without coupling its loading states to buffer ownership. */
function FileEditorSurface(props: {
    agentId: string;
    deviceName: string;
    /** The address of a device file, for images a markdown preview shows. */
    imageUrl: (path: string) => string;
    filePath: string;
    repositoryRoot: string | null;
    isPending: boolean;
    error?: Error;
    bufferKey: string;
    deviceContent: string;
    stored: StoredBuffer | null;
    previewContent: string;
    previewKind: FilePreviewKind | null;
    fileName: string;
    editable: boolean;
    vimMode: boolean;
    vimConfig: string;
    wrapLines: boolean;
    preview: boolean;
    link: EditorLink;
    reveal?: OpenFileReveal;
    searchHandleRef: React.RefObject<EditorSearchHandle | null>;
    onBecameDirty: () => void;
    onDoubleClick?: () => void;
    onFocus: () => void;
    onSave: () => void;
    onClosePreview: () => void;
    gitGutter: GitGutterSource;
    onSelectionChange: (selectedText: string | null) => void;
    onSearchSelection: SelectionSearch | null;
}) {
    if (props.isPending) {
        return <p className="p-4 text-sm text-slate-400">Loading file...</p>;
    }

    if (props.error !== undefined) {
        return (
            <p className="p-4 text-sm text-red-300">
                {getErrorMessage(props.error, "Failed to load file")}
            </p>
        );
    }

    return (
        <>
            <div
                aria-hidden={props.preview}
                className={props.preview ? "hidden" : "flex min-h-0 flex-1"}
            >
                <React.Suspense
                    fallback={
                        <p className="p-4 text-sm text-slate-400">
                            Loading editor...
                        </p>
                    }
                >
                    <CodeEditor
                        bufferKey={props.bufferKey}
                        deviceContent={props.deviceContent}
                        stored={props.stored}
                        filePath={props.filePath}
                        repositoryRoot={props.repositoryRoot}
                        editable={props.editable}
                        vimMode={props.vimMode}
                        vimConfig={props.vimConfig}
                        wrapLines={props.wrapLines}
                        link={props.link}
                        reveal={props.reveal}
                        onBecameDirty={props.onBecameDirty}
                        onDoubleClick={props.onDoubleClick}
                        onFocus={props.onFocus}
                        onSave={props.onSave}
                        searchHandleRef={props.searchHandleRef}
                        isBehindPreview={props.preview}
                        gitGutter={props.gitGutter}
                        onSelectionChange={props.onSelectionChange}
                        onSearchSelection={props.onSearchSelection}
                    />
                </React.Suspense>
            </div>
            <div
                aria-hidden={!props.preview}
                className={
                    props.preview ? "relative flex min-h-0 flex-1" : "hidden"
                }
            >
                {props.previewKind === null ? null : (
                    <FilePreview
                        kind={props.previewKind}
                        shown={props.preview}
                        content={props.previewContent}
                        agentId={props.agentId}
                        deviceName={props.deviceName}
                        filePath={props.filePath}
                        repositoryRoot={props.repositoryRoot}
                        imageUrl={props.imageUrl}
                        onClose={props.onClosePreview}
                    />
                )}
            </div>
        </>
    );
}

/** Chooses the single editor status announced beside file actions. */
function getFileEditorStatus(props: {
    readOnly: boolean;
    /** A locked encrypted file's content query is disabled and stays pending, but nothing is loading. */
    isVaultLocked: boolean;
    isLoading: boolean;
    loadError?: Error;
    isSaving: boolean;
    isSaved: boolean;
    saveError?: Error;
    isDirty: boolean;
}): string | null {
    if (props.isVaultLocked) return "Vault locked";

    if (props.isLoading) return "Loading file...";

    if (props.loadError) {
        return getErrorMessage(props.loadError, "Failed to load file");
    }

    if (props.isSaving) return "Saving...";

    if (props.isSaved) return "Saved";

    if (props.saveError) {
        return getErrorMessage(props.saveError, "Failed to save file");
    }

    if (props.readOnly) return "Read-only revision";

    return props.isDirty ? "Unsaved changes" : null;
}

/** Makes file removal confirm draft loss for both trash and permanent deletion. */
function EditorDeleteDialog(props: {
    agent: Agent;
    filePath: string;
    fileName: string;
    isDirty: boolean;
    onClose: () => void;
}) {
    return (
        <DeletePathDialog
            agent={props.agent}
            path={props.filePath}
            name={props.fileName}
            entryType="file"
            leaveToParent
            onClose={props.onClose}
        >
            {props.isDirty ? (
                <p className="mt-3 text-sm text-amber-300">
                    Unsaved edits will be discarded if you remove this file.
                </p>
            ) : null}
        </DeletePathDialog>
    );
}

/**
 * Keeps editor route context explicit because previews need filesystem and repository paths.
 */
type FileEditViewProps = {
    agent: Agent;
    fileName: string;
    filePath: string;
    /**
     * Shows the file as committed at this Git revision instead of the working file. The
     * editor is then read-only and offers no save, reload or file operations.
     */
    revision?: string;
    repositoryRoot: string | null;
    mimeType: string;
    /** Absent when the shown content has no raw download, such as a Git revision. */
    downloadUrl: string | null;
    link: EditorLink;
    preview: boolean;
    onPreviewChange: (preview: boolean) => void;
    /**
     * Shows the Git gutter: the file is in a repository and Git does not ignore it. Known
     * from the route's Git context, so the gutter's space is there before its marks load.
     */
    showGitGutter?: boolean;
    /** The agent's user may run the working file, so the toolbar offers running it. */
    executable?: boolean;
};

/**
 * Joins a file's device text, its server copy and its buffer in the editor workspace. The
 * buffer's document is the draft: dirty tracking and saving read it, so there is no second
 * copy of the text in React state.
 */
function useFileBuffer(props: FileEditViewProps) {
    const { api, editor, languageServers } = rootRouteApi.useRouteContext();
    const queryClient = useQueryClient();
    const [userState] = useUserState();
    const readOnly = props.revision !== undefined;
    // Encrypted files never store their draft on the server; see `useVaultFile`.
    const isVault = !readOnly && isVaultPath(props.filePath);
    const fileQuery = fileContentQueryOptions(props.agent, props.filePath);
    const contentQuery = useEditorContentQuery(props);

    const vaultFile = useVaultFile({
        agent: props.agent,
        path: props.filePath,
        enabled: isVault,
    });

    // A revision is a read-only preview of other text, so it never shares the file's buffer.
    const bufferKey = readOnly
        ? `revision:${props.revision ?? ""}:${props.agent.id}:${props.filePath}`
        : getOpenFileKey({ agentId: props.agent.id, path: props.filePath });

    const storedQuery = useQuery({
        ...editorBufferQueryOptions(api, bufferKey),
        enabled: !readOnly && !isVault,
    });

    const statuses = React.useSyncExternalStore(
        editor.subscribe,
        editor.getSnapshot,
    );

    const status = statuses.get(bufferKey);
    const openFiles = userState.openFiles;

    // A revision's key never matches an open file, so it never takes the file's line request.
    const reveal = openFiles.find(
        (file) => getOpenFileKey(file) === bufferKey,
    )?.reveal;

    // Tells the workspace which buffers to keep and write, before the editor activates.
    React.useLayoutEffect(() => {
        editor.setOpenKeys(openFiles.map((file) => getOpenFileKey(file)));
    }, [editor, openFiles]);

    const systemdReload = useSystemdReloadOffer({
        agent: props.agent,
        filePath: props.filePath,
        // An encrypted file is ciphertext on the device, which systemd cannot load.
        enabled: !readOnly && !isVault,
    });

    const saveMutation = useMutation({
        mutationFn: async (nextContent: string) => {
            if (isVault) {
                return {
                    nextContent,
                    revision: await vaultFile.save(nextContent),
                };
            }

            await props.agent.editFile(
                props.filePath,
                new globalThis.File([nextContent], props.fileName, {
                    type: props.mimeType || "text/plain",
                }),
            );

            return { nextContent, revision: null };
        },
        onSuccess: async (saved) => {
            // A read that started before the write would bring back the old text as if the
            // device had changed it, and a clean buffer would follow it.
            await queryClient.cancelQueries({ queryKey: fileQuery.queryKey });
            // The buffer learns its new base before the cache update reaches it as device text.
            editor.rebase(bufferKey, saved.nextContent);

            if (saved.revision === null) {
                queryClient.setQueryData(fileQuery.queryKey, saved.nextContent);
            } else {
                vaultFile.adopt(saved.nextContent, saved.revision);
            }

            languageServers.fileSaved(bufferKey);
            // Not awaited: the save is done, and the reload offer may follow a moment later.
            systemdReload.checkAfterSave();
        },
    });

    return {
        editor,
        readOnly,
        bufferKey,
        reveal,
        contentQuery,
        storedQuery,
        saveMutation,
        isDirty: status?.isDirty === true,
        conflict: status?.conflict ?? null,
        // A failed server read must not keep the file from opening from the device.
        isStoredReady: readOnly || isVault || !storedQuery.isPending,
        isVault,
        vaultFile,
        systemdReload,
    };
}

/**
 * The editor props that follow from the route's Git context: the repository root for
 * Markdown links, and whether the file gets a Git gutter (in a worktree and not ignored).
 */
export function worktreeEditorProps(
    gitContext: GitContextResponse,
): Pick<FileEditViewProps, "repositoryRoot" | "showGitGutter"> {
    return gitContext.status === "inside_worktree"
        ? {
              repositoryRoot: gitContext.repository_root,
              showGitGutter: gitContext.tracking_state !== "ignored",
          }
        : { repositoryRoot: null, showGitGutter: false };
}

/**
 * Reads what the editor's Git gutter compares the buffer with. It is a background query, so
 * the file opens without waiting for Git, and its abort signal stops the agent's read when
 * the file is left. A failed or not yet answered read leaves the gutter empty.
 */
function useGitGutterSource(props: {
    agent: Agent;
    filePath: string;
    enabled: boolean;
}): GitGutterSource {
    const basesQuery = useQuery({
        ...gitFileBasesQueryOptions(props.agent, props.filePath),
        enabled: props.enabled,
    });

    const data = basesQuery.data;

    // The marks are recomputed whenever the source changes identity, so it only changes
    // with the answer.
    return React.useMemo(() => {
        if (!props.enabled) {
            return GIT_GUTTER_HIDDEN;
        }

        return data === undefined ? GIT_GUTTER_EMPTY : gitGutterSource(data);
    }, [data, props.enabled]);
}

/**
 * Dismisses the open files panel once the editor's full-window overlay leaves, because the
 * persistent sidebar returns and the drawer would otherwise sit redundantly on top of it.
 */
function useCloseOpenFilesPanelOnFullWindowExit(isFullWindow: boolean) {
    const [openMenu, setOpenMenu] = useAtom(openSideMenuAtom);
    const wasFullWindow = React.useRef(isFullWindow);

    React.useEffect(() => {
        if (
            wasFullWindow.current &&
            !isFullWindow &&
            openMenu === "application"
        ) {
            setOpenMenu(null);
        }

        wasFullWindow.current = isFullWindow;
    }, [isFullWindow, openMenu, setOpenMenu]);
}

/**
 * The warnings above the editor: an encrypted file's key and save conflicts, or a plain
 * file that changed on the device under unsaved edits.
 */
function FileEditBanners(props: {
    agent: Agent;
    filePath: string;
    buffer: ReturnType<typeof useFileBuffer>;
    onSave: () => void;
}) {
    const buffer = props.buffer;

    return (
        <>
            {buffer.isVault ? (
                <VaultFileBanners
                    agent={props.agent}
                    path={props.filePath}
                    deviceName={props.agent.name}
                    vaultFile={buffer.vaultFile}
                    onOverwrite={() => {
                        buffer.vaultFile.allowOverwrite();
                        props.onSave();
                    }}
                    onDiscard={(content) =>
                        buffer.editor.discard(buffer.bufferKey, content)
                    }
                />
            ) : null}
            {buffer.conflict === null ? null : (
                <DeviceChangedBanner
                    deviceName={props.agent.name}
                    onKeep={() => {
                        if (buffer.conflict !== null) {
                            buffer.editor.rebase(
                                buffer.bufferKey,
                                buffer.conflict,
                            );
                        }
                    }}
                    onDiscard={() => {
                        if (buffer.conflict !== null) {
                            buffer.editor.discard(
                                buffer.bufferKey,
                                buffer.conflict,
                            );
                        }
                    }}
                />
            )}
        </>
    );
}

/**
 * Saving and reloading share their in-flight guards, since a reload that overlaps a save
 * would bring back the old device text as if the device had changed it.
 */
function useSaveAndReload(props: {
    buffer: ReturnType<typeof useFileBuffer>;
    /** Whether the text loaded and is the working file, which both actions need. */
    canEdit: boolean;
}) {
    const buffer = props.buffer;
    const canEdit = props.canEdit;
    const contentQuery = buffer.contentQuery;
    const saveMutation = buffer.saveMutation;
    const isDirty = buffer.isDirty;
    const reloadPromiseRef = React.useRef<Promise<unknown> | null>(null);
    const isSavingRef = React.useRef(false);

    // Fetches the device text and the server copy. Neither replaces unsaved edits: a dirty
    // buffer only reports a conflict, and a newer server copy is adopted only when clean.
    const reloadFile = React.useCallback(() => {
        // `:w` refocuses the editor in the same tick it starts saving, before isPending renders.
        if (
            !canEdit ||
            saveMutation.isPending ||
            isSavingRef.current ||
            reloadPromiseRef.current
        ) {
            return;
        }

        const reloadPromise = Promise.all([
            contentQuery.refetch({ cancelRefetch: false }),
            buffer.storedQuery.refetch({ cancelRefetch: false }),
        ]).finally(() => {
            reloadPromiseRef.current = null;
        });

        reloadPromiseRef.current = reloadPromise;
    }, [buffer.storedQuery, canEdit, contentQuery, saveMutation.isPending]);

    const handleSave = React.useCallback(() => {
        if (!canEdit || saveMutation.isPending || !isDirty) {
            return;
        }

        isSavingRef.current = true;
        saveMutation.mutate(buffer.editor.textToSave(buffer.bufferKey), {
            onSettled: () => {
                isSavingRef.current = false;
            },
        });
    }, [buffer.bufferKey, buffer.editor, canEdit, isDirty, saveMutation]);

    return { reloadFile, handleSave };
}

/**
 * The editor toolbar's "Discard changes": asks first, and then reverts the buffer to the
 * device text as an undoable edit, which also replaces the stored copy so the edits do not
 * come back on a reload.
 */
function useDiscardChanges(props: {
    buffer: ReturnType<typeof useFileBuffer>;
    fileName: string;
    deviceName: string;
}) {
    const [isOpen, setIsOpen] = React.useState(false);
    const buffer = props.buffer;

    const dialog = (
        <ConfirmationDialog
            isOpen={isOpen}
            title="Discard unsaved changes?"
            description={`Your unsaved changes to ${props.fileName} are dropped and the editor reverts to the version on ${props.deviceName}. Undo in the editor brings them back.`}
            confirmLabel="Discard changes"
            onClose={() => setIsOpen(false)}
            onConfirm={() => {
                setIsOpen(false);
                buffer.editor.discardToDevice(buffer.bufferKey);
                // The status line would otherwise report an earlier save as the last action.
                buffer.saveMutation.reset();
            }}
        />
    );

    return { open: () => setIsOpen(true), dialog };
}

/**
 * Edits file contents in a viewport-bounded CodeMirror with explicit save and reload.
 * The link is inbound-only, so a link can move the caret without the caret writing back.
 * There is no unsaved-changes prompt on leaving: an edited file is open, and its buffer is
 * kept on the server until the file is closed from the open files list.
 */
export function FileEditView(props: FileEditViewProps) {
    const [deleteConfirmationOpen, setDeleteConfirmationOpen] =
        React.useState(false);

    const fullWindow = useEditorFullWindow();
    useCloseOpenFilesPanelOnFullWindowExit(fullWindow.isFullWindow);

    const [userState] = useUserState();
    const buffer = useFileBuffer(props);

    const gitGutter = useGitGutterSource({
        agent: props.agent,
        filePath: props.filePath,
        // A revision is committed text, which has no uncommitted changes to mark.
        enabled: props.showGitGutter === true && !buffer.readOnly,
    });

    const contentQuery = buffer.contentQuery;
    const saveMutation = buffer.saveMutation;
    const isDirty = buffer.isDirty;

    // Viewing a working file adds it as a preview; editing or double-clicking promotes it.
    const keepOpen = useEditorOpenFile({
        file: {
            agentId: props.agent.id,
            path: props.filePath,
            name: props.fileName,
            agentName: props.agent.name,
        },
        enabled: !buffer.readOnly,
    });

    // Saving must not flip CodeMirror read-only, or Mod-s and :w steal editor focus.
    const canEdit = contentQuery.isSuccess && !buffer.readOnly;

    // Deleting an encrypted file only removes ciphertext, so it needs no key and works while locked.
    const canDelete =
        !buffer.readOnly &&
        (contentQuery.isSuccess || buffer.vaultFile.isLocked);

    const previewControls = usePreviewControls({
        editor: buffer.editor,
        bufferKey: buffer.bufferKey,
        fileName: props.fileName,
        preview: props.preview,
        onPreviewChange: props.onPreviewChange,
    });

    const { kind: previewKind, isShown: isPreviewShown } = previewControls;

    // A revision's images come from the same commit, so the preview matches what was committed.
    const imageUrl = React.useCallback(
        (path: string) =>
            props.revision === undefined
                ? props.agent.getRawUrl(path)
                : props.agent.getGitDownloadUrl(path, props.revision),
        [props.agent, props.revision],
    );

    // The preview stays empty until the editor creates the buffer, because the device text
    // may differ from a restored draft and must not run in an approved preview.
    const previewContent = React.useSyncExternalStore(
        buffer.editor.subscribeDocument,
        () => (isPreviewShown ? buffer.editor.text(buffer.bufferKey) : ""),
    );

    useEditorRefreshRegistration({
        agentId: props.agent.id,
        path: props.filePath,
    });

    const languageServer = useEditorLanguageServerChrome({
        agent: props.agent,
        filePath: props.filePath,
        bufferKey: buffer.bufferKey,
        // An encrypted file's text must never leave the page for a process on the device.
        enabled: canEdit && !buffer.isVault,
    });

    const { reloadFile, handleSave } = useSaveAndReload({ buffer, canEdit });
    useFileSaveShortcut(handleSave);

    const discardChanges = useDiscardChanges({
        buffer,
        fileName: props.fileName,
        deviceName: props.agent.name,
    });

    const search = useEditorSearchActions({
        filePath: props.filePath,
        // The editor and its find panel exist only once the text loaded.
        hasEditor: contentQuery.isSuccess && !buffer.vaultFile.isLocked,
        isPreviewShown,
    });

    const statusMessage = getFileEditorStatus({
        readOnly: buffer.readOnly,
        isVaultLocked: buffer.vaultFile.isLocked,
        isLoading: contentQuery.isPending,
        loadError: contentQuery.isError ? contentQuery.error : undefined,
        isSaving: saveMutation.isPending,
        isSaved: saveMutation.isSuccess && !isDirty,
        saveError: saveMutation.isError ? saveMutation.error : undefined,
        isDirty,
    });

    return (
        <div className="flex min-h-0 flex-1 flex-col">
            <article
                aria-label="Editing panel"
                data-editor-full-window={fullWindow.isFullWindow}
                // Fixed positioning bypasses the page padding, so reserve the measured drawer height here too.
                className={cn(
                    "flex min-h-0 flex-1 flex-col overflow-hidden bg-surface shadow-2xl shadow-black/20",
                    fullWindow.isFullWindow &&
                        "fixed inset-x-0 top-0 bottom-[var(--bottom-chrome-height,0px)] z-[60]",
                )}
            >
                <FileEditHeader
                    readOnly={buffer.readOnly}
                    fileName={props.fileName}
                    statusMessage={statusMessage}
                    hasError={contentQuery.isError || saveMutation.isError}
                    isSaved={saveMutation.isSuccess && !isDirty}
                    canEdit={canEdit}
                    canDelete={canDelete}
                    isDirty={isDirty}
                    isSaving={saveMutation.isPending}
                    agent={props.agent}
                    filePath={props.filePath}
                    executable={props.executable === true && !buffer.readOnly}
                    preview={previewKind === null ? undefined : props.preview}
                    previewKind={previewKind}
                    isReloading={contentQuery.isFetching}
                    downloadUrl={props.downloadUrl}
                    isFullWindow={fullWindow.isFullWindow}
                    onSave={handleSave}
                    onDiscard={discardChanges.open}
                    onFindInFile={search.findInFile}
                    isInRepository={props.repositoryRoot !== null}
                    onSearchSelection={search.searchShownSelection}
                    onPreviewChange={previewControls.setPreview}
                    onToggleFullWindow={() => {
                        void fullWindow.toggle();
                    }}
                    onReload={reloadFile}
                    onDelete={() => setDeleteConfirmationOpen(true)}
                    languageServerMenu={languageServer.menu}
                />
                <FileEditBanners
                    agent={props.agent}
                    filePath={props.filePath}
                    buffer={buffer}
                    onSave={handleSave}
                />
                {languageServer.notices}
                {/* Inside the article, so it stays above the full-window editor. */}
                {buffer.systemdReload.toast}

                <div className="flex min-h-0 flex-1 flex-col">
                    {buffer.vaultFile.isLocked ? (
                        <VaultLockedPanel
                            fileName={props.fileName}
                            onUnlock={buffer.vaultFile.unlock}
                        />
                    ) : (
                        <FileEditorSurface
                            agentId={props.agent.id}
                            deviceName={props.agent.name}
                            imageUrl={imageUrl}
                            filePath={props.filePath}
                            repositoryRoot={props.repositoryRoot}
                            isPending={
                                contentQuery.isPending || !buffer.isStoredReady
                            }
                            error={
                                contentQuery.isError
                                    ? contentQuery.error
                                    : undefined
                            }
                            bufferKey={buffer.bufferKey}
                            deviceContent={contentQuery.data ?? ""}
                            stored={buffer.storedQuery.data ?? null}
                            previewContent={previewContent}
                            previewKind={previewKind}
                            fileName={props.fileName}
                            editable={canEdit}
                            vimMode={userState.vimMode}
                            vimConfig={userState.vimConfig}
                            wrapLines={userState.wrapEditorLines}
                            preview={isPreviewShown}
                            link={props.link}
                            reveal={buffer.reveal}
                            onBecameDirty={() => {
                                if (saveMutation.isSuccess)
                                    saveMutation.reset();

                                if (!buffer.readOnly) {
                                    keepOpen();
                                }
                            }}
                            // A revision is not the working file, so there is nothing to open.
                            onDoubleClick={
                                buffer.readOnly ? undefined : keepOpen
                            }
                            onFocus={reloadFile}
                            onSave={handleSave}
                            searchHandleRef={search.handleRef}
                            onClosePreview={previewControls.close}
                            gitGutter={gitGutter}
                            onSelectionChange={search.setSelectedText}
                            onSearchSelection={search.searchSelection}
                        />
                    )}
                </div>
            </article>
            {discardChanges.dialog}
            {deleteConfirmationOpen ? (
                <EditorDeleteDialog
                    agent={props.agent}
                    filePath={props.filePath}
                    fileName={props.fileName}
                    isDirty={isDirty}
                    onClose={() => setDeleteConfirmationOpen(false)}
                />
            ) : null}
        </div>
    );
}

/**
 * Reads the text the editor shows: the working file, or the committed file when a revision
 * is browsed. A revision has its own query key, so it never shares a buffer with the
 * working file, and only the query for the shown source runs.
 */
function useEditorContentQuery(props: {
    agent: Agent;
    filePath: string;
    revision?: string;
}) {
    const readOnly = props.revision !== undefined;
    const isVault = !readOnly && isVaultPath(props.filePath);
    const { vault } = rootRouteApi.useRouteContext();

    const vaultState = React.useSyncExternalStore(
        vault.subscribe,
        vault.getSnapshot,
    );

    const worktreeContentQuery = useQuery({
        ...fileContentQueryOptions(props.agent, props.filePath),
        enabled: !readOnly && !isVault,
    });

    // Shares the cache entry of `useVaultFile`, which also needs the revision.
    const vaultContentQuery = useQuery({
        ...vaultFileContentQueryOptions({
            agent: props.agent,
            path: props.filePath,
            vault,
            keyId: isVault ? vaultState.currentKeyId : null,
        }),
        select: (data) => data.content,
    });

    const revisionContentQuery = useQuery({
        ...gitRevisionContentQueryOptions(
            props.agent,
            props.filePath,
            props.revision ?? "",
        ),
        enabled: readOnly,
    });

    if (isVault) {
        return vaultContentQuery;
    }

    return readOnly ? revisionContentQuery : worktreeContentQuery;
}

/** Renders agent-verified images through the authenticated raw download URL. */
export function FileImageView(props: {
    agent: Agent;
    path: string;
    fileName: string;
    downloadUrl: string;
}) {
    return (
        <BrowserViewCard>
            <ViewCardHeader
                icon={<ImageIcon className="h-5 w-5" aria-hidden="true" />}
                eyebrow="Image"
                title={props.fileName}
                titleAriaLabel="File name"
                actions={
                    <PersistentPathActions
                        agent={props.agent}
                        path={props.path}
                        currentName={props.fileName}
                        entryType="file"
                        downloadUrl={props.downloadUrl}
                        downloadName={props.fileName}
                    />
                }
            />

            <div className="flex items-center justify-center p-4 @2xl:p-6">
                <img
                    src={props.downloadUrl}
                    alt={props.fileName}
                    className="max-h-[70vh] max-w-full rounded-xl object-contain"
                />
            </div>
        </BrowserViewCard>
    );
}
