import { onTestFinished, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { z } from "zod";

import { formatEditorPosition } from "#ui/utils/editor-position.ts";
import { EditorWorkspace } from "#ui/features/editor/open-files/editor-workspace.ts";
import { LanguageServerClient } from "#ui/features/language-server/client/client.ts";
import { FakeSocket } from "./fake-socket.ts";
import { LanguageServers } from "#ui/features/language-server/language-servers.ts";
import { LanguageServerOrigins } from "#ui/features/language-server/origins.ts";
import { ReferenceSearches } from "#ui/features/language-server/references/reference-searches.ts";
import { languageServerTargetKey } from "#ui/features/language-server/selection.ts";
import type { LanguageServerTarget } from "#ui/features/language-server/selection.ts";

// JSDOM does not measure text ranges, while CodeMirror only needs stable stubs here.
Range.prototype.getClientRects = () => document.body.getClientRects();

Range.prototype.getBoundingClientRect = () => new DOMRect();

/** The project most tests work in. */
export const target = {
    agentId: "a",
    configId: "typescript",
    name: "TypeScript",
    projectRoot: "/app",
} as const;

const messageSchema = z.object({
    id: z.number().optional(),
    method: z.string(),
    params: z.looseObject({
        textDocument: z
            .looseObject({
                uri: z.string(),
                version: z.number().optional(),
                text: z.string().optional(),
            })
            .optional(),
        contentChanges: z.array(z.object({ text: z.string() })).optional(),
    }),
});

/** Lists what the page told the server about documents, in a form that is easy to compare. */
export function documentMessages(socket: FakeSocket) {
    return socket.sent
        .map((text) => messageSchema.parse(JSON.parse(text)))
        .filter((message) => message.method.startsWith("textDocument/did"))
        .map((message) => ({
            method: message.method.replace("textDocument/", ""),
            file: message.params.textDocument?.uri.split("/").at(-1),
            version: message.params.textDocument?.version,
            text:
                message.params.textDocument?.text ??
                message.params.contentChanges?.[0]?.text,
        }));
}

/** Finds the id of the latest request of a method. */
function requestId(socket: FakeSocket, method: string) {
    const request = socket.sent
        .map((text) => messageSchema.parse(JSON.parse(text)))
        .filter((message) => message.method === method)
        .at(-1);

    if (request?.id === undefined) {
        throw new Error(`The page sent no ${method} request`);
    }

    return request.id;
}

/** Answers the latest request of a method, as the server would. */
export function answer(socket: FakeSocket, method: string, result: unknown) {
    socket.message({ jsonrpc: "2.0", id: requestId(socket, method), result });
}

/** Refuses the latest request of a method, as a server does that cannot answer it. */
export function fail(socket: FakeSocket, method: string, message: string) {
    socket.message({
        jsonrpc: "2.0",
        id: requestId(socket, method),
        error: { code: -32_801, message },
    });
}

/** Lets promises and queued microtasks finish without moving the clock. */
export async function settle() {
    await vi.advanceTimersByTimeAsync(0);
}

/** What a test's server says it can do, besides taking documents. */
type Capabilities = {
    definitionProvider?: boolean;
    referencesProvider?: boolean;
    hoverProvider?: boolean;
    completionProvider?: { triggerCharacters?: string[] };
    signatureHelpProvider?: { triggerCharacters: string[] };
};

/** The real editor workspace and LSP client over sockets the test drives as the server. */
export async function setup() {
    const editor = new EditorWorkspace(
        {
            putEditorBuffer: async (key) => ({ key, version: 1 }),
            deleteEditorBuffer: async (key) => ({ key, deleted: true }),
        },
        new QueryClient(),
    );

    const container = document.createElement("div");
    document.body.append(container);
    onTestFinished(() => {
        editor.deactivate(container);
        container.remove();
    });
    await editor.loadEngine();

    const sockets: {
        socket: FakeSocket;
        id: string;
        takeOver: boolean;
        windowId: string;
    }[] = [];
    const opened: string[] = [];
    const references = new ReferenceSearches();
    const origins = new LanguageServerOrigins({
        getItem: () => null,
        setItem: () => undefined,
    });

    const servers = new LanguageServers({
        documents: editor,
        origins,
        openSocket: (request) => {
            const socket = new FakeSocket();
            sockets.push({
                socket,
                id: request.serverId,
                takeOver: request.takeOver,
                windowId: request.windowId,
            });

            return socket;
        },
        createClient: async (options) => new LanguageServerClient(options),
        openLocation: (_agentId, { path, position }) =>
            opened.push(`${path}#${formatEditorPosition(position)}`),
        showReferences: (request) => references.start("entry", request),
        onServersChanged: () => undefined,
        onSessionEnded: () => undefined,
    });

    /** Shows a file the way the editor component and the hook do. */
    const show = (
        name: string,
        content: string,
        targets: readonly LanguageServerTarget[] = [target],
    ) => {
        const path = `/app/${name}`;
        const view = editor.activate({
            container,
            key: `a:${path}`,
            fileName: path,
            deviceContent: content,
            stored: null,
            settings: {
                vimMode: false,
                vimConfig: "",
                wrapLines: false,
                theme: "dark",
                editable: true,
            },
            lineTargets: { entry: "", link: null, reveal: null },
            handlers: {
                current: {
                    onUpdate: () => undefined,
                    onFocus: () => undefined,
                    onSave: () => undefined,
                    onBecameDirty: () => undefined,
                    onStateReplaced: () => undefined,
                },
            },
        });

        servers.showFile({
            bufferKey: `a:${path}`,
            path,
            servers: targets.map((entry) => ({
                target: entry,
                languageId: "typescript",
            })),
        });

        return view;
    };

    /** The socket opened last. */
    const latest = () => {
        const entry = sockets.at(-1);

        if (entry === undefined) {
            throw new Error("No socket was opened");
        }

        return entry;
    };

    /** Completes the handshake on the latest socket. */
    const accept = async (
        capabilities: Capabilities = {
            definitionProvider: true,
            hoverProvider: true,
        },
    ) => {
        const { socket } = latest();
        socket.event({ type: "ready" });
        await settle();
        answer(socket, "initialize", {
            capabilities: { textDocumentSync: 2, ...capabilities },
        });
        await settle();

        return socket;
    };

    /** The page's standing with the project's server, or with another one. */
    const connection = (of: LanguageServerTarget = target) =>
        servers.getSnapshot().connections.get(languageServerTargetKey(of));

    return {
        container,
        editor,
        servers,
        sockets,
        opened,
        references,
        origins,
        show,
        accept,
        latest,
        connection,
    };
}

/** A server that runs beside the project's own. */
export const companion = {
    ...target,
    configId: "tailwind",
    name: "Tailwind CSS",
} as const;

/** Shows a file that uses two servers and connects both. */
export async function setupTwo(content: string, capabilities?: Capabilities) {
    const page = await setup();
    const both = [target, companion];
    const view = page.show("a.ts", content, both);
    page.servers.attach(target, "1");
    const main = await page.accept(capabilities);
    page.servers.attach(companion, "2");
    const other = await page.accept(capabilities);

    return { ...page, view, main, other, both };
}
