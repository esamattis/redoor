import { language } from "@codemirror/language";
import { LSPClient } from "@codemirror/lsp-client";
import type { Transport } from "@codemirror/lsp-client";

import { publishDiagnosticsSchema } from "#ui/language-server/document-diagnostics";
import { fileUriFromPath } from "#ui/language-server/files";
import { ProjectWorkspace } from "#ui/language-server/project-workspace";
import type {
    DocumentReader,
    ProjectFile,
} from "#ui/language-server/project-workspace";
import { sanitizeLanguageServerHtml } from "#ui/language-server/sanitize-html";
import {
    ServerDocument,
    showDiagnostics,
} from "#ui/language-server/server-document";
import type { ServerDocumentOptions } from "#ui/language-server/server-document";

/**
 * How long a request may take. The library's 3 seconds fail most requests while rust-analyzer
 * indexes, and `initialize` is only answered once the agent finished its own, which it gives
 * up on after a minute.
 */
const REQUEST_TIMEOUT_MS = 75_000;

/** Language tags of code blocks that the shown file's own grammar can highlight. */
const HIGHLIGHTED_TAGS = new Set(
    "ts tsx typescript typescriptreact js jsx javascript javascriptreact rust rs".split(
        " ",
    ),
);

/** What the client needs from its owner. */
export type LanguageServerClientOptions = ServerDocumentOptions & {
    projectRoot: string;
    readDocument: DocumentReader;
};

/**
 * One attachment to a language server: the library's LSP client with redoor's workspace,
 * diagnostics and document handling around it. It is rebuilt for every attachment, so
 * no request, version or document of an earlier one can leak into the next.
 */
export class LanguageServerClient {
    /** One stable value for every open file, by path. */
    private readonly documents = new Map<string, ServerDocument>();
    private readonly client: LSPClient;
    private readonly workspace: ProjectWorkspace;

    /** Prepares the client; `connect` starts talking. */
    constructor(private readonly options: LanguageServerClientOptions) {
        this.client = new LSPClient({
            rootUri: fileUriFromPath(options.projectRoot),
            timeout: REQUEST_TIMEOUT_MS,
            workspace: (client) =>
                new ProjectWorkspace(client, options.readDocument),
            sanitizeHTML: sanitizeLanguageServerHtml,
            highlightLanguage: (name) =>
                HIGHLIGHTED_TAGS.has(name) ? this.shownLanguage() : null,
            notificationHandlers: {
                "textDocument/publishDiagnostics": (_client, params) => {
                    this.receiveDiagnostics(params);

                    return true;
                },
                // Both are in the server's log view. The library would interrupt typing with
                // a dialog for every message.
                "window/showMessage": () => true,
                "window/logMessage": () => true,
            },
        });

        if (!(this.client.workspace instanceof ProjectWorkspace)) {
            throw new TypeError("Unexpected language server workspace");
        }

        this.workspace = this.client.workspace;
    }

    /** Runs the handshake; resolves once the server can answer requests. */
    async connect(transport: Transport): Promise<void> {
        this.client.connect(transport);
        await this.client.initializing;
    }

    /** Forgets the connection, so late answers and state swaps do nothing. */
    dispose() {
        this.client.disconnect();
    }

    /** Opens a loaded buffer in the server and returns what connects its editor state to it. */
    openFile(file: ProjectFile): ServerDocument {
        this.workspace.openDocument(file);

        const document =
            this.documents.get(file.path) ??
            new ServerDocument(this.workspace, file, this.options);

        this.documents.set(file.path, document);

        return document;
    }

    /** Closes the document of a buffer that is no longer loaded or uses another server. */
    closeFile(file: Pick<ProjectFile, "bufferKey" | "path">) {
        this.workspace.closeDocument(file.bufferKey);
        this.documents.delete(file.path);
    }

    /** Sends edits the server has not seen, so its diagnostics follow the typing. */
    sync() {
        this.client.sync();
    }

    /**
     * Reports a save, which is when rust-analyzer runs `cargo check`. The text goes first,
     * because the notification refers to the version the server knows.
     */
    didSave(bufferKey: string) {
        const file = this.workspace.files.find(
            (open) => open.bufferKey === bufferKey,
        );

        if (file === undefined) {
            return;
        }

        this.client.sync();
        this.client.notification("textDocument/didSave", {
            textDocument: { uri: file.uri },
            text: this.wantsTextOnSave() ? file.doc.toString() : undefined,
        });
    }

    /** Whether the server asked for the saved text instead of relying on earlier changes. */
    private wantsTextOnSave(): boolean {
        const sync = this.client.serverCapabilities?.textDocumentSync;

        return (
            typeof sync === "object" &&
            typeof sync.save === "object" &&
            sync.save.includeText === true
        );
    }

    /** The grammar of the file on screen, which highlights code in its documentation. */
    private shownLanguage() {
        const shown = this.workspace.files.find((file) => file.view !== null);

        return shown?.view?.state.facet(language) ?? null;
    }

    /** Keeps a file's problems and shows them when it is on screen. */
    private receiveDiagnostics(params: unknown) {
        const published = publishDiagnosticsSchema.safeParse(params);

        const file = published.success
            ? this.workspace.getFile(published.data.uri)
            : null;

        // Servers also report files that were never opened, which have nowhere to show them.
        if (!published.success || file === null) {
            return;
        }

        const isUsed = file.diagnostics.receive(published.data, file);

        if (isUsed && file.view !== null) {
            showDiagnostics(file.view);
        }
    }
}
