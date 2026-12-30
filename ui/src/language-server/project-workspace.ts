import { ChangeSet } from "@codemirror/state";
import type { Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { LSPPlugin, Workspace } from "@codemirror/lsp-client";
import type { LSPClient, WorkspaceFile } from "@codemirror/lsp-client";

import { isInsidePair, minimalChange } from "#ui/editor/buffer-sync";
import { DocumentDiagnostics } from "#ui/language-server/document-diagnostics";
import { fileUriFromPath, pathFromFileUri } from "#ui/language-server/files";

/** Reads the newest text of a loaded editor buffer, unsaved edits included. */
export type DocumentReader = (bufferKey: string) => Text | null;

/** One loaded buffer that belongs to the server's project. */
export type ProjectFile = {
    bufferKey: string;
    path: string;
    languageId: string;
};

/** A document open in the language server, with the view that shows it, if any. */
export type ProjectDocument = WorkspaceFile &
    ProjectFile & {
        view: EditorView | null;
        diagnostics: DocumentDiagnostics;
    };

/** One change `syncFiles` reports, named after the client's own unexported type. */
type DocumentUpdate = ReturnType<Workspace["syncFiles"]>[number];

/** Whether an offset of a document falls inside a character made of two UTF-16 halves. */
function splitsCharacter(doc: Text, offset: number): boolean {
    return isInsidePair(
        doc.sliceString(Math.max(0, offset - 1), offset + 1),
        Math.min(offset, 1),
    );
}

/**
 * Whether every edit replaces whole characters by whole characters. An editor command such as
 * Vim's `r` can work on one half of an emoji, and rust-analyzer exits on such an edit.
 */
function editsWholeCharacters(
    before: Text,
    after: Text,
    changes: ChangeSet,
): boolean {
    let isWhole = true;

    changes.iterChanges((...[fromA, toA, fromB, toB, inserted]) => {
        isWhole &&=
            !splitsCharacter(before, fromA) &&
            !splitsCharacter(before, toA) &&
            !splitsCharacter(after, fromB) &&
            !splitsCharacter(after, toB) &&
            !/\p{Surrogate}/u.test(inserted.toString());
    }, true);

    return isWhole;
}

/**
 * The documents a server knows. The library's default workspace opens and closes a document
 * with its view, but redoor's one view swaps the states of many files, so here a document
 * follows its editor buffer instead: it stays open while another file is shown, and the server
 * sees the unsaved text of every loaded file of the project.
 */
export class ProjectWorkspace extends Workspace {
    files: ProjectDocument[] = [];
    /** Kept after a document closes, so a reopened one never goes back to an old version. */
    private readonly versions = new Map<string, number>();

    /** `onShown` hears when a view starts showing an open document. */
    constructor(
        client: LSPClient,
        private readonly readDocument: DocumentReader,
        private readonly onShown: (file: ProjectDocument) => void,
    ) {
        super(client);
    }

    /** Finds a document by path, because servers escape URIs in their own ways. */
    override getFile(uri: string): ProjectDocument | null {
        const path = pathFromFileUri(uri);

        return this.files.find((file) => file.path === path) ?? null;
    }

    /** Opens a buffer's text in the server; does nothing while it is open or not loaded. */
    openDocument(file: ProjectFile) {
        const doc = this.readDocument(file.bufferKey);

        if (
            doc === null ||
            this.files.some((open) => open.path === file.path)
        ) {
            return;
        }

        const version = this.nextVersion(file.path);

        const document: ProjectDocument = {
            ...file,
            uri: fileUriFromPath(file.path),
            version,
            diagnostics: new DocumentDiagnostics(version),
            doc,
            view: null,
            getView: () => document.view,
        };

        this.files.push(document);
        this.client.didOpen(document);
    }

    /** Closes the document of a dropped buffer. */
    closeDocument(bufferKey: string) {
        const document = this.files.find(
            (file) => file.bufferKey === bufferKey,
        );

        if (document !== undefined) {
            this.files = this.files.filter((file) => file !== document);
            this.client.didClose(document.uri);
        }
    }

    /**
     * Collects what changed since the last sync in every document, shown or not. The view's
     * own recorded changes are used when they start at the synced text; anything else, such as
     * a discard that replaced the whole state, is compared instead.
     */
    syncFiles(): readonly DocumentUpdate[] {
        const updates: DocumentUpdate[] = [];

        for (const file of this.files) {
            const doc = this.readDocument(file.bufferKey);

            if (doc === null || doc === file.doc) {
                continue;
            }

            const plugin = this.pluginOf(file);
            const prevDoc = file.doc;

            const changes =
                plugin !== null &&
                plugin.syncedDoc === prevDoc &&
                plugin.unsyncedChanges.newLength === doc.length &&
                editsWholeCharacters(prevDoc, doc, plugin.unsyncedChanges)
                    ? plugin.unsyncedChanges
                    : ChangeSet.of(minimalChange(prevDoc, doc), prevDoc.length);

            this.replaceText(file, doc, changes);
            plugin?.clear();
            updates.push({ file, prevDoc, changes });
        }

        return updates;
    }

    /**
     * A view started showing a document. The plugin that calls this takes the view's text as
     * already synced, so text that changed while the file was hidden is sent now. The document
     * is known already, because the extension is only given to files opened before.
     */
    openFile(uri: string, _languageId: string, view: EditorView) {
        const file = this.getFile(uri);

        if (file === null) {
            return;
        }

        file.view = view;

        if (file.doc !== view.state.doc) {
            if (file.doc.eq(view.state.doc)) {
                file.doc = view.state.doc;
            } else {
                this.replaceText(
                    file,
                    view.state.doc,
                    ChangeSet.of(
                        minimalChange(file.doc, view.state.doc),
                        file.doc.length,
                    ),
                );
                this.client.notification("textDocument/didChange", {
                    textDocument: { uri: file.uri, version: file.version },
                    contentChanges: [{ text: file.doc.toString() }],
                });
            }
        }

        this.onShown(file);
    }

    /** The view shows another file now; the document stays open with its buffer. */
    closeFile(uri: string, view: EditorView) {
        const file = this.getFile(uri);

        if (file?.view === view) {
            file.view = null;
        }
    }

    /** The view's LSP plugin while it belongs to this document and connection. */
    pluginOf(file: ProjectDocument): LSPPlugin | null {
        const plugin = file.view === null ? null : LSPPlugin.get(file.view);

        return plugin !== null &&
            plugin.client === this.client &&
            this.getFile(plugin.uri) === file
            ? plugin
            : null;
    }

    /** Moves a document on to its next version, and its known problems with it. */
    private replaceText(file: ProjectDocument, doc: Text, changes: ChangeSet) {
        file.diagnostics.advance(file.version, file.doc, changes);
        file.doc = doc;
        file.version = this.nextVersion(file.path);
    }

    /** Versions only grow, also when a document is closed and opened again. */
    private nextVersion(path: string): number {
        const version = (this.versions.get(path) ?? 0) + 1;
        this.versions.set(path, version);

        return version;
    }
}
