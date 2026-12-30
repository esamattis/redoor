import { diagnosticCount, setDiagnostics } from "@codemirror/lint";
import { language } from "@codemirror/language";
import {
    LSPClient,
    LSPPlugin,
    serverCompletion,
    signatureHelp,
} from "@codemirror/lsp-client";
import type { Transport } from "@codemirror/lsp-client";
import { EditorSelection } from "@codemirror/state";
import type { Extension } from "@codemirror/state";
import { EditorView, hoverTooltip, keymap, tooltips } from "@codemirror/view";
import type { Tooltip } from "@codemirror/view";
import { z } from "zod";

import type { LanguageServerActivity } from "#bindings/LanguageServerActivity";
import { incompleteResultText } from "#ui/language-server/activity";
import {
    mapDiagnostics,
    offsetAt,
    publishDiagnosticsSchema,
    rangeSchema,
} from "#ui/language-server/document-diagnostics";
import { languageServerActions } from "#ui/language-server/editor-actions";
import {
    createHoverTooltip,
    diagnosticsAt,
    explicitHover,
    setExplicitHover,
} from "#ui/language-server/explicit-hover";
import { fileUriFromPath, pathFromFileUri } from "#ui/language-server/files";
import { ProjectWorkspace } from "#ui/language-server/project-workspace";
import type {
    DocumentReader,
    ProjectDocument,
    ProjectFile,
} from "#ui/language-server/project-workspace";
import { sanitizeLanguageServerHtml } from "#ui/language-server/sanitize-html";
import { getErrorMessage } from "#ui/utils/error";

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

const locationSchema = z.object({ uri: z.string(), range: rangeSchema });

/** A server may answer one location, a list, or nothing. */
const definitionSchema = z
    .union([
        locationSchema,
        z.array(locationSchema).transform((list) => list[0] ?? null),
    ])
    .nullish();

const markedStringSchema = z.union([
    z.string(),
    z.object({ language: z.string(), value: z.string() }),
]);

const hoverSchema = z
    .object({
        contents: z.union([
            z.object({
                kind: z.enum(["markdown", "plaintext"]),
                value: z.string(),
            }),
            markedStringSchema.transform((item) => [item]),
            z.array(markedStringSchema),
        ]),
    })
    .nullish();

/** A place in a device file, with a 1-based line like the file browser's URLs. */
export type FileLocation = { path: string; line: number };

/** What the client needs from its owner. */
export type LanguageServerClientOptions = {
    projectRoot: string;
    /** Names the server in messages to the user. */
    serverName: string;
    /** What the server is busy with, which explains answers that find nothing. */
    currentActivity: () => LanguageServerActivity | null;
    readDocument: DocumentReader;
    /** Shows a definition that is in another file. */
    openLocation: (location: FileLocation) => void;
    /** Tells the user why an action they asked for did nothing. */
    notify: (message: string) => void;
};

/**
 * Keeps tooltips inside the editor's width. The page's columns clip what leaves them, while
 * CodeMirror by itself only avoids the edges of the window. Above the text there is room.
 */
const tooltipBounds = tooltips({
    tooltipSpace: (view) => {
        const { left, right } = view.dom.getBoundingClientRect();

        return { left, right, top: 0, bottom: window.innerHeight };
    },
});

/**
 * Tooltips wrap and scroll inside the editor's width, since a phone cannot scroll them into
 * view. Colours are inherited from the editor theme's tooltips, so light and dark both work.
 */
const tooltipTheme = EditorView.theme({
    ".cm-lsp-hover-tooltip, .cm-lsp-signature-tooltip, .cm-lsp-completion-documentation":
        {
            maxWidth: "min(36rem, calc(100cqw - 1rem))",
            maxHeight: "min(20rem, 45vh)",
            overflow: "auto",
            overflowWrap: "anywhere",
        },
    ".cm-lsp-documentation pre": { whiteSpace: "pre-wrap" },
    ".cm-lsp-documentation a": { textDecoration: "underline" },
    ".cm-lsp-documentation ul, .cm-lsp-documentation ol": {
        paddingLeft: "1.25rem",
        listStyle: "revert",
    },
    ".cm-lsp-hover-message": {
        borderLeft: "3px solid currentColor",
        paddingLeft: "0.5rem",
    },
    ".cm-tooltip .cm-diagnostic": {
        maxWidth: "min(36rem, calc(100cqw - 1rem))",
        overflowWrap: "anywhere",
    },
});

/**
 * One attachment to a language server: the library's LSP client with redoor's workspace,
 * diagnostics, hover and definition handling around it. It is rebuilt for every attachment, so
 * no request, version or document of an earlier one can leak into the next.
 */
export class LanguageServerClient {
    /** Connects a file's editor state to this server; one stable value for every file. */
    private readonly extensions = new Map<string, Extension>();
    private readonly client: LSPClient;
    private readonly workspace: ProjectWorkspace;
    /** Counts explicit requests, so only the newest one may act when it is answered. */
    private latestQuestion = 0;
    private isDisposed = false;

    /** Prepares the client; `connect` starts talking. */
    constructor(private readonly options: LanguageServerClientOptions) {
        this.client = new LSPClient({
            rootUri: fileUriFromPath(options.projectRoot),
            timeout: REQUEST_TIMEOUT_MS,
            workspace: (client) =>
                new ProjectWorkspace(client, options.readDocument, (file) => {
                    // The view is still being built, so its problems follow right after.
                    queueMicrotask(() => this.showDiagnostics(file));
                }),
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
        this.isDisposed = true;
        this.client.disconnect();
    }

    /** Opens a loaded buffer in the server and returns the extension its editor state needs. */
    openFile(file: ProjectFile): Extension {
        this.workspace.openDocument(file);
        const known = this.extensions.get(file.path);

        if (known !== undefined) {
            return known;
        }

        const extension = [
            this.client.plugin(fileUriFromPath(file.path), file.languageId),
            serverCompletion({ override: true }),
            hoverTooltip((view, position) => this.hoverTip(view, position), {
                hideOn: (transaction) => transaction.docChanged,
            }),
            signatureHelp(),
            explicitHover,
            tooltipTheme,
            tooltipBounds,
            languageServerActions.of({
                goToDefinition: (view, position) => {
                    void this.goToDefinition(view, position);
                },
                showHover: (view, position) => {
                    void this.showHover(view, position);
                },
            }),
            keymap.of([
                {
                    key: "F12",
                    preventDefault: true,
                    run: (view) => {
                        void this.goToDefinition(
                            view,
                            view.state.selection.main.head,
                        );

                        return true;
                    },
                },
            ]),
        ];

        this.extensions.set(file.path, extension);

        return extension;
    }

    /** Closes the document of a buffer that is no longer loaded. */
    closeFile(file: ProjectFile) {
        this.workspace.closeDocument(file.bufferKey);
        this.extensions.delete(file.path);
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

        if (file.diagnostics.receive(published.data, file)) {
            this.showDiagnostics(file);
        }
    }

    /**
     * Marks a document's known problems in its view, also in a state that just replaced the
     * one they were shown in. While the user types, the editor moves the marks itself.
     */
    private showDiagnostics(file: ProjectDocument) {
        const plugin = this.workspace.pluginOf(file);

        if (this.isDisposed || plugin === null) {
            return;
        }

        const { view, unsyncedChanges } = plugin;
        const items = mapDiagnostics(file.diagnostics.items, unsyncedChanges);

        if (items.length > 0 || diagnosticCount(view.state) > 0) {
            view.dispatch(setDiagnostics(view.state, items));
        }
    }

    /**
     * Asks the server something about a position of the shown file. Resolves to null when it
     * failed, after telling the user, or when the answer comes too late: a slow server may
     * answer after the reader left, typed, moved the caret or asked something else, and must
     * not navigate or open anything then.
     */
    private async ask<Answer>(
        view: EditorView,
        position: number,
        question: {
            method: string;
            schema: z.ZodType<Answer>;
            /** What to tell when it fails, or null when nobody asked for an answer. */
            failure: string | null;
        },
    ): Promise<{ plugin: LSPPlugin; answer: Answer } | null> {
        const plugin = LSPPlugin.get(view);

        if (plugin === null || this.isDisposed) {
            return null;
        }

        this.client.sync();
        const { doc, selection } = view.state;
        const isExplicit = question.failure !== null;

        if (isExplicit) {
            this.latestQuestion += 1;
        }

        const number = this.latestQuestion;

        // What the pointer rests on does not depend on the caret or on explicit requests.
        const isWanted = () =>
            !this.isDisposed &&
            view.dom.isConnected &&
            LSPPlugin.get(view) === plugin &&
            view.state.doc === doc &&
            (!isExplicit ||
                (this.latestQuestion === number &&
                    view.state.selection.eq(selection)));

        try {
            const answer = question.schema.parse(
                await this.client.request<unknown, unknown>(question.method, {
                    textDocument: { uri: plugin.uri },
                    position: plugin.toPosition(position),
                }),
            );

            return isWanted() ? { plugin, answer } : null;
        } catch (error) {
            if (question.failure !== null && isWanted()) {
                this.options.notify(getErrorMessage(error, question.failure));
            }

            return null;
        }
    }

    /**
     * Goes to where the symbol at a position is defined: within the file by moving the caret,
     * and otherwise by opening the other file at the line.
     */
    private async goToDefinition(view: EditorView, position: number) {
        const result = await this.ask(view, position, {
            method: "textDocument/definition",
            schema: definitionSchema,
            failure: "Could not find the definition",
        });

        if (result === null) {
            return;
        }

        const location = result.answer ?? null;

        if (location === null) {
            this.options.notify(
                this.incompleteResult() ?? "No definition found",
            );

            return;
        }

        const path = pathFromFileUri(location.uri);

        if (path === null) {
            this.options.notify(
                "The definition is built into the language server and has no file on the device",
            );

            return;
        }

        if (path === pathFromFileUri(result.plugin.uri)) {
            const target = offsetAt(view.state.doc, location.range.start);
            view.dispatch({
                selection: EditorSelection.cursor(target),
                effects: EditorView.scrollIntoView(target, { y: "center" }),
                userEvent: "select.definition",
            });
            view.focus();

            return;
        }

        this.options.openLocation({
            path,
            line: location.range.start.line + 1,
        });
    }

    /** Explains an empty answer while the server is still working, or null when it is not. */
    private incompleteResult(): string | null {
        const activity = this.options.currentActivity();

        return activity === null
            ? null
            : incompleteResultText(this.options.serverName, activity);
    }

    /** Asks for the documentation at a position; an empty string means there is none. */
    private async documentation(
        view: EditorView,
        position: number,
        failure: string | null,
    ): Promise<string | null> {
        const result = await this.ask(view, position, {
            method: "textDocument/hover",
            schema: hoverSchema,
            failure,
        });

        if (result === null) {
            return null;
        }

        const contents = result.answer?.contents ?? [];

        return (Array.isArray(contents) ? contents : [contents])
            .map((item) =>
                typeof item === "object" && "language" in item
                    ? result.plugin.docToHTML({
                          kind: "markdown",
                          value: `\`\`\`${item.language}
${item.value}
\`\`\``,
                      })
                    : result.plugin.docToHTML(item, "markdown"),
            )
            .join("");
    }

    /**
     * The tooltip under the pointer. Problems have a tooltip of their own there. An empty
     * answer is only explained over a word, since blank space never has documentation.
     */
    private async hoverTip(
        view: EditorView,
        position: number,
    ): Promise<Tooltip | null> {
        const word = view.state.wordAt(position);
        const html = await this.documentation(view, position, null);

        if (html === null || (html === "" && word === null)) {
            return null;
        }

        const hint = html === "" ? this.incompleteResult() : null;

        return html === "" && hint === null
            ? null
            : createHoverTooltip({
                  position: word?.from ?? position,
                  end: word?.to,
                  html,
                  messages: hint === null ? [] : [hint],
              });
    }

    /** Shows the documentation and problems at a position until the reader moves on. */
    private async showHover(view: EditorView, position: number) {
        const html = await this.documentation(
            view,
            position,
            "Could not load hover information",
        );

        if (html === null) {
            return;
        }

        const head = Math.min(position, view.state.doc.length);
        const messages = diagnosticsAt(view, head);

        if (html === "" && messages.length === 0) {
            this.options.notify(
                this.incompleteResult() ?? "No information here",
            );

            return;
        }

        view.dispatch({
            effects: setExplicitHover.of({ position: head, html, messages }),
        });
    }
}
