import { isVaultPath } from "#ui/features/vault/vault-path.ts";
import type {
    EditorState,
    Extension,
    StateEffect,
    Text,
} from "@codemirror/state";
import type { EditorView, ViewUpdate } from "@codemirror/view";
import { MutationObserver } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import type { DeleteEditorBufferResponse } from "#bindings/DeleteEditorBufferResponse";
import type { PutEditorBufferRequest } from "#bindings/PutEditorBufferRequest";
import type { PutEditorBufferResponse } from "#bindings/PutEditorBufferResponse";
import type { ApiClient } from "#ui/api/api-client.ts";
import { HistoryEntryStore } from "#ui/state/history-entry-state.ts";
import { ExternalStore } from "#ui/utils/external-store.ts";
import {
    baseFromText,
    lineBreakOf,
    isDirtyAgainst,
    minimalChange,
    reconcileDeviceContent,
} from "./buffer-sync.ts";
import type { BufferBase, LineBreak } from "./buffer-sync.ts";
import type { EditorEngine } from "#ui/features/editor/codemirror/editor-engine.ts";
import type {
    EditorCallbacks,
    EditorSettings,
} from "#ui/features/editor/codemirror/editor-extensions.ts";
import type { EditorPosition } from "#ui/utils/editor-position.ts";
import { GIT_GUTTER_HIDDEN } from "#ui/features/editor/codemirror/git-line-marks.ts";
import type { GitGutterSource } from "#ui/features/editor/codemirror/git-line-marks.ts";
import { MAX_STORED_BUFFER_CHARS } from "./stored-buffer.ts";
import type {
    StoredBuffer,
    StoredBufferData,
    StoredScroll,
} from "./stored-buffer.ts";

/** What the editor chrome shows about one buffer. */
export type BufferStatus = {
    isDirty: boolean;
    /** Device text that changed under unsaved edits, or null without a conflict. */
    conflict: string | null;
};

/** Callbacks of the editor component currently showing the shared view. */
export type EditorHandlers = {
    onUpdate: (update: ViewUpdate) => void;
    onFocus: () => void;
    onSave: () => void;
    /** The first edit that makes a clean buffer dirty, which opens the file. */
    onBecameDirty: () => void;
    /**
     * The shown state was swapped without a view update (discard or an adopted server copy),
     * so chrome mirroring the selection must re-read it instead of keeping the old one.
     */
    onStateReplaced: (state: EditorState) => void;
};

/** Where a link or request asks to go, and the entry that asked, so it applies only once. */
export type LineTarget = { position: EditorPosition; entry: string };

/**
 * The places a shown file is asked to go to. `link` comes from a URL's fragment and `reveal`
 * from the open files list, when the file was opened from a diff or search result without
 * going to it. Each is applied once, remembered by its own entry in the buffer, and a link
 * wins over a reveal because following a link is the newer, explicit choice.
 */
export type LineTargets = {
    /** The history entry on screen, whose remembered place wins over both (see `rememberPlace`). */
    entry: string;
    link: LineTarget | null;
    reveal: LineTarget | null;
};

/**
 * Where an open file's caret was when its buffer was written, and whether it had unsaved
 * edits. `appliedReveal` is the line request the buffer has already shown, so a caret written
 * before a newer request is shown cannot replace that request in the open files list.
 */
export type CaretReport = {
    key: string;
    line: number;
    appliedReveal: string | null;
    dirty: boolean;
};

/** Everything needed to show one file in the shared view. */
export type ActivateRequest = {
    container: HTMLElement;
    key: string;
    /** The file's path, so languages that depend on the directory, such as systemd drop-ins, are found. */
    fileName: string;
    deviceContent: string;
    stored: StoredBuffer | null;
    settings: EditorSettings;
    lineTargets: LineTargets;
    handlers: { readonly current: EditorHandlers };
};

/** The server calls the workspace makes, so tests can stand in for the API. */
export type EditorBufferApi = Pick<
    ApiClient,
    "putEditorBuffer" | "deleteEditorBuffer"
>;

/**
 * Debounce before a changed buffer is written, so typing sends one request per pause
 * instead of one per keystroke.
 */
const WRITE_DELAY_MS = 1000;

/** Delay before retrying a failed write, longer so an outage is not hammered. */
const RETRY_DELAY_MS = 5000;

/**
 * A browser `fetch` with `keepalive` may carry at most 64 KiB, so only smaller final writes
 * can be promised to outlive a closing page. The limit is in bytes, not characters.
 */
const KEEPALIVE_LIMIT_BYTES = 60 * 1024;

/** One buffer write, as the mutation that sends it sees it. */
type BufferWrite = {
    key: string;
    request: PutEditorBufferRequest;
    keepalive: boolean;
};

/** A caret position that survives small edits elsewhere in the file. */
type Place = { key: string; line: number; column: number };

/** Where a jump to a definition in the same file started, for `gb`. */
type FileJump = {
    /** The history entry it was made in, since a file can be on screen in several of them. */
    entry: string;
    key: string;
    /** Follows edits made after the jump while the file is shown. */
    position: number;
};

/** Writes a document out with the line ends of the buffer's file. */
function fileText(doc: Text, buffer: Pick<FileBuffer, "lineBreak">): string {
    return doc.sliceString(0, doc.length, buffer.lineBreak);
}

/** How many jumps within files are remembered, so a long session cannot grow the list. */
const MAX_FILE_JUMPS = 100;

/** One file's editor state while it is open or previewed. */
type FileBuffer = {
    key: string;
    fileName: string;
    /** The latest state; the shared view's state is newer while the buffer is shown. */
    state: EditorState;
    base: BufferBase;
    /** The device text last seen, which a discard or close restores. */
    device: Text;
    /** What ends the lines of that text, so a save keeps them as they are. */
    lineBreak: LineBreak;
    conflict: string | null;
    isDirty: boolean;
    /** The exact in-memory scroll position, restored when switching back. */
    scroll: StateEffect<unknown> | null;
    /** The serializable scroll position, for the server copy. */
    storedScroll: StoredScroll | null;
    /** The scroll position the last write carried, so leaving only rewrites a moved one. */
    writtenScroll: StoredScroll | null;
    lineEntry: string | null;
    /** The open files list's line request already applied. */
    revealEntry: string | null;
    /** The server version this tab last wrote or adopted, or null if it has none. */
    lastSeenVersion: number | null;
    /** Document or selection changes the server has not been sent yet. */
    unsynced: boolean;
    /**
     * What the Git gutter shows. Kept beside the state because a discard or an adopted server
     * copy builds a new state, which must get the gutter back.
     */
    gitGutter: GitGutterSource;
    /** Connects the file to its language server, kept here for the same reason; null for none. */
    languageServer: Extension | null;
};

/**
 * Owns the single CodeMirror view of the page and the buffers of open files.
 *
 * The workspace exists for the whole page, but CodeMirror is only loaded once an editor is
 * about to show a file (`loadEngine`), because most pages never edit anything. Buffers and the
 * view only exist after that, so every path that touches them can rely on the loaded engine.
 *
 * Only one `EditorView` ever exists. Switching files saves the outgoing state and scroll
 * snapshot in its buffer and swaps the incoming buffer's state in with `setState`, so each
 * open file keeps its own caret, selection, scroll position and undo history without
 * several CodeMirror instances. The view's DOM moves to whichever editor component is
 * mounted; it outlives routes like the terminal sessions do.
 *
 * Open files' buffers are written to the server, so a user can leave one computer and
 * continue on another exactly where they were. The server copy is last-writer-wins, since one
 * user works from one computer at a time. Reading it is the only thing that may move the
 * caret, and only when the copy is newer than anything this tab wrote or adopted and this tab
 * has no unwritten changes, so the caret never jumps under the user.
 */
export class EditorWorkspace extends ExternalStore<
    ReadonlyMap<string, BufferStatus>
> {
    private readonly buffers = new Map<string, FileBuffer>();
    /** CodeMirror's half of the workspace, null until the first editor loaded it. */
    private engine: EditorEngine | null = null;
    private engineLoad: Promise<void> | null = null;
    private readonly callbacks: EditorCallbacks;
    private readonly timers = new Map<string, number>();
    /** The server request chain of each key, so its writes and its delete never overlap. */
    private readonly requests = new Map<string, Promise<void>>();
    /** Where a jump to another file left each history entry; see `rememberPlace`. */
    private readonly places = new HistoryEntryStore<Place>();
    /** Jumps within files that `gb` has not returned from yet, oldest first. */
    private fileJumps: FileJump[] = [];
    /** The history entry on screen, which jumps within its file belong to. */
    private shownEntry = "";
    private readonly documentListeners = new Set<() => void>();
    private openKeys = new Set<string>();
    private view: EditorView | null = null;
    private activeKey: string | null = null;
    private handlers: { readonly current: EditorHandlers } | null = null;
    private settings: EditorSettings | null = null;
    /**
     * The buffer a keyboard action asked to focus once it is shown. The request outlives a
     * navigation, because the file's editor only mounts after the route has loaded it.
     */
    private focusRequest: string | null = null;
    /** A scroll requested on activation that the view has not applied yet. */
    private pendingScroll: StateEffect<unknown> | null = null;
    /** Sends buffer writes as query mutations, so they show up like every other write. */
    private readonly writes: MutationObserver<
        PutEditorBufferResponse,
        Error,
        BufferWrite
    >;

    private readonly deletes: MutationObserver<
        DeleteEditorBufferResponse,
        Error,
        string
    >;

    private readonly onCaretLine: (caret: CaretReport) => void;
    private readonly saveInBackground: (
        keys: string[],
    ) => Promise<string | null>;
    private readonly leaveDefinition: () => boolean;

    /**
     * Wires CodeMirror callbacks to whichever editor component is mounted at call time.
     * `onCaretLine` hears an open file's caret line whenever its buffer is written, so the
     * open files list can show where each file was left without loading the buffers.
     * `saveInBackground` saves files that are not shown, for `:wall`: the workspace knows
     * which buffers have unsaved edits but not the devices they belong to. It resolves to a
     * message for the user, or null when there is nothing to say.
     * `leaveDefinition` goes back in the browser history if a jump from another file opened the
     * entry on screen, and returns whether it did, as only the router knows the history.
     */
    constructor(
        api: EditorBufferApi,
        queryClient: QueryClient,
        hooks: {
            onCaretLine?: (caret: CaretReport) => void;
            saveInBackground?: (keys: string[]) => Promise<string | null>;
            leaveDefinition?: () => boolean;
        } = {},
    ) {
        super(new Map());
        this.onCaretLine = hooks.onCaretLine ?? (() => undefined);
        this.saveInBackground =
            hooks.saveInBackground ?? (() => Promise.resolve(null));
        this.leaveDefinition = hooks.leaveDefinition ?? (() => false);

        this.writes = new MutationObserver(queryClient, {
            mutationFn: (write: BufferWrite) =>
                api.putEditorBuffer(write.key, write.request, write.keepalive),
        });

        this.deletes = new MutationObserver(queryClient, {
            mutationFn: (key: string) => api.deleteEditorBuffer(key),
        });

        this.callbacks = {
            onUpdate: (update) => this.onViewUpdate(update),
            onFocus: () => this.handlers?.current.onFocus(),
            onSave: () => {
                this.handlers?.current.onSave();
                this.view?.focus();
            },
            onSaveAll: () => {
                // The shown file saves through its editor, which also handles encrypted files.
                this.handlers?.current.onSave();
                this.view?.focus();
                void this.saveOthers();
            },
            onGoBack: () => this.goBack(),
            onLanguageLoaded: () => this.reconfigure(),
        };
    }

    /**
     * Loads CodeMirror for the first editor of the page. The editor component suspends on the
     * returned promise, which is the same one for every caller, so that `activate` can stay
     * synchronous. A failed load is forgotten, so the next editor tries again.
     */
    loadEngine(): Promise<void> {
        if (this.engineLoad !== null) {
            return this.engineLoad;
        }

        const load =
            import("#ui/features/editor/codemirror/editor-engine.ts").then(
                (module) => {
                    this.engine ??= new module.EditorEngine(this.callbacks);
                },
            );

        load.catch(() => {
            if (this.engineLoad === load) {
                this.engineLoad = null;
            }
        });

        this.engineLoad = load;

        return load;
    }

    /** The engine is loaded before any buffer or view exists, which precedes every use. */
    private requireEngine(): EditorEngine {
        if (this.engine === null) {
            throw new Error("The editor is used before CodeMirror loaded");
        }

        return this.engine;
    }

    /**
     * Writes pending buffers and moved scroll positions when the page is hidden or closed:
     * that is the moment the user may walk to another computer.
     */
    start(target: Window) {
        target.addEventListener("pagehide", () => this.flush());

        // An encrypted file's draft is never stored on the server, so it lives only in this page,
        // whether or not its editor is shown; leaving would lose it.
        target.addEventListener("beforeunload", (event) => {
            if (this.hasDirtyVaultBuffer()) {
                event.preventDefault();
            }
        });

        target.document.addEventListener("visibilitychange", () => {
            if (target.document.visibilityState === "hidden") {
                this.flush();
            }
        });
    }

    /** Subscribes to document changes, for views that render the text (markdown preview). */
    readonly subscribeDocument = (listener: () => void) => {
        this.documentListeners.add(listener);

        return () => {
            this.documentListeners.delete(listener);
        };
    };

    /** The current text of a buffer, or an empty string if it is not loaded. */
    text(key: string): string {
        const buffer = this.buffers.get(key);

        return buffer === undefined
            ? ""
            : this.currentState(buffer).doc.toString();
    }

    /** The current text of a buffer as its file should hold it, or an empty string. */
    textToSave(key: string): string {
        const buffer = this.buffers.get(key);

        return buffer === undefined
            ? ""
            : fileText(this.currentState(buffer).doc, buffer);
    }

    /** The current document of a buffer, or null if it is not loaded. */
    document(key: string): Text | null {
        const buffer = this.buffers.get(key);

        return buffer === undefined ? null : this.currentState(buffer).doc;
    }

    /** Whether any encrypted file has edits that exist only in this page. */
    private hasDirtyVaultBuffer(): boolean {
        return [...this.buffers.values()].some(
            (buffer) => buffer.isDirty && isVaultPath(buffer.key),
        );
    }

    /** Whether a loaded buffer has unsaved edits; undefined when it is not in memory. */
    isDirty(key: string): boolean | undefined {
        return this.buffers.get(key)?.isDirty;
    }

    /**
     * Records which files are open. Buffers of closed files are dropped (except the one on
     * screen, which becomes a preview), and a file opened by its first edit gets written.
     */
    setOpenKeys(keys: readonly string[]) {
        this.openKeys = new Set(keys);

        for (const buffer of this.buffers.values()) {
            if (this.openKeys.has(buffer.key)) {
                if (buffer.unsynced) {
                    this.schedule(buffer.key, WRITE_DELAY_MS);
                }
            } else {
                window.clearTimeout(this.timers.get(buffer.key));
                this.timers.delete(buffer.key);

                if (buffer.key !== this.activeKey) {
                    this.buffers.delete(buffer.key);
                }
            }
        }

        this.publishStatuses();
    }

    /**
     * Shows a file in the shared view, creating its buffer from memory, the server copy or the
     * device text, and restoring its scroll position or applying a new line target.
     */
    activate(request: ActivateRequest): EditorView {
        const view = this.ensureView(request.settings);

        if (view.dom.parentElement !== request.container) {
            request.container.append(view.dom);
        }

        if (this.activeKey !== null && this.activeKey !== request.key) {
            this.stashActive();
        }

        this.handlers = request.handlers;
        this.settings = request.settings;

        const buffer =
            this.buffers.get(request.key) ?? this.createBuffer(request);

        this.buffers.set(request.key, buffer);
        this.dropPreviews(request.key);
        this.activeKey = request.key;
        this.shownEntry = request.lineTargets.entry;
        view.setState(buffer.state);
        this.reconfigure();
        this.receiveStored(request.key, request.stored);
        this.applyDeviceContent(request.key, request.deviceContent);
        this.restoreScroll(buffer, request.lineTargets);
        this.publishStatuses();
        this.notifyDocument();

        return view;
    }

    /** Detaches the view from a component that unmounts, keeping the buffer for later. */
    deactivate(container: HTMLElement) {
        const view = this.view;

        if (view === null || view.dom.parentElement !== container) {
            return;
        }

        this.stashActive();
        view.dom.remove();
        this.activeKey = null;
        this.handlers = null;
    }

    /**
     * Asks for a buffer's editor to take focus the next time it is shown, so keyboard users
     * can keep typing after switching files or leaving a preview without reaching for the
     * mouse. A buffer already on screen takes focus at once, because navigating to the file
     * it shows remounts nothing that would settle the request. One behind a preview keeps
     * the request until the preview closes.
     */
    requestFocus(key: string) {
        if (this.isShown(key) && this.view?.dom.checkVisibility() === true) {
            this.focusRequest = null;
            this.view.focus();

            return;
        }

        this.focusRequest = key;
    }

    /**
     * Settles the pending focus request once a buffer's editor is mounted. The request is used
     * up either way: a file that opened behind a preview keeps the preview readable instead
     * of focusing a hidden editor later.
     */
    takeFocusRequest(key: string, isVisible: boolean) {
        if (this.focusRequest !== key) {
            return;
        }

        this.focusRequest = null;

        if (isVisible && this.isShown(key)) {
            this.view?.focus();
        }
    }

    /**
     * Remembers the shown file's caret for the history entry a jump leaves. A file that was only
     * opened for reading loses its buffer once another one is shown, and its link's position, if any,
     * is where the reader came in and not where they left, so Back needs this to return to the
     * line of the jump. Returns the file's key, or null when no file is shown.
     */
    rememberPlace(entry: string): string | null {
        if (this.activeKey === null || this.view === null) {
            return null;
        }

        const head = this.view.state.selection.main.head;
        const line = this.view.state.doc.lineAt(head);
        this.places.set(entry, {
            key: this.activeKey,
            line: line.number,
            column: head - line.from,
        });

        return this.activeKey;
    }

    /**
     * Returns from the last jump to a definition: to its start within the file while this
     * history entry has such jumps, and otherwise back to the file the jump came from.
     */
    private goBack() {
        if (this.view === null) {
            return;
        }

        const jump = this.fileJumps
            .filter(
                ({ entry, key }) =>
                    entry === this.shownEntry && key === this.activeKey,
            )
            .at(-1);

        if (jump !== undefined) {
            this.fileJumps = this.fileJumps.filter((other) => other !== jump);
            this.requireEngine().moveCaretTo(this.view, jump.position);
        } else if (!this.leaveDefinition()) {
            this.requireEngine().showVimMessage(
                this.view,
                "No definition jump to go back from",
            );
        }
    }

    /**
     * Keeps the starts of jumps within the shown file: moves them along with edits, and adds
     * one when the caret went to a definition.
     */
    private trackFileJumps(update: ViewUpdate, key: string) {
        if (update.docChanged) {
            for (const jump of this.fileJumps) {
                if (jump.key === key) {
                    // A hidden file may have shrunk without its jumps hearing of it.
                    jump.position = update.changes.mapPos(
                        Math.min(jump.position, update.startState.doc.length),
                    );
                }
            }
        }

        const from = update.startState.selection.main.head;

        // On the definition itself nothing moves, so there is nothing to return from.
        if (
            from !== update.state.selection.main.head &&
            update.transactions.some((transaction) =>
                transaction.isUserEvent("select.definition"),
            )
        ) {
            this.fileJumps.push({
                entry: this.shownEntry,
                key,
                position: from,
            });
            this.fileJumps = this.fileJumps.slice(-MAX_FILE_JUMPS);
        }
    }

    /**
     * Follows a link to a position or a line request of the open files list to the file already on
     * screen. A target is applied once per entry, so re-rendering or coming back to the same
     * history entry keeps the user's place.
     */
    goToTarget(key: string, lineTargets: LineTargets) {
        const buffer = this.buffers.get(key);

        if (this.isShown(key)) {
            this.shownEntry = lineTargets.entry;
        }

        if (
            buffer !== undefined &&
            this.isShown(key) &&
            (pendingLineTarget(buffer, lineTargets) !== null ||
                this.places.get(lineTargets.entry)?.key === key)
        ) {
            this.restoreScroll(buffer, lineTargets);
        }
    }

    /**
     * Shows, hides or fills a buffer's Git gutter. A buffer that is not on screen gets it when
     * it is activated next.
     */
    setGitGutter(key: string, source: GitGutterSource) {
        const buffer = this.buffers.get(key);

        if (buffer === undefined || buffer.gitGutter === source) {
            return;
        }

        buffer.gitGutter = source;

        if (this.isShown(key)) {
            this.reconfigure();
        }
    }

    /**
     * Connects a buffer to its language server, or disconnects it with null. A buffer that is
     * not on screen gets the extension when it is activated next. Encrypted files are refused
     * here too, so no caller can hand their plaintext to a process on the device.
     */
    setLanguageServer(key: string, extension: Extension | null) {
        const buffer = this.buffers.get(key);

        if (
            buffer === undefined ||
            buffer.languageServer === extension ||
            isVaultPath(key)
        ) {
            return;
        }

        buffer.languageServer = extension;

        if (this.isShown(key)) {
            this.reconfigure();
        }
    }

    /** Brings the shown buffer up to date with changed preferences. */
    applySettings(settings: EditorSettings) {
        this.settings = settings;
        this.reconfigure();
    }

    /**
     * Applies device text to a buffer under the conflict rule: a clean buffer takes it as a
     * minimal change outside the undo history, a dirty one keeps its text and records a
     * conflict when the device moved away from the text the edits are based on.
     */
    applyDeviceContent(key: string, content: string) {
        const buffer = this.buffers.get(key);

        if (buffer === undefined) {
            return;
        }

        const device = this.requireEngine().text(content);
        buffer.device = device;
        buffer.lineBreak = lineBreakOf(content);

        const action = reconcileDeviceContent(
            this.currentState(buffer).doc,
            buffer.base,
            device,
        );

        if (action.kind === "unchanged" || action.kind === "conflict") {
            // A base known only by hash after a reload becomes known text once it matches.
            if (action.kind === "unchanged") {
                buffer.base = { text: device, hash: buffer.base.hash };
            }

            // Edits stay based on the old text, so a conflict holds until saved or discarded.
            this.setConflict(
                buffer,
                action.kind === "conflict" ? content : null,
            );
            this.refreshDirty(buffer);

            return;
        }

        buffer.base = baseFromText(device);
        this.setConflict(buffer, null);

        if (action.kind === "apply") {
            const spec = this.requireEngine().outsideHistory(action.changes);

            if (this.isShown(key) && this.view !== null) {
                this.view.dispatch(spec);
            } else {
                buffer.state = buffer.state.update(spec).state;
                this.markChanged(buffer);
            }
        }

        this.refreshDirty(buffer);
    }

    /**
     * Adopts the server copy when another computer wrote it: its version is newer than any
     * this tab wrote or adopted, and this tab has nothing unwritten. Local changes win over
     * a copy that arrives after them; their next write replaces it. Versions only grow, so a
     * slow read that returns after this tab's own newer write is ignored too.
     */
    receiveStored(key: string, stored: StoredBuffer | null) {
        const buffer = this.buffers.get(key);

        if (
            buffer === undefined ||
            stored === null ||
            buffer.unsynced ||
            this.requests.has(key) ||
            (buffer.lastSeenVersion !== null &&
                stored.version <= buffer.lastSeenVersion)
        ) {
            return;
        }

        const state = this.stateFromStored(stored.data, buffer.fileName);

        if (state === null) {
            return;
        }

        buffer.state = state;
        buffer.lastSeenVersion = stored.version;
        buffer.storedScroll = stored.data.scroll;
        buffer.writtenScroll = stored.data.scroll;
        buffer.scroll = null;
        buffer.lineEntry = stored.data.lineEntry;
        buffer.revealEntry = stored.data.revealEntry;
        buffer.base = { text: null, hash: stored.data.baseHash };

        if (this.isShown(key) && this.view !== null) {
            this.replaceShownState(this.view, state);
            this.restoreScroll(buffer, NO_LINE_TARGETS);
        }

        // The copy may be based on other device text than this tab last saw.
        this.applyDeviceContent(key, fileText(buffer.device, buffer));
        this.notifyDocument();
    }

    /**
     * Makes device text the base the buffer's edits are compared against: after a save the
     * buffer is clean again, and after "Keep my changes" the edits stay dirty but no longer
     * conflict, so the warning returns only if the device changes once more.
     */
    rebase(key: string, content: string) {
        const buffer = this.buffers.get(key);

        if (buffer === undefined) {
            return;
        }

        buffer.device = this.requireEngine().text(content);
        buffer.lineBreak = lineBreakOf(content);
        buffer.base = baseFromText(buffer.device);
        this.setConflict(buffer, null);
        this.refreshDirty(buffer);
        this.markChanged(buffer);
    }

    /**
     * Throws away unsaved edits for the given device text. The undo history starts over,
     * since undoing into text that was explicitly discarded would bring it back by accident.
     */
    discard(key: string, content: string) {
        const buffer = this.buffers.get(key);

        if (buffer === undefined) {
            return;
        }

        const previous = this.currentState(buffer).selection.main.head;
        const state = this.createState(buffer.fileName, content, previous);
        buffer.state = state;
        buffer.device = state.doc;
        buffer.lineBreak = lineBreakOf(content);
        buffer.base = baseFromText(state.doc);
        this.setConflict(buffer, null);

        if (this.isShown(key) && this.view !== null) {
            const scroll = this.view.scrollSnapshot();
            this.replaceShownState(this.view, state);
            this.view.dispatch({ effects: scroll });
        }

        this.refreshDirty(buffer);
        this.markChanged(buffer);
        this.notifyDocument();
    }

    /**
     * The editor's "Discard changes" action: reverts unsaved edits to the newest device text
     * this tab has seen, which is also the conflicting text when the device changed under the
     * edits. Unlike a close, the revert is an ordinary edit in the undo history, so a
     * mistaken click can be taken back with undo. The file stays open, so its clean copy is
     * written right away instead of after the debounce, or a reload right after would bring
     * the discarded edits back.
     */
    discardToDevice(key: string) {
        const buffer = this.buffers.get(key);

        if (buffer === undefined) {
            return;
        }

        const doc = this.currentState(buffer).doc;
        buffer.base = baseFromText(buffer.device);
        this.setConflict(buffer, null);

        if (!doc.eq(buffer.device)) {
            const spec = { changes: minimalChange(doc, buffer.device) };

            // The shown view reports the change through its update listener.
            if (this.isShown(key) && this.view !== null) {
                this.view.dispatch(spec);
            } else {
                buffer.state = buffer.state.update(spec).state;
                this.markChanged(buffer);
                this.notifyDocument();
            }
        }

        this.refreshDirty(buffer);
        buffer.unsynced = true;
        this.schedule(key, 0);
    }

    /**
     * Closes a file: its stored copy is deleted (after any write still in flight), its edits
     * are discarded, and a buffer on screen stays as a clean preview while others are
     * dropped. The server also deletes copies of files missing from the open files list.
     */
    close(key: string) {
        const buffer = this.buffers.get(key);
        this.openKeys.delete(key);
        window.clearTimeout(this.timers.get(key));
        this.timers.delete(key);

        this.enqueue(key, async () => {
            await this.deletes.mutate(key).catch(() => undefined);
        });

        if (buffer !== undefined) {
            buffer.lastSeenVersion = null;

            if (this.isShown(key)) {
                this.discard(key, fileText(buffer.device, buffer));
            } else {
                this.buffers.delete(key);
            }

            buffer.unsynced = false;
        }

        this.publishStatuses();
    }

    /**
     * Writes every open buffer with unwritten changes now, also when only its scroll position
     * moved, for a page that is hidden or going away.
     */
    flush() {
        const shown =
            this.activeKey === null
                ? undefined
                : this.buffers.get(this.activeKey);

        if (shown !== undefined) {
            this.stashScroll(shown);
        }

        for (const buffer of this.buffers.values()) {
            // Buffers switched away from stashed their scroll at that moment, so they count too.
            const scrolled = !sameScroll(
                buffer.storedScroll,
                buffer.writtenScroll,
            );

            if (
                this.openKeys.has(buffer.key) &&
                (buffer.unsynced || scrolled)
            ) {
                window.clearTimeout(this.timers.get(buffer.key));
                this.timers.delete(buffer.key);
                this.enqueue(buffer.key, () => this.write(buffer.key, true));
            }
        }
    }

    /** Creates the one view lazily, so pages without an editor never build it. */
    private ensureView(settings: EditorSettings) {
        if (this.view === null) {
            this.settings = settings;
            this.view = this.requireEngine().createView(settings);
        }

        return this.view;
    }

    /** Builds a fresh state for a file with the shared extensions. */
    private createState(fileName: string, content: string, head: number) {
        return this.requireEngine().createState(
            { fileName, content, head },
            this.requireSettings(),
        );
    }

    /** The settings are known once anything was activated, which precedes every use. */
    private requireSettings(): EditorSettings {
        if (this.settings === null) {
            throw new Error("Editor settings are not known before activation");
        }

        return this.settings;
    }

    /** Restores CodeMirror JSON, or null if it does not fit the current editor. */
    private stateFromStored(data: StoredBufferData, fileName: string) {
        return this.requireEngine().stateFromStored(
            data,
            fileName,
            this.requireSettings(),
        );
    }

    /** Creates the buffer of a file shown for the first time in this tab. */
    private createBuffer(request: ActivateRequest): FileBuffer {
        const device = this.requireEngine().text(request.deviceContent);

        const restored =
            request.stored === null
                ? null
                : this.stateFromStored(request.stored.data, request.fileName);

        const buffer: FileBuffer = {
            key: request.key,
            fileName: request.fileName,
            state:
                restored ??
                this.createState(request.fileName, request.deviceContent, 0),
            base: baseFromText(device),
            device,
            lineBreak: lineBreakOf(request.deviceContent),
            conflict: null,
            isDirty: false,
            scroll: null,
            storedScroll: null,
            writtenScroll: null,
            lineEntry: null,
            revealEntry: null,
            lastSeenVersion: null,
            unsynced: false,
            gitGutter: GIT_GUTTER_HIDDEN,
            languageServer: null,
        };

        if (request.stored !== null && restored !== null) {
            const data = request.stored.data;
            buffer.base = { text: null, hash: data.baseHash };
            buffer.isDirty = data.dirty;
            buffer.storedScroll = data.scroll;
            buffer.writtenScroll = data.scroll;
            buffer.lineEntry = data.lineEntry;
            buffer.revealEntry = data.revealEntry;
            buffer.lastSeenVersion = request.stored.version;
        }

        return buffer;
    }

    /** Drops the previous preview, since only open files keep their buffers. */
    private dropPreviews(activeKey: string) {
        for (const key of this.buffers.keys()) {
            if (key !== activeKey && !this.openKeys.has(key)) {
                this.buffers.delete(key);
            }
        }
    }

    /** Saves the shown buffer's state and scroll position before it leaves the view. */
    private stashActive() {
        const buffer =
            this.activeKey === null
                ? undefined
                : this.buffers.get(this.activeKey);

        if (buffer !== undefined && this.view !== null) {
            buffer.state = this.view.state;
            this.stashScroll(buffer);
        }
    }

    /**
     * Captures the shown buffer's scroll position without writing it; leaving the page writes
     * it. A scroll requested on activation but not applied yet (the component unmounted
     * before the view measured) is kept instead of the top.
     */
    private stashScroll(buffer: FileBuffer) {
        const view = this.view;

        if (
            view === null ||
            !this.isShown(buffer.key) ||
            !view.dom.isConnected
        ) {
            return;
        }

        buffer.scroll = this.pendingScroll ?? view.scrollSnapshot();

        if (this.pendingScroll === null) {
            buffer.storedScroll = storedScrollOf(view);
        }
    }

    /**
     * Applies a new line target once per entry, and otherwise brings back where the buffer
     * was scrolled, so returning to a file never jumps away from the user's place.
     */
    private restoreScroll(buffer: FileBuffer, lineTargets: LineTargets) {
        const view = this.view;

        if (view === null) {
            return;
        }

        const place = this.places.get(lineTargets.entry);

        if (place?.key === buffer.key) {
            // The place is newer than the link that opened the entry, which is thus done.
            buffer.lineEntry = lineTargets.link?.entry ?? buffer.lineEntry;
        }

        let effect: StateEffect<unknown> | null = null;
        const target = pendingLineTarget(buffer, lineTargets);

        const isElsewhere =
            place?.key === buffer.key &&
            view.state.doc.lineAt(view.state.selection.main.head).number !==
                place.line;

        if (target === null && place !== undefined && isElsewhere) {
            effect = this.requireEngine().moveCaretToPlace(view, place);
        } else if (target !== null) {
            // A link supersedes a pending reveal, so both count as applied. The caret move
            // marks the buffer changed, so the applied entries are written too.
            if (lineTargets.link !== null) {
                buffer.lineEntry = lineTargets.link.entry;
            }

            if (lineTargets.reveal !== null) {
                buffer.revealEntry = lineTargets.reveal.entry;
            }

            effect = this.requireEngine().goToPosition(view, target.position);
        } else if (buffer.scroll !== null) {
            effect = buffer.scroll;
            view.dispatch({ effects: effect });
        } else if (buffer.storedScroll !== null) {
            effect = this.requireEngine().scrollToStored(
                view,
                buffer.storedScroll,
            );
        }

        this.pendingScroll = effect;

        if (effect !== null) {
            view.requestMeasure({
                read: () => null,
                write: () => {
                    this.pendingScroll = null;
                },
            });
        }
    }

    /**
     * Swaps a new state into the shown view. `setState` emits no view update, so the chrome
     * is told directly, or it would keep offering the replaced selection.
     */
    private replaceShownState(view: EditorView, state: EditorState) {
        view.setState(state);
        this.reconfigure();
        this.handlers?.current.onStateReplaced(view.state);
    }

    /**
     * Matches the shown state's compartments to the current preferences, its buffer's Git
     * gutter and its language server, which every state swapped into the view passes through.
     */
    private reconfigure() {
        if (
            this.engine === null ||
            this.view === null ||
            this.settings === null
        ) {
            return;
        }

        const configuration = this.engine.configuration;

        const shown =
            this.activeKey === null
                ? undefined
                : this.buffers.get(this.activeKey);

        const effects = [
            ...configuration.settingsEffects(this.view.state, this.settings),
            ...configuration.languageEffects(this.view.state),
            ...(shown === undefined
                ? []
                : [
                      ...configuration.gitGutterEffects(
                          this.view.state,
                          shown.gitGutter,
                      ),
                      ...configuration.languageServerEffects(
                          this.view.state,
                          shown.languageServer,
                      ),
                  ]),
        ];

        if (effects.length > 0) {
            this.view.dispatch({ effects });
        }
    }

    /** Keeps the shown buffer current and decides what a change means for saving and syncing. */
    private onViewUpdate(update: ViewUpdate) {
        const buffer =
            this.activeKey === null
                ? undefined
                : this.buffers.get(this.activeKey);

        if (buffer === undefined || update.view !== this.view) {
            return;
        }

        buffer.state = update.state;
        this.trackFileJumps(update, buffer.key);

        if (update.docChanged) {
            const wasDirty = buffer.isDirty;
            this.refreshDirty(buffer);
            this.notifyDocument();

            if (!wasDirty && buffer.isDirty) {
                this.handlers?.current.onBecameDirty();
            }
        }

        // Scrolling alone never writes; leaving the page carries the scroll position.
        if (update.docChanged || update.selectionSet) {
            this.markChanged(buffer);
        }

        this.handlers?.current.onUpdate(update);
    }

    /** Notes a change the server has not seen and debounces its write. */
    private markChanged(buffer: FileBuffer) {
        buffer.unsynced = true;
        this.schedule(buffer.key, WRITE_DELAY_MS);
    }

    /** Recomputes the dirty flag and announces it when it flips. */
    private refreshDirty(buffer: FileBuffer) {
        const isDirty = isDirtyAgainst(
            this.currentState(buffer).doc,
            buffer.base,
        );

        if (isDirty !== buffer.isDirty) {
            buffer.isDirty = isDirty;
            this.publishStatuses();
        }
    }

    /** Updates the conflict text and announces a change. */
    private setConflict(buffer: FileBuffer, conflict: string | null) {
        if (buffer.conflict !== conflict) {
            buffer.conflict = conflict;
            this.publishStatuses();
        }
    }

    /**
     * Saves the open files with unsaved edits that are not shown, and reports the outcome
     * in the editor the way Vim reports command results.
     */
    private async saveOthers() {
        const keys = [...this.buffers.values()].flatMap((buffer) =>
            buffer.isDirty &&
            this.openKeys.has(buffer.key) &&
            !this.isShown(buffer.key)
                ? [buffer.key]
                : [],
        );

        if (keys.length === 0) {
            return;
        }

        const message = await this.saveInBackground(keys);

        if (message !== null && this.view !== null) {
            this.requireEngine().showVimMessage(this.view, message);
        }
    }

    /** Whether a buffer is the one in the view right now. */
    private isShown(key: string) {
        return this.activeKey === key;
    }

    /** The newest state of a buffer, which is the view's while it is shown. */
    private currentState(buffer: FileBuffer) {
        return this.isShown(buffer.key) && this.view !== null
            ? this.view.state
            : buffer.state;
    }

    /**
     * Debounces a write of an open file's buffer. Encrypted files are never written (see
     * `write`), so they are not scheduled either.
     */
    private schedule(key: string, delay: number) {
        if (!this.openKeys.has(key) || isVaultPath(key)) {
            return;
        }

        window.clearTimeout(this.timers.get(key));

        this.timers.set(
            key,
            window.setTimeout(() => {
                this.timers.delete(key);
                this.enqueue(key, () => this.write(key, false));
            }, delay),
        );
    }

    /**
     * Runs one server request of a key after the previous one, so a second write waits for
     * the first instead of racing it, and a delete lands after any write still in flight.
     */
    private enqueue(key: string, request: () => Promise<void>) {
        const next = (this.requests.get(key) ?? Promise.resolve()).then(
            request,
        );

        this.requests.set(key, next);

        void next.finally(() => {
            if (this.requests.get(key) === next) {
                this.requests.delete(key);
            }
        });
    }

    /**
     * Writes one buffer as it is now and remembers the version the server gave it, so this
     * tab never adopts its own write. A failed write is retried later.
     */
    private async write(key: string, keepalive: boolean) {
        const buffer = this.buffers.get(key);

        // Every write path ends here, so this is the one check that keeps an encrypted file's
        // plaintext draft in the browser.
        if (
            buffer === undefined ||
            !this.openKeys.has(key) ||
            isVaultPath(key)
        ) {
            return;
        }

        const state = this.currentState(buffer);
        this.onCaretLine({
            key,
            line: state.doc.lineAt(state.selection.main.head).number,
            appliedReveal: buffer.revealEntry,
            dirty: buffer.isDirty,
        });
        const data = this.serialize(buffer);
        buffer.unsynced = false;

        if (data === null) {
            return;
        }

        const bodyBytes = new TextEncoder().encode(JSON.stringify(data)).length;

        try {
            const response = await this.writes.mutate({
                key,
                request: { data },
                keepalive: keepalive && bodyBytes < KEEPALIVE_LIMIT_BYTES,
            });

            if (this.buffers.get(key) === buffer && this.openKeys.has(key)) {
                buffer.lastSeenVersion = response.version;
                buffer.writtenScroll = data.scroll;
            }
        } catch {
            if (this.buffers.get(key) === buffer && this.openKeys.has(key)) {
                buffer.unsynced = true;
                this.schedule(key, RETRY_DELAY_MS);
            }
        }
    }

    /**
     * Turns a buffer into its stored form, with the scroll position read from the view when
     * it is shown. Oversized buffers drop their undo history first and are skipped if even
     * the document is too large.
     */
    private serialize(buffer: FileBuffer): StoredBufferData | null {
        const state = this.currentState(buffer);
        this.stashScroll(buffer);

        const data: StoredBufferData = {
            version: 1,
            state: this.requireEngine().storedState(state, true),
            baseHash: buffer.base.hash,
            scroll: buffer.storedScroll,
            lineEntry: buffer.lineEntry,
            revealEntry: buffer.revealEntry,
            dirty: buffer.isDirty,
        };

        if (JSON.stringify(data).length <= MAX_STORED_BUFFER_CHARS) {
            return data;
        }

        const withoutHistory = {
            ...data,
            state: this.requireEngine().storedState(state, false),
        };

        return JSON.stringify(withoutHistory).length <= MAX_STORED_BUFFER_CHARS
            ? withoutHistory
            : null;
    }

    /** Publishes every loaded buffer's status for the editor chrome. */
    private publishStatuses() {
        const statuses = new Map<string, BufferStatus>();

        for (const buffer of this.buffers.values()) {
            statuses.set(buffer.key, {
                isDirty: buffer.isDirty,
                conflict: buffer.conflict,
            });
        }

        this.publish(statuses);
    }

    /** Wakes views that render a buffer's text. */
    private notifyDocument() {
        for (const listener of this.documentListeners) {
            listener();
        }
    }
}

/** Shows a file where it was, for a state swapped in without any line to go to. */
const NO_LINE_TARGETS: LineTargets = { entry: "", link: null, reveal: null };

/**
 * The line a buffer should go to now: a link not applied yet, otherwise a line
 * request of the open files list not applied yet, otherwise none.
 */
function pendingLineTarget(
    buffer: FileBuffer,
    lineTargets: LineTargets,
): LineTarget | null {
    if (
        lineTargets.link !== null &&
        lineTargets.link.entry !== buffer.lineEntry
    ) {
        return lineTargets.link;
    }

    if (
        lineTargets.reveal !== null &&
        lineTargets.reveal.entry !== buffer.revealEntry
    ) {
        return lineTargets.reveal;
    }

    return null;
}

/** Reads the view's scroll position in the form stored on the server. */
function storedScrollOf(view: EditorView): StoredScroll {
    const target = view.scrollSnapshot().value;

    return { anchor: target.range.head, yMargin: target.yMargin };
}

/** Whether two stored scroll positions are the same place. */
function sameScroll(a: StoredScroll | null, b: StoredScroll | null) {
    return a?.anchor === b?.anchor && a?.yMargin === b?.yMargin;
}
