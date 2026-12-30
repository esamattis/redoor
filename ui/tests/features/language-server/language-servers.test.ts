// @vitest-environment jsdom

import {
    afterEach,
    beforeEach,
    expect,
    onTestFinished,
    test,
    vi,
} from "vitest";
import { currentCompletions, startCompletion } from "@codemirror/autocomplete";
import { diagnosticCount, forEachDiagnostic } from "@codemirror/lint";
import type { EditorView } from "@codemirror/view";
import { QueryClient } from "@tanstack/react-query";
import { z } from "zod";

import { formatEditorPosition } from "#ui/utils/editor-position.ts";
import { EditorWorkspace } from "#ui/features/editor/open-files/editor-workspace.ts";
import { ACTIVITY_DELAY_MS } from "#ui/features/language-server/activity.ts";
import { LanguageServerClient } from "#ui/features/language-server/client/client.ts";
import { languageServerActions } from "#ui/features/language-server/editor/editor-actions.ts";
import { FakeSocket } from "../../helpers/fake-socket.ts";
import {
    LanguageServers,
    RECONNECT_DELAYS_MS,
    SYNC_DELAY_MS,
    UNUSED_DETACH_MS,
} from "#ui/features/language-server/language-servers.ts";
import { LanguageServerOrigins } from "#ui/features/language-server/origins.ts";
import { ReferenceSearches } from "#ui/features/language-server/references/reference-searches.ts";
import { languageServerTargetKey } from "#ui/features/language-server/selection.ts";
import type { LanguageServerTarget } from "#ui/features/language-server/selection.ts";

// JSDOM does not measure text ranges, while CodeMirror only needs stable stubs here.
Range.prototype.getClientRects = () => document.body.getClientRects();

Range.prototype.getBoundingClientRect = () => new DOMRect();

const target = {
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
function documentMessages(socket: FakeSocket) {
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

/** Answers the latest request of a method, as the server would. */
function answer(socket: FakeSocket, method: string, result: unknown) {
    const request = socket.sent
        .map((text) => messageSchema.parse(JSON.parse(text)))
        .filter((message) => message.method === method)
        .at(-1);

    if (request?.id === undefined) {
        throw new Error(`The page sent no ${method} request`);
    }

    socket.message({ jsonrpc: "2.0", id: request.id, result });
}

/** Lets promises and queued microtasks finish without moving the clock. */
async function settle() {
    await vi.advanceTimersByTimeAsync(0);
}

let container: HTMLElement;

beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement("div");
    document.body.append(container);
});

afterEach(() => {
    vi.useRealTimers();
    container.remove();
});

/** What a test's server says it can do, besides taking documents. */
type Capabilities = {
    definitionProvider?: boolean;
    referencesProvider?: boolean;
    hoverProvider?: boolean;
    completionProvider?: { triggerCharacters?: string[] };
    signatureHelpProvider?: { triggerCharacters: string[] };
};

/** The real editor workspace and LSP client over sockets the test drives as the server. */
async function setup() {
    const editor = new EditorWorkspace(
        {
            putEditorBuffer: async (key) => ({ key, version: 1 }),
            deleteEditorBuffer: async (key) => ({ key, deleted: true }),
        },
        new QueryClient(),
    );

    onTestFinished(() => editor.deactivate(container));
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

test("showing a file never opens a connection by itself", async () => {
    const { show, sockets } = await setup();
    show("a.ts", "a");
    await settle();
    // Only an attach to a server that already runs connects; nothing can start one.
    expect(sockets).toEqual([]);
});

test("documents stay open across state swaps and close when their buffer is dropped", async () => {
    const { editor, servers, show, accept } = await setup();
    editor.setOpenKeys(["a:/app/a.ts", "a:/app/b.ts"]);
    show("a.ts", "a");
    servers.attach(target, "1");
    const socket = await accept();
    show("b.ts", "b");
    await settle();
    show("a.ts", "a");
    await settle();

    // Swapping the one view between files must not close or reopen anything.
    expect(documentMessages(socket)).toEqual([
        { method: "didOpen", file: "a.ts", version: 1, text: "a" },
        { method: "didOpen", file: "b.ts", version: 1, text: "b" },
    ]);

    editor.close("a:/app/b.ts");
    await settle();
    // Closing the file drops its buffer, and the server must stop using its text.
    expect(documentMessages(socket).at(-1)).toMatchObject({
        method: "didClose",
        file: "b.ts",
    });
});

test("the server gets unsaved text, also of hidden files, with growing versions", async () => {
    const { editor, servers, show, accept } = await setup();
    editor.setOpenKeys(["a:/app/a.ts", "a:/app/b.ts"]);
    const view = show("a.ts", "saved");
    view.dispatch({ changes: { from: 0, insert: "un" } });
    servers.attach(target, "1");
    const socket = await accept();

    // The document is opened as the user sees it, not as it is on the device.
    expect(documentMessages(socket)).toEqual([
        { method: "didOpen", file: "a.ts", version: 1, text: "unsaved" },
    ]);

    view.dispatch({ changes: { from: 7, insert: "1" } });
    view.dispatch({ changes: { from: 8, insert: "2" } });
    await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
    // Edits are sent once typing pauses, together.
    expect(documentMessages(socket).at(-1)).toEqual({
        method: "didChange",
        file: "a.ts",
        version: 2,
        text: "unsaved12",
    });

    view.dispatch({ changes: { from: 9, insert: "3" } });
    show("b.ts", "b");
    await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
    // An edit made just before switching files must not be lost.
    expect(documentMessages(socket)).toContainEqual({
        method: "didChange",
        file: "a.ts",
        version: 3,
        text: "unsaved123",
    });

    editor.close("a:/app/a.ts");
    await settle();
    editor.setOpenKeys(["a:/app/a.ts", "a:/app/b.ts"]);
    show("a.ts", "saved");
    await settle();
    // A server ignores versions lower than one it has seen, so reopening goes on counting.
    expect(documentMessages(socket).at(-1)).toMatchObject({
        method: "didOpen",
        file: "a.ts",
        version: 4,
    });
});

test("problems reported for a hidden file appear when it is shown, and go with the server", async () => {
    const { editor, servers, show, accept } = await setup();
    editor.setOpenKeys(["a:/app/a.ts", "a:/app/b.ts"]);
    show("a.ts", "aaa");
    servers.attach(target, "1");
    const socket = await accept();
    const view = show("b.ts", "bbb");
    await settle();

    socket.message({
        jsonrpc: "2.0",
        method: "textDocument/publishDiagnostics",
        params: {
            uri: "file:///app/a.ts",
            version: 1,
            diagnostics: [
                {
                    // Past the end on purpose: a server may be behind the text.
                    range: {
                        start: { line: 0, character: 1 },
                        end: { line: 9, character: 9 },
                    },
                    severity: 1,
                    message: "wrong",
                },
            ],
        },
    });
    // They belong to the other file, not to the one on screen.
    expect(diagnosticCount(view.state)).toBe(0);

    show("a.ts", "aaa");
    await settle();
    expect(diagnosticCount(view.state)).toBe(1);

    socket.event({ type: "stopped", reason: "requested", message: "" });
    // Nothing updates the marks any more, so they would only mislead.
    expect(diagnosticCount(view.state)).toBe(0);
});

test("a stopped server is not attached again, and a new run is", async () => {
    const { servers, show, accept, sockets, connection } = await setup();
    show("a.ts", "a");
    servers.attach(target, "1");
    const socket = await accept();
    socket.event({ type: "stopped", reason: "failed", message: "exit 1" });

    expect(connection()).toEqual({
        serverId: "1",
        type: "stopped",
        reason: "failed",
        message: "exit 1",
    });

    servers.attach(target, "1");
    await vi.advanceTimersByTimeAsync(60_000);
    // A crash must stay visible until the user starts the server again.
    expect(sockets).toHaveLength(1);

    servers.attach(target, "2");
    expect(sockets.at(-1)?.id).toBe("2");
});

test("a lost connection attaches to the same run again and reopens the documents", async () => {
    const { servers, show, accept, sockets, connection } = await setup();
    show("a.ts", "a");
    servers.attach(target, "1");
    (await accept()).drop();
    expect(connection()?.type).toBe("reconnecting");

    await vi.advanceTimersByTimeAsync(RECONNECT_DELAYS_MS[0] ?? 0);
    const socket = await accept();
    expect(connection()?.type).toBe("connected");
    // Reattaching must not take the server from a window that got it meanwhile.
    expect(sockets.map((entry) => [entry.id, entry.takeOver])).toEqual([
        ["1", false],
        ["1", false],
    ]);
    // The agent recognizes the page by its id and lets it replace its own dead socket.
    expect(sockets[0]?.windowId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(sockets[1]?.windowId).toBe(sockets[0]?.windowId);
    // The agent closed the documents with the old connection.
    expect(documentMessages(socket)).toEqual([
        { method: "didOpen", file: "a.ts", version: 1, text: "a" },
    ]);
});

test("reconnecting gives up, and asking again after that tries once more", async () => {
    const { servers, show, sockets, latest, connection } = await setup();
    show("a.ts", "a");
    servers.attach(target, "1");

    for (const delay of RECONNECT_DELAYS_MS) {
        latest().socket.drop();
        await vi.advanceTimersByTimeAsync(delay);
    }

    latest().socket.drop();
    expect(connection()?.type).toBe("lost");
    const attempts = sockets.length;
    await vi.advanceTimersByTimeAsync(20_000);
    // An agent that stays away must not be asked forever.
    expect(sockets).toHaveLength(attempts);

    // A fresh list still names the run, so the connection is worth another try.
    servers.attach(target, "1");
    expect(sockets).toHaveLength(attempts + 1);
});

test("a server used by another window is only taken on request", async () => {
    const { servers, show, sockets, latest, connection } = await setup();
    show("a.ts", "a");
    servers.attach(target, "1");
    latest().socket.event({ type: "in_use" });
    expect(connection()).toMatchObject({ type: "in_use", takenOver: false });

    servers.attach(target, "1");
    // The other window keeps it while it is attached.
    expect(sockets).toHaveLength(1);

    servers.takeOver(target);
    expect(latest().takeOver).toBe(true);
    latest().socket.event({ type: "taken_over" });
    expect(connection()).toMatchObject({ type: "in_use", takenOver: true });
    await vi.advanceTimersByTimeAsync(60_000);
    // Two windows must not take the server from each other in turns.
    expect(sockets).toHaveLength(2);

    servers.attach(target, "1", true);
    // Once the other window is gone nobody loses anything.
    expect(sockets).toHaveLength(3);
});

test("a server without loaded files is detached after a while", async () => {
    const { editor, servers, show, accept, connection } = await setup();
    editor.setOpenKeys(["a:/app/a.ts"]);
    show("a.ts", "a");
    servers.attach(target, "1");
    const socket = await accept();
    editor.deactivate(container);
    await vi.advanceTimersByTimeAsync(UNUSED_DETACH_MS * 2);
    // An open file keeps its document while another page is shown.
    expect(socket.isClosed).toBe(false);

    editor.close("a:/app/a.ts");
    await vi.advanceTimersByTimeAsync(UNUSED_DETACH_MS);
    // Detaching lets the agent stop a server that no window needs.
    expect(socket.isClosed).toBe(true);
    expect(connection()).toBeUndefined();
});

test("a definition in another file carries the server on, also through a second jump", async () => {
    const { servers, show, accept, opened, origins } = await setup();
    const view = show("a.ts", "import x");
    servers.attach(target, "1");
    const socket = await accept();

    /** Follows a definition and answers with a place in a file. */
    const jump = async (uri: string, line: number) => {
        view.state.facet(languageServerActions)?.goToDefinition(view, 0);
        await settle();
        answer(socket, "textDocument/definition", [
            {
                uri,
                range: {
                    start: { line, character: 2 },
                    end: { line, character: 3 },
                },
            },
        ]);
        await settle();
    };

    // The escaped form differs from ours, which must not matter.
    await jump("file:///lib/%40scope/one.ts", 4);
    // Lines and columns in URLs count from one, unlike the protocol's.
    expect(opened).toEqual(["/lib/@scope/one.ts#L5C3"]);
    expect(servers.originOf("a", "/lib/@scope/one.ts")).toEqual(target);

    // The opened file attaches to its origin, as the editor's hook does with the recorded one.
    const origin = origins.get("a", "/lib/@scope/one.ts");

    if (origin === null) {
        throw new Error("The origin was not recorded");
    }

    show("../lib/@scope/one.ts", "x");
    servers.showFile({
        bufferKey: "a:/app/../lib/@scope/one.ts",
        path: "/lib/@scope/one.ts",
        servers: [{ target: origin, languageId: "typescript" }],
    });
    await settle();
    await jump("file:///deep/two.d.ts", 0);
    expect(servers.originOf("a", "/deep/two.d.ts")).toEqual(target);
});

test("a definition in the same file moves the caret, and a missing one says so", async () => {
    const { servers, show, accept, opened } = await setup();
    const view = show(
        "a.ts",
        `use
def`,
    );
    servers.attach(target, "1");
    const socket = await accept();
    const start = { line: 1, character: 1 };

    view.state.facet(languageServerActions)?.goToDefinition(view, 0);
    await settle();
    answer(socket, "textDocument/definition", {
        uri: "file:///app/a.ts",
        range: { start, end: start },
    });
    await settle();
    // No navigation, which would add a history entry and reload the file.
    expect(opened).toEqual([]);
    expect(view.state.selection.main.head).toBe(5);

    view.state.facet(languageServerActions)?.goToDefinition(view, 0);
    await settle();
    answer(socket, "textDocument/definition", null);
    await settle();
    // Silence would look like a broken key.
    expect(servers.getSnapshot().notice?.message).toBe("No definition found");
});

test("a save is reported after the text it saved", async () => {
    const { servers, show, accept } = await setup();
    const view = show("a.ts", "a");
    servers.attach(target, "1");
    const socket = await accept();
    view.dispatch({ changes: { from: 1, insert: "b" } });
    servers.fileSaved("a:/app/a.ts");
    await settle();

    // rust-analyzer checks on save and must see the saved text, not wait for the debounce.
    expect(documentMessages(socket).map((message) => message.method)).toEqual([
        "didOpen",
        "didChange",
        "didSave",
    ]);
});

test("encrypted files never reach a server", async () => {
    const { editor, servers, show, accept } = await setup();
    show("a.ts", "a");
    servers.attach(target, "1");
    await accept();
    const [view, key] = [
        show("b.ts.redoorencrypted", "secret"),
        "a:/app/b.ts.redoorencrypted",
    ];
    editor.setLanguageServer(
        key,
        languageServerActions.of({
            goToDefinition: () => undefined,
            showReferences: () => undefined,
            showHover: () => undefined,
        }),
    );

    // The workspace refuses the connection even if a caller asks for it.
    expect(view.state.facet(languageServerActions)).toBeNull();
});

/** Work a server reports while it reads a project. */
const indexing = { title: "Indexing", message: "1/9", percentage: 11 };

test("work is shown once it lasts, follows its reports and ends at once", async () => {
    const { servers, show, accept, connection } = await setup();
    show("a.ts", "a");
    servers.attach(target, "1");
    const socket = await accept();
    socket.event({ type: "activity", activity: null });
    expect(connection()).toMatchObject({ type: "connected", activity: null });

    socket.event({ type: "activity", activity: indexing });
    await vi.advanceTimersByTimeAsync(ACTIVITY_DELAY_MS - 1);
    socket.event({ type: "activity", activity: null });
    await vi.advanceTimersByTimeAsync(ACTIVITY_DELAY_MS);
    // Short checks run while typing and would make the toolbar flicker.
    expect(connection()).toMatchObject({ activity: null });

    socket.event({ type: "activity", activity: indexing });
    await vi.advanceTimersByTimeAsync(ACTIVITY_DELAY_MS - 1);
    const later = { ...indexing, message: "2/9", percentage: 22 };
    socket.event({ type: "activity", activity: later });
    await vi.advanceTimersByTimeAsync(1);
    // Reports that keep coming must not push the first showing back forever.
    expect(connection()).toMatchObject({ activity: later });

    socket.event({ type: "activity", activity: indexing });
    expect(connection()).toMatchObject({ activity: indexing });
    socket.event({ type: "activity", activity: null });
    // Ready is what the user waits for, so it is never delayed.
    expect(connection()).toMatchObject({ activity: null });
});

test("work reported during the handshake is shown once connected", async () => {
    const { servers, show, accept, latest, connection } = await setup();
    show("a.ts", "a");
    servers.attach(target, "1");
    latest().socket.event({ type: "activity", activity: indexing });
    await vi.advanceTimersByTimeAsync(ACTIVITY_DELAY_MS);
    // The connection itself is not ready yet, which is a state of its own.
    expect(connection()?.type).toBe("connecting");
    await accept();
    expect(connection()).toMatchObject({
        type: "connected",
        activity: indexing,
    });
});

test.each([
    { type: "stopped", reason: "failed", message: "" },
    { type: "taken_over" },
] as const)("work ends with the connection: $type", async (end) => {
    const { servers, show, accept, connection } = await setup();
    show("a.ts", "a");
    servers.attach(target, "1");
    const socket = await accept();
    socket.event({ type: "activity", activity: indexing });
    socket.event(end);
    await vi.advanceTimersByTimeAsync(ACTIVITY_DELAY_MS);
    // A late timer must not turn an ended connection back into a busy one.
    expect(connection()?.type).toBe(
        end.type === "stopped" ? "stopped" : "in_use",
    );

    servers.takeOver(target);
    await accept();
    // The next connection starts from its own server's report.
    expect(connection()).toMatchObject({ type: "connected", activity: null });
});

test("finding nothing while the server works says that results may be incomplete", async () => {
    const { servers, show, accept, references } = await setup();
    const view = show("a.ts", "word");
    servers.attach(target, "1");
    const socket = await accept({
        definitionProvider: true,
        hoverProvider: true,
        referencesProvider: true,
    });
    socket.event({ type: "activity", activity: indexing });

    view.state.facet(languageServerActions)?.goToDefinition(view, 0);
    await settle();
    answer(socket, "textDocument/definition", null);
    await settle();
    // "No definition found" would be wrong a minute later; this also needs no delay.
    expect(servers.getSnapshot().notice?.message).toBe(
        "TypeScript is still indexing, results may be incomplete",
    );

    servers.dismissNotice();
    view.state.facet(languageServerActions)?.showHover(view, 0);
    await settle();
    answer(socket, "textDocument/hover", null);
    await settle();
    expect(servers.getSnapshot().notice?.message).toBe(
        "TypeScript is still indexing, results may be incomplete",
    );

    view.state.facet(languageServerActions)?.showReferences(view, 0);
    await settle();
    answer(socket, "textDocument/references", null);
    await settle();
    // The empty list explains itself, or it would read as "unused".
    expect(references.get("entry")?.status).toMatchObject({
        references: [],
        hint: "TypeScript is still indexing, results may be incomplete",
    });
});

test("two pages have different ids, so one cannot replace the other unasked", async () => {
    const first = await setup();
    first.show("a.ts", "a");
    first.servers.attach(target, "1");
    const second = await setup();
    second.servers.attach(target, "1");
    expect(second.latest().windowId).not.toBe(first.latest().windowId);
});

/** Reports one problem on the first line. */
function report(
    socket: FakeSocket,
    version: number,
    problem: { from: number; to: number; message: string },
) {
    socket.message({
        jsonrpc: "2.0",
        method: "textDocument/publishDiagnostics",
        params: {
            uri: "file:///app/a.ts",
            version,
            diagnostics: [
                {
                    range: {
                        start: { line: 0, character: problem.from },
                        end: { line: 0, character: problem.to },
                    },
                    message: problem.message,
                },
            ],
        },
    });
}

/** Lists the marked texts with their messages. */
function marks(view: EditorView) {
    const found: string[] = [];

    forEachDiagnostic(view.state, (diagnostic, from, to) => {
        found.push(`${view.state.sliceDoc(from, to)}: ${diagnostic.message}`);
    });

    return found;
}

test("a report about an earlier version is moved through the edits made since", async () => {
    const { servers, show, accept } = await setup();
    const view = show("a.ts", "ok bad ok");
    servers.attach(target, "1");
    const socket = await accept();

    for (const text of ["x", "yy"]) {
        view.dispatch({ changes: { from: 0, insert: text } });
        await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
    }

    // One more edit that the server was not even told about yet.
    view.dispatch({ changes: { from: 0, insert: "zzz" } });
    report(socket, 1, { from: 3, to: 6, message: "old" });
    // rust-analyzer does not repeat an unchanged problem, so this is the only report of it.
    expect(marks(view)).toEqual(["bad: old"]);

    report(socket, 3, { from: 6, to: 9, message: "new" });
    expect(marks(view)).toEqual(["bad: new"]);
    report(socket, 2, { from: 0, to: 1, message: "late" });
    // A slower check of an older text must not undo what is known since.
    expect(marks(view)).toEqual(["bad: new"]);
});

test("a problem goes with its text, and marks survive a replaced state", async () => {
    const { editor, servers, show, accept } = await setup();
    const view = show("a.ts", "ok bad ok");
    servers.attach(target, "1");
    const socket = await accept();
    report(socket, 1, { from: 3, to: 6, message: "wrong" });

    // Discarding builds a new editor state, which starts without marks.
    view.dispatch({ changes: { from: 0, insert: "edit " } });
    editor.discard("a:/app/a.ts", "ok bad ok");
    await settle();
    expect(marks(view)).toEqual(["bad: wrong"]);

    view.dispatch({ changes: { from: 2, to: 6 } });
    await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
    editor.discard("a:/app/a.ts", "ok ok");
    await settle();
    // The marked word is gone, so no other text may inherit its problem.
    expect(marks(view)).toEqual([]);
});

test("an edit of half a character is sent as an edit of the whole one", async () => {
    const { servers, show, accept } = await setup();
    // Long enough for the client to send ranges instead of the whole text.
    const view = show("a.ts", `🟢${"x".repeat(2000)}`);
    servers.attach(target, "1");
    const socket = await accept();
    // What a command working on UTF-16 units does.
    view.dispatch({ changes: { from: 1, to: 2, insert: "\udd34" } });
    await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);

    expect(socket.sent.at(-1)).toContain(
        '"range":{"start":{"line":0,"character":0},"end":{"line":0,"character":2}},"text":"🔴"',
    );
});

test.each([
    [
        "the caret moved",
        ({ view }: { view: EditorView }) =>
            view.dispatch({ selection: { anchor: 3 } }),
    ],
    [
        "the text changed",
        ({ view }: { view: EditorView }) =>
            view.dispatch({ changes: { from: 4, insert: "x" } }),
    ],
    ["the editor was left", ({ leave }: { leave: () => void }) => leave()],
    [
        "another file was shown",
        ({ showOther }: { showOther: () => void }) => showOther(),
    ],
] as const)("an answer is dropped when %s meanwhile", async (_name, change) => {
    const { editor, servers, show, accept, opened } = await setup();
    const view = show("a.ts", "word");
    servers.attach(target, "1");
    const socket = await accept();
    view.state.facet(languageServerActions)?.goToDefinition(view, 0);
    await settle();
    change({
        view,
        leave: () => editor.deactivate(container),
        showOther: () => {
            show("b.ts", "word");
        },
    });
    await settle();
    answer(socket, "textDocument/definition", {
        uri: "file:///app/c.ts",
        range: {
            start: { line: 0, character: 0 },
            end: { line: 0, character: 0 },
        },
    });
    await settle();
    // A jump long after the key press would tear the reader away from something else.
    expect(opened).toEqual([]);
    expect(servers.getSnapshot().notice).toBeNull();
});

test("only the newest question may act", async () => {
    const { servers, show, accept } = await setup();
    const view = show("a.ts", "word");
    servers.attach(target, "1");
    const socket = await accept();
    view.state.facet(languageServerActions)?.goToDefinition(view, 0);
    view.state.facet(languageServerActions)?.showHover(view, 0);
    await settle();
    answer(socket, "textDocument/definition", null);
    await settle();
    // The reader asked for something else since.
    expect(servers.getSnapshot().notice).toBeNull();
    answer(socket, "textDocument/hover", null);
    await settle();
    expect(servers.getSnapshot().notice?.message).toBe("No information here");
});

/** A server that runs beside the project's own. */
const companion = {
    ...target,
    configId: "tailwind",
    name: "Tailwind CSS",
} as const;

/** Shows a file that uses two servers and connects both. */
async function setupTwo(content: string, capabilities?: Capabilities) {
    const page = await setup();
    const both = [target, companion];
    const view = page.show("a.ts", content, both);
    page.servers.attach(target, "1");
    const main = await page.accept(capabilities);
    page.servers.attach(companion, "2");
    const other = await page.accept(capabilities);

    return { ...page, view, main, other, both };
}

test("every server of a file gets its text, edits, saves and close", async () => {
    const { editor, servers, show, view, main, other, both } =
        await setupTwo("a");
    editor.setOpenKeys(["a:/app/a.ts", "a:/app/b.ts"]);
    view.dispatch({ changes: { from: 1, insert: "b" } });
    await vi.advanceTimersByTimeAsync(SYNC_DELAY_MS);
    view.dispatch({ changes: { from: 2, insert: "c" } });
    servers.fileSaved("a:/app/a.ts");
    await settle();
    show("b.ts", "b", both);
    editor.close("a:/app/a.ts");
    await settle();

    for (const socket of [main, other]) {
        // Each server counts versions and syncs by itself, so neither can miss an edit that
        // was already sent to the other.
        expect(
            documentMessages(socket)
                .filter(({ file }) => file === "a.ts")
                .map(({ method, version, text }) => [method, version, text]),
        ).toEqual([
            ["didOpen", 1, "a"],
            ["didChange", 2, "ab"],
            ["didChange", 3, "abc"],
            ["didSave", undefined, undefined],
            ["didClose", undefined, undefined],
        ]);
    }
});

test("problems of several servers are shown together and leave with their server", async () => {
    const { view, main, other, connection } = await setupTwo("one two");
    report(main, 1, { from: 0, to: 3, message: "main" });
    report(other, 1, { from: 4, to: 7, message: "other" });
    // CodeMirror keeps one list, which the second report must not take from the first.
    expect(marks(view)).toEqual(["one: main", "two: other"]);

    report(main, 1, { from: 4, to: 7, message: "main again" });
    expect(marks(view).sort()).toEqual(["two: main again", "two: other"]);

    view.dispatch({ changes: { from: 0, insert: "zz " } });
    other.event({ type: "stopped", reason: "requested", message: "" });
    await settle();
    // The remaining server does not repeat its report, so its marks must be kept for it, also
    // when it has not been told about the last edit.
    expect(marks(view)).toEqual(["two: main again"]);
    expect(connection()?.type).toBe("connected");
    expect(connection(companion)?.type).toBe("stopped");
    // It keeps the document open; closing it would lose its knowledge about the file.
    expect(documentMessages(main).map(({ method }) => method)).toEqual([
        "didOpen",
    ]);
});

test("a definition comes from the most preferred server that finds one", async () => {
    const { view, main, other, opened, servers } = await setupTwo("word");
    const start = { line: 2, character: 0 };

    /** Asks both servers and answers in the given order. */
    const jump = async (answers: [FakeSocket, string | null][]) => {
        view.state.facet(languageServerActions)?.goToDefinition(view, 0);
        await settle();

        for (const [socket, uri] of answers) {
            answer(
                socket,
                "textDocument/definition",
                uri === null ? null : { uri, range: { start, end: start } },
            );
            await settle();
        }
    };

    await jump([
        [other, "file:///other.ts"],
        [main, "file:///main.ts"],
    ]);
    // Which server is faster must not decide where a jump leads, and it leads to one place.
    expect(opened).toEqual(["/main.ts#L3C1"]);

    await jump([
        [main, null],
        [other, "file:///other.ts"],
    ]);
    expect(opened.at(-1)).toEqual("/other.ts#L3C1");
    // The opened file stays with the server that knows it.
    expect(servers.originOf("a", "/other.ts")).toEqual(companion);
    expect(servers.getSnapshot().notice).toBeNull();

    await jump([
        [main, null],
        [other, null],
    ]);
    expect(servers.getSnapshot().notice?.message).toBe("No definition found");
});

test("only servers that can answer are asked", async () => {
    const { show, servers, accept, opened } = await setup();
    const view = show("a.ts", "word", [target, companion]);
    servers.attach(target, "1");
    const linter = await accept({});
    servers.attach(companion, "2");
    const other = await accept();
    view.state.facet(languageServerActions)?.goToDefinition(view, 0);
    await settle();
    const start = { line: 0, character: 0 };
    answer(other, "textDocument/definition", {
        uri: "file:///other.ts",
        range: { start, end: start },
    });
    await settle();
    // A linter would answer with an error, which is nothing the reader needs to know.
    expect(linter.sent.join()).not.toContain("textDocument/definition");
    expect(opened).toHaveLength(1);
});

test("requested hover information of all servers is shown in one tooltip", async () => {
    const { view, main, other } = await setupTwo("word");
    view.state.facet(languageServerActions)?.showHover(view, 0);
    await settle();
    answer(other, "textDocument/hover", { contents: "from other" });
    answer(main, "textDocument/hover", { contents: "from main" });
    await settle();
    const tooltip = view.dom.querySelector("[role=tooltip]")?.textContent;
    // Both know something about the place, the preferred server first.
    expect(tooltip).toMatch(/from main[^]*from other/);
});

test("completions of all servers are offered together", async () => {
    const { view, main, other } = await setupTwo("wo", {
        completionProvider: {},
    });
    view.dispatch({ selection: { anchor: 2 } });
    startCompletion(view);
    await vi.advanceTimersByTimeAsync(100);
    answer(main, "textDocument/completion", [{ label: "word" }]);
    answer(other, "textDocument/completion", [{ label: "world" }]);
    await vi.advanceTimersByTimeAsync(200);
    // The library asks only the first server it finds, so this needs a source per server.
    expect(
        currentCompletions(view.state).map((option) => option.label),
    ).toEqual(["word", "world"]);
});

test("signature help comes from the first server that has it, also when servers change", async () => {
    const { show, servers, accept } = await setup();
    const view = show("a.ts", "f", [target, companion]);
    const signatures = { signatureHelpProvider: { triggerCharacters: ["("] } };
    servers.attach(companion, "2");
    const other = await accept(signatures);
    servers.attach(target, "1");
    const main = await accept(signatures);

    /** Types an opening parenthesis, which asks for help. */
    const type = async () => {
        view.dispatch({
            changes: { from: view.state.doc.length, insert: "(" },
            userEvent: "input.type",
        });
        await settle();
    };

    await type();
    // Two tooltips would cover each other, so the preferred server took over.
    expect(main.sent.join()).toContain("textDocument/signatureHelp");
    expect(other.sent.join()).not.toContain("textDocument/signatureHelp");

    report(other, 1, { from: 0, to: 1, message: "still shown" });
    // Losing the signature help must not make a server forget that its file is on screen.
    expect(marks(view)).toEqual(["f: still shown"]);

    main.event({ type: "stopped", reason: "requested", message: "" });
    await type();
    expect(other.sent.join()).toContain("textDocument/signatureHelp");
});

test("switching to another server of a group closes the file in the first", async () => {
    const { show, servers, accept } = await setup();
    show("a.ts", "a");
    servers.attach(target, "1");
    const first = await accept();
    show("a.ts", "a", [companion]);
    servers.attach(companion, "2");
    const second = await accept();
    // The first server may still serve other files, but must not go on checking this one.
    expect(documentMessages(first).at(-1)?.method).toBe("didClose");
    expect(documentMessages(second).at(-1)?.method).toBe("didOpen");
});

/** What a server that only knows references offers. */
const finder = { referencesProvider: true };

/** A list of places in files, with lines counted from zero as in the protocol. */
function places(...entries: [uri: string, line: number][]) {
    return entries.map(([uri, line]) => ({
        uri,
        range: { start: { line, character: 0 }, end: { line, character: 0 } },
    }));
}

/** Reads the shown search as path and line, or the state it is in without a result. */
function listed(references: ReferenceSearches) {
    const status = references.get("entry")?.status;

    return status?.type === "found"
        ? status.references.map(({ path, line }) => `${path}:${String(line)}`)
        : status?.type;
}

test("references show the unsaved text of open files", async () => {
    const { editor, servers, show, accept, references } = await setup();
    editor.setOpenKeys(["a:/app/a.ts", "a:/app/b.ts"]);
    show("a.ts", "saved").dispatch({ changes: { from: 0, insert: "un" } });
    servers.attach(target, "1");
    const socket = await accept(finder);
    const view = show("b.ts", "word");
    await settle();
    view.state.facet(languageServerActions)?.showReferences(view, 1);
    // The list opens before the answer, under the name of the word asked about.
    expect(references.get("entry")).toMatchObject({
        symbol: "word",
        path: "/app/b.ts",
        status: { type: "searching" },
    });
    await settle();
    // Without the declaration the reader could not see what the uses refer to.
    expect(socket.sent.at(-1)).toContain('"includeDeclaration":true');
    answer(
        socket,
        "textDocument/references",
        places(["file:///app/a.ts", 0], ["file:///app/c.ts", 4]),
    );
    await settle();

    const status = references.get("entry")?.status;
    // The server counted lines in the text it was given, which the device does not have.
    expect(
        status?.type === "found"
            ? status.references.map(({ code }) => code?.line)
            : status,
    ).toEqual(["unsaved", undefined]);
});

test("closing the list cancels the question", async () => {
    const { servers, show, accept, references } = await setup();
    const view = show("a.ts", "word");
    servers.attach(target, "1");
    const socket = await accept(finder);
    view.state.facet(languageServerActions)?.showReferences(view, 0);
    await settle();

    const request = z
        .object({ id: z.number() })
        .parse(JSON.parse(socket.sent.at(-1) ?? ""));

    references.close("entry");
    await settle();
    // Searching a large project is work the server should not do for nobody.
    expect(JSON.parse(socket.sent.at(-1) ?? "")).toMatchObject({
        method: "$/cancelRequest",
        params: { id: request.id },
    });
    answer(socket, "textDocument/references", places(["file:///app/a.ts", 0]));
    await settle();
    expect(references.get("entry")).toBeUndefined();
});

test("references come from the most preferred server that finds some", async () => {
    const found = await setupTwo("word", finder);
    const { view, main, other, references, servers, opened } = found;

    view.state.facet(languageServerActions)?.showReferences(view, 0);
    await settle();
    answer(other, "textDocument/references", places(["file:///other.ts", 0]));
    await settle();
    // The faster server must not decide what is listed.
    expect(listed(references)).toBe("searching");
    answer(main, "textDocument/references", places(["file:///main.ts", 0]));
    await settle();
    expect(listed(references)).toEqual(["/main.ts:1"]);

    view.state.facet(languageServerActions)?.showReferences(view, 0);
    await settle();
    answer(main, "textDocument/references", null);
    answer(other, "textDocument/references", places(["file:///other.ts", 2]));
    await settle();
    expect(listed(references)).toEqual(["/other.ts:3"]);

    // The opened file must go to the server that found it, not to the preferred one.
    const status = references.get("entry")?.status;
    expect(status).toMatchObject({ target: companion });
    const position = { line: 3 };
    servers.openLocation(companion, { path: "/other.ts", position });
    expect(opened).toEqual(["/other.ts#L3"]);
    // A dependency outside the project stays with the server that knows it.
    expect(servers.originOf("a", "/other.ts")).toEqual(companion);
});

test("no list opens when no server can find references", async () => {
    const { servers, show, accept, references } = await setup();
    const view = show("a.ts", "word");
    servers.attach(target, "1");
    const socket = await accept();
    view.state.facet(languageServerActions)?.showReferences(view, 0);
    await settle();
    // Asking anyway would only bring an error the reader can do nothing about.
    expect(socket.sent.join()).not.toContain("textDocument/references");
    expect(references.get("entry")).toBeUndefined();
    expect(servers.getSnapshot().notice?.message).toBe(
        "The language server cannot find references",
    );
});

test("a definition asked for earlier does not jump away from the list", async () => {
    const { servers, show, accept, opened } = await setup();
    const view = show("a.ts", "word");
    servers.attach(target, "1");
    const socket = await accept({ ...finder, definitionProvider: true });
    view.state.facet(languageServerActions)?.goToDefinition(view, 0);
    view.state.facet(languageServerActions)?.showReferences(view, 0);
    await settle();
    answer(socket, "textDocument/definition", places(["file:///app/b.ts", 0]));
    await settle();
    expect(opened).toEqual([]);
});
