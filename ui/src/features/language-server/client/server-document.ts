import { autocompletion, CompletionContext } from "@codemirror/autocomplete";
import type { CompletionSource } from "@codemirror/autocomplete";
import { diagnosticCount, setDiagnostics } from "@codemirror/lint";
import type { Diagnostic } from "@codemirror/lint";
import { serverCompletionSource, signatureHelp } from "@codemirror/lsp-client";
import type { LSPClient } from "@codemirror/lsp-client";
import { EditorSelection, Facet } from "@codemirror/state";
import type { Extension } from "@codemirror/state";
import {
    EditorView,
    hoverTooltip,
    keymap,
    tooltips,
    ViewPlugin,
} from "@codemirror/view";
import type { Tooltip } from "@codemirror/view";
import { z } from "zod";

import type { LanguageServerActivity } from "#bindings/LanguageServerActivity";
import type { EditorPosition } from "#ui/utils/editor-position.ts";
import { flashWord } from "#ui/features/editor/codemirror/position-flash.ts";
import { incompleteResultText } from "#ui/features/language-server/activity.ts";
import {
    editorPositionOf,
    mapDiagnostics,
    offsetAt,
    rangeSchema,
} from "./document-diagnostics.ts";
import { definitionLinks } from "#ui/features/language-server/references/definition-link.ts";
import { languageServerActions } from "#ui/features/language-server/editor/editor-actions.ts";
import {
    createHoverTooltip,
    diagnosticsAt,
    explicitHover,
    setExplicitHover,
} from "#ui/features/language-server/editor/explicit-hover.ts";
import { fileUriFromPath, pathFromFileUri } from "./files.ts";
import { collectReferences } from "#ui/features/language-server/references/references.ts";
import type {
    ReferenceAnswer,
    ReferenceRequest,
    References,
} from "#ui/features/language-server/references/references.ts";
import type { LanguageServerTarget } from "#ui/features/language-server/selection.ts";
import type { ProjectFile, ProjectWorkspace } from "./project-workspace.ts";
import { getErrorMessage } from "#ui/utils/error.ts";

const locationSchema = z.object({ uri: z.string(), range: rangeSchema });

type Location = z.infer<typeof locationSchema>;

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

/** A place in a device file, counted from 1 like the file browser's URLs. */
export type FileLocation = { path: string; position: EditorPosition };

/** A server may answer a list, which can be empty, or nothing. */
const referencesSchema = z
    .array(locationSchema)
    .nullish()
    .transform((list) => list ?? []);

/** What a server's documents need from the owner of the connection. */
export type ServerDocumentOptions = {
    /** The server, whose name is in messages to the user. */
    target: LanguageServerTarget;
    /** What the server is busy with, which explains answers that find nothing. */
    currentActivity: () => LanguageServerActivity | null;
    /** Shows a definition that is in another file. */
    openLocation: (location: FileLocation) => void;
    /** Shows a search for references while it runs, and its result. */
    showReferences: (request: ReferenceRequest) => void;
    /** Tells the user why an action they asked for did nothing. */
    notify: (message: string) => void;
};

/** What came of a question, or null when the server or the file it was about is gone. */
type Reply<Answer> =
    | { type: "answer"; answer: Answer }
    | { type: "failed"; error: Error | null };

/** The most of a server's error text that fits a notice. */
const MAX_ERROR_LENGTH = 300;

/**
 * Turns what a request was rejected with into an error with a message. The library passes the
 * server's own error object on, and its reason is what helps the user. Only the first line is
 * kept, since some servers send a stack trace along. Null means that no reason was given.
 */
function requestError(error: unknown): Error | null {
    if (error instanceof Error) {
        return error;
    }

    const refused = z.object({ message: z.string() }).safeParse(error);
    const [line = ""] = (refused.data?.message ?? "").trim().split("\n");

    return line === "" ? null : new Error(line.slice(0, MAX_ERROR_LENGTH));
}

/** The documents of every server attached to the shown file, the preferred server first. */
const attachedDocuments = Facet.define<ServerDocument>();

/** Counts explicit requests, so only the newest one may act when it is answered. */
let latestQuestion = 0;

/**
 * Starts an explicit request and tells later whether its answer is still wanted: a slow server
 * may answer after the reader left, typed, moved the caret or asked something else, and must
 * not navigate or open anything then.
 */
function askExplicitly(view: EditorView): () => boolean {
    latestQuestion += 1;
    const number = latestQuestion;
    const { doc, selection } = view.state;

    return () =>
        latestQuestion === number &&
        view.dom.isConnected &&
        view.state.doc === doc &&
        view.state.selection.eq(selection);
}

/** Explains an empty answer while one of the asked servers still works, or null. */
function incompleteResult(documents: readonly ServerDocument[]) {
    return (
        documents
            .map((document) => document.incompleteResult())
            .find((text) => text !== null) ?? null
    );
}

/**
 * Goes to where the symbol at a position is defined. Every attached server that can tell is
 * asked at once, and the answer of the most preferred one that found something is used, so
 * the result does not depend on which one is faster.
 */
async function goToDefinition(view: EditorView, position: number) {
    const attached = view.state.facet(attachedDocuments);
    const asked = attached.filter((document) => document.findsDefinitions);
    const isWanted = askExplicitly(view);

    const questions = asked.map((document) => ({
        document,
        reply: document.definition(view, position),
    }));

    let isAnswered = asked.length === 0;
    let problem: string | null = null;
    let failure: string | null = null;

    for (const { document, reply } of questions) {
        const result = await reply;

        if (!isWanted()) {
            return;
        }

        if (result === null) {
            continue;
        }

        isAnswered = true;

        if (result.type === "failed") {
            failure ??= getErrorMessage(
                result.error,
                "Could not find the definition",
            );
        } else if (result.answer !== null) {
            if (document.reveal(view, result.answer)) {
                return;
            }

            problem ??=
                "The definition is built into the language server and has no file on the device";
        }
    }

    if (isAnswered) {
        attached[0]?.notify(
            problem ??
                incompleteResult(asked) ??
                failure ??
                "No definition found",
        );
    }
}

/**
 * Tells whether `goToDefinition` would lead somewhere. Nobody asked for it explicitly, so it
 * neither reports problems nor makes the answer to an explicit question unwanted.
 */
async function hasDefinition(view: EditorView, position: number) {
    const replies = await Promise.all(
        view.state
            .facet(attachedDocuments)
            .filter((document) => document.findsDefinitions)
            .map((document) => document.definition(view, position)),
    );

    return replies.some(
        (reply) =>
            reply?.type === "answer" &&
            reply.answer !== null &&
            pathFromFileUri(reply.answer.uri) !== null,
    );
}

/**
 * Asks servers for the uses of a symbol. All are asked at once, and the answer of the most
 * preferred one that found something is used, as for definitions.
 */
async function findReferences(
    asked: readonly ServerDocument[],
    question: { view: EditorView; position: number; signal: AbortSignal },
): Promise<ReferenceAnswer | null> {
    const questions = asked.map((document) => ({
        document,
        reply: document.references(question),
    }));

    let empty: References | null = null;
    let problem: string | null = null;

    for (const { document, reply } of questions) {
        const result = await reply;

        if (result?.type === "failed") {
            problem ??= getErrorMessage(
                result.error,
                "Could not find references",
            );
        } else if (result !== null) {
            if (result.answer.references.length > 0) {
                return {
                    type: "found",
                    ...result.answer,
                    hint: document.incompleteResult(),
                };
            }

            // One that found only places without a file has more to tell than one without any.
            if (
                empty === null ||
                (empty.omitted === 0 && result.answer.omitted > 0)
            ) {
                empty = result.answer;
            }
        }
    }

    if (problem !== null) {
        return {
            type: "failed",
            message: incompleteResult(asked) ?? problem,
        };
    }

    return empty === null
        ? null
        : { type: "found", ...empty, hint: incompleteResult(asked) };
}

/**
 * Lists the uses of the symbol at a position. The list opens at once and is where the user
 * waits or gives up, so unlike a jump the answer stays wanted until they close it.
 */
function showReferences(view: EditorView, position: number) {
    const attached = view.state.facet(attachedDocuments);
    const asked = attached.filter((document) => document.findsReferences);
    const [first] = asked;

    if (first === undefined) {
        attached[0]?.notify("The language server cannot find references");

        return;
    }

    // An earlier question must not jump away from the list or open something beneath it.
    latestQuestion += 1;
    const word = view.state.wordAt(position);

    first.showReferences({
        symbol: word === null ? "" : view.state.sliceDoc(word.from, word.to),
        ask: (signal) => findReferences(asked, { view, position, signal }),
    });
}

/** Shows what all servers know about a position, and its problems, until the reader moves on. */
async function showHover(view: EditorView, position: number) {
    const attached = view.state.facet(attachedDocuments);
    const asked = attached.filter((document) => document.documentsHovers);
    const isWanted = askExplicitly(view);

    const replies = (
        await Promise.all(
            asked.map((document) => document.documentation(view, position)),
        )
    ).filter((reply) => reply !== null);

    if (!isWanted() || (replies.length === 0 && asked.length > 0)) {
        return;
    }

    const html = replies
        .flatMap((reply) =>
            reply.type === "answer" && reply.answer !== ""
                ? [reply.answer]
                : [],
        )
        .join("<hr>");

    const head = Math.min(position, view.state.doc.length);
    const messages = diagnosticsAt(view, head);

    if (html === "" && messages.length === 0) {
        const failed = replies.find((reply) => reply.type === "failed");
        attached[0]?.notify(
            incompleteResult(asked) ??
                (failed === undefined
                    ? "No information here"
                    : getErrorMessage(
                          failed.error,
                          "Could not load hover information",
                      )),
        );

        return;
    }

    view.dispatch({
        effects: setExplicitHover.of({ position: head, html, messages }),
    });
}

/**
 * Marks the problems all attached servers know in the view. CodeMirror keeps one list that
 * every report replaces, so a report of one server must bring the others' problems along.
 */
export function showDiagnostics(view: EditorView) {
    const items = view.state
        .facet(attachedDocuments)
        .flatMap((document) => document.diagnostics());

    if (items.length > 0 || diagnosticCount(view.state) > 0) {
        view.dispatch(setDiagnostics(view.state, items));
    }
}

/**
 * Marks known problems again when a state just replaced the one they were shown in, or when a
 * server came or went. While the user types, the editor moves the marks itself.
 */
const diagnosticsPainter = ViewPlugin.define((view) => {
    let isDestroyed = false;

    /** Waits for the current update, in which the view cannot take another change. */
    const paint = () =>
        queueMicrotask(() => {
            if (!isDestroyed) {
                showDiagnostics(view);
            }
        });

    paint();

    return {
        update: (update) => {
            if (
                update.startState.facet(attachedDocuments) !==
                update.state.facet(attachedDocuments)
            ) {
                paint();
            }
        },
        destroy: () => {
            isDestroyed = true;
        },
    };
});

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
    // The library only brings its own spacing along with signature help.
    ".cm-lsp-documentation": { padding: "0 7px" },
    ".cm-lsp-documentation p, .cm-lsp-documentation pre": { margin: "2px 0" },
    ".cm-lsp-documentation hr": { margin: "0.5rem 0" },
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

/** What a file's editor state has once, however many servers are attached. */
const sharedExtension: Extension = [
    diagnosticsPainter,
    explicitHover,
    // After the open tooltip's handler, which must see every click to close it.
    definitionLinks({
        isNavigable: hasDefinition,
        follow: (view, position) => {
            void goToDefinition(view, position);
        },
    }),
    tooltipTheme,
    tooltipBounds,
    languageServerActions.of({
        goToDefinition: (view, position) => {
            void goToDefinition(view, position);
        },
        showReferences,
        showHover: (view, position) => {
            void showHover(view, position);
        },
    }),
    keymap.of([
        {
            key: "F12",
            preventDefault: true,
            run: (view) => {
                void goToDefinition(view, view.state.selection.main.head);

                return true;
            },
        },
        {
            key: "Shift-F12",
            preventDefault: true,
            run: (view) => {
                showReferences(view, view.state.selection.main.head);

                return true;
            },
        },
    ]),
];

/**
 * One file as one language server knows it. Several of them, one per attached server, are
 * joined into the extension of the file's editor state.
 */
export class ServerDocument {
    /** What the editor state needs for this server alone. */
    private readonly extension: Extension;
    private readonly uri: string;

    private readonly client: LSPClient;

    /** The client must be connected, because what is asked depends on what the server can do. */
    constructor(
        private readonly workspace: ProjectWorkspace,
        private readonly file: ProjectFile,
        private readonly options: ServerDocumentOptions,
    ) {
        this.client = workspace.client;
        this.uri = fileUriFromPath(file.path);
        this.extension = [
            attachedDocuments.of(this),
            workspace.viewPlugin.of({
                client: this.client,
                uri: this.uri,
                languageID: file.languageId,
            }),
            // One per server, so a slow server does not hold back the others' tooltips.
            this.documentsHovers
                ? hoverTooltip(
                      (view, position) => this.hoverTip(view, position),
                      { hideOn: (transaction) => transaction.docChanged },
                  )
                : [],
        ];
    }

    /** Whether the server can look up definitions. */
    get findsDefinitions(): boolean {
        return Boolean(this.client.serverCapabilities?.definitionProvider);
    }

    /** Whether the server can look up the uses of a symbol. */
    get findsReferences(): boolean {
        return Boolean(this.client.serverCapabilities?.referencesProvider);
    }

    /** Whether the server has documentation for places in the text. */
    get documentsHovers(): boolean {
        return Boolean(this.client.serverCapabilities?.hoverProvider);
    }

    /**
     * Builds the extension that connects the file's editor state to this server and to the
     * less preferred `others`. Completions of all servers are merged by the editor. Signature
     * help comes from the first server that has it, since two would cover each other.
     */
    joinWith(others: readonly ServerDocument[]): Extension {
        const documents = [this, ...others];

        const sources = documents.flatMap((document) =>
            document.client.serverCapabilities?.completionProvider
                ? [document.completionSource]
                : [],
        );

        const signatures = documents.find(
            (document) =>
                document.client.serverCapabilities?.signatureHelpProvider,
        );

        return [
            documents.map((document) => document.extension),
            // Without any source the editor's own word completion stays.
            sources.length === 0 ? [] : autocompletion({ override: sources }),
            signatures === undefined
                ? []
                : [
                      signatures.client.plugin(
                          signatures.uri,
                          signatures.file.languageId,
                      ),
                      signatureHelp(),
                  ],
            sharedExtension,
        ];
    }

    /** The server's problems, placed in the text the view shows; none while it is hidden. */
    diagnostics(): Diagnostic[] {
        const document = this.workspace.getFile(this.uri);
        const plugin =
            document === null ? null : this.workspace.pluginOf(document);

        return document === null || plugin === null
            ? []
            : mapDiagnostics(
                  document.diagnostics.items,
                  plugin.unsyncedChanges,
              );
    }

    /** Asks where the symbol at a position is defined. */
    async definition(
        view: EditorView,
        position: number,
    ): Promise<Reply<Location | null> | null> {
        const reply = await this.ask(view, position, {
            method: "textDocument/definition",
            schema: definitionSchema,
        });

        return reply?.type === "answer"
            ? { type: "answer", answer: reply.answer ?? null }
            : reply;
    }

    /**
     * Asks for every use of the symbol at a position. The code of open files is taken here, as
     * the answer arrives, because it refers to the text the server was given, which may be
     * unsaved and change again.
     */
    async references(question: {
        view: EditorView;
        position: number;
        signal: AbortSignal;
    }): Promise<Reply<References> | null> {
        const reply = await this.ask(question.view, question.position, {
            method: "textDocument/references",
            schema: referencesSchema,
            params: { context: { includeDeclaration: true } },
            signal: question.signal,
        });

        return reply?.type === "answer"
            ? {
                  type: "answer",
                  answer: {
                      target: this.options.target,
                      ...collectReferences(reply.answer, {
                          path: this.file.path,
                          openText: (path) =>
                              this.workspace.files.find(
                                  (file) => file.path === path,
                              )?.doc ?? null,
                      }),
                  },
              }
            : reply;
    }

    /** Hands a search for references that started in this file to whoever shows it. */
    showReferences(search: Pick<ReferenceRequest, "symbol" | "ask">) {
        this.options.showReferences({
            ...search,
            agentId: this.options.target.agentId,
            path: this.file.path,
        });
    }

    /**
     * Shows a definition this server found: within the file by moving the caret, and otherwise
     * by opening the other file there. Returns false when it is in no file.
     */
    reveal(view: EditorView, location: Location): boolean {
        const path = pathFromFileUri(location.uri);

        if (path === null) {
            return false;
        }

        if (path === this.file.path) {
            const target = offsetAt(view.state.doc, location.range.start);
            view.dispatch({
                selection: EditorSelection.cursor(target),
                effects: [
                    EditorView.scrollIntoView(target, { y: "center" }),
                    flashWord(view.state, target),
                ],
                userEvent: "select.definition",
            });
            view.focus();
        } else {
            this.options.openLocation({
                path,
                position: editorPositionOf(location.range.start),
            });
        }

        return true;
    }

    /** Asks for the documentation at a position; an empty string means there is none. */
    async documentation(
        view: EditorView,
        position: number,
    ): Promise<Reply<string> | null> {
        const reply = await this.ask(view, position, {
            method: "textDocument/hover",
            schema: hoverSchema,
        });

        if (reply?.type !== "answer") {
            return reply;
        }

        const plugin = view.plugin(this.workspace.viewPlugin);
        const contents = reply.answer?.contents ?? [];

        const html = (Array.isArray(contents) ? contents : [contents])
            .map((item) =>
                typeof item === "object" && "language" in item
                    ? plugin?.docToHTML({
                          kind: "markdown",
                          value: `\`\`\`${item.language}
${item.value}
\`\`\``,
                      })
                    : plugin?.docToHTML(item, "markdown"),
            )
            .join("");

        return { type: "answer", answer: html };
    }

    /** Explains an empty answer while the server is still working, or null when it is not. */
    incompleteResult(): string | null {
        const activity = this.options.currentActivity();

        return activity === null
            ? null
            : incompleteResultText(this.options.target.name, activity);
    }

    /** Tells the user why an action they asked for did nothing. */
    notify(message: string) {
        this.options.notify(message);
    }

    /**
     * Asks the server something about a position of the shown file. Resolves to null when the
     * text changed or the view left the file or the server meanwhile, as the answer is then
     * about something else, and at once when the connection ends. An aborted signal tells the server to stop looking.
     */
    private async ask<Answer>(
        view: EditorView,
        position: number,
        question: {
            method: string;
            schema: z.ZodType<Answer>;
            /** What the method needs besides the position. */
            params?: { context: { includeDeclaration: boolean } };
            signal?: AbortSignal;
        },
    ): Promise<Reply<Answer> | null> {
        const plugin = view.plugin(this.workspace.viewPlugin);

        if (plugin === null) {
            return null;
        }

        this.client.sync();
        const { doc } = view.state;

        const isCurrent = () =>
            view.dom.isConnected &&
            view.plugin(this.workspace.viewPlugin) === plugin &&
            view.state.doc === doc;

        const params = {
            ...question.params,
            textDocument: { uri: plugin.uri },
            position: plugin.toPosition(position),
        };

        // The client finds the request to cancel by the identity of its parameters.
        question.signal?.addEventListener(
            "abort",
            () => this.client.cancelRequest(params),
            { once: true },
        );

        try {
            const reply = await this.workspace.whileConnected(
                this.client.request<unknown, unknown>(question.method, params),
            );

            if (reply === null) {
                return null;
            }

            const answer = question.schema.parse(reply.answer);

            return isCurrent() ? { type: "answer", answer } : null;
        } catch (error) {
            return isCurrent()
                ? { type: "failed", error: requestError(error) }
                : null;
        }
    }

    /**
     * The tooltip under the pointer. Problems have a tooltip of their own there. An empty
     * answer is only explained over a word, since blank space never has documentation, and a
     * failure not at all, since nobody asked for an answer.
     */
    private async hoverTip(
        view: EditorView,
        position: number,
    ): Promise<Tooltip | null> {
        const word = view.state.wordAt(position);
        const reply = await this.documentation(view, position);

        if (
            reply?.type !== "answer" ||
            (reply.answer === "" && word === null)
        ) {
            return null;
        }

        const html = reply.answer;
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

    /**
     * Completes from this server. The library's source asks whichever server it finds in the
     * view, so it gets a view in which it finds this one; it uses the view for nothing else.
     * A failure counts as having no completions, since the editor would otherwise close the
     * popup with what the other servers found.
     */
    private readonly completionSource: CompletionSource = async (context) => {
        const plugin = context.view?.plugin(this.workspace.viewPlugin) ?? null;

        if (plugin === null) {
            return null;
        }

        // Inherits the rest, so an aborted completion still cancels the request.
        const ownContext: unknown = Object.create(context, {
            view: { value: { plugin: () => plugin } },
        });

        if (!(ownContext instanceof CompletionContext)) {
            return null;
        }

        try {
            const reply = await this.workspace.whileConnected(
                Promise.resolve(serverCompletionSource(ownContext)),
            );

            return reply === null ? null : reply.answer;
        } catch (error) {
            console.warn("A language server failed to complete", error);

            return null;
        }
    };
}
