import type { Extension, Text } from "@codemirror/state";

import type { LanguageServerActivity } from "#bindings/LanguageServerActivity";
import type { LanguageServerStopReason } from "#bindings/LanguageServerStopReason";
import { DelayedActivity } from "./activity.ts";
import type {
    LanguageServerClient,
    LanguageServerClientOptions,
} from "#ui/features/language-server/client/client.ts";
import type { LanguageServerOrigins } from "./origins.ts";
import type { ReferenceRequest } from "#ui/features/language-server/references/references.ts";
import { languageServerTargetKey } from "./selection.ts";
import type { LanguageServerTarget } from "./selection.ts";
import type {
    FileLocation,
    ServerDocument,
} from "#ui/features/language-server/client/server-document.ts";
import { LanguageServerTransport } from "#ui/features/language-server/client/transport.ts";
import type {
    LanguageServerSocket,
    TransportEnd,
} from "#ui/features/language-server/client/transport.ts";
import { getErrorMessage } from "#ui/utils/error.ts";
import { ExternalStore } from "#ui/utils/external-store.ts";

/** How this window stands to the server run `serverId`. */
export type LanguageServerConnection = { serverId: string } & (
    | { type: "connecting" }
    /** The connection dropped while the server may still run; attaching again on its own. */
    | { type: "reconnecting" }
    /** `activity` is what the server is busy with, once that lasted long enough to show. */
    | { type: "connected"; activity: LanguageServerActivity | null }
    /** Another window uses it, either since before or because it took it over. */
    | { type: "in_use"; takenOver: boolean }
    | {
          type: "stopped";
          reason: LanguageServerStopReason | null;
          message: string;
      }
    /** Reconnecting gave up; `message` says why when it is known. */
    | { type: "lost"; message: string }
);

/** What components read about the page's language servers. */
export type LanguageServersSnapshot = {
    /** By `languageServerTargetKey`. */
    connections: ReadonlyMap<string, LanguageServerConnection>;
    /** Suggestions and stop messages closed in this page, by the id the banner has. */
    dismissed: ReadonlySet<string>;
    /** The outcome of an action that had nothing to show, such as a missing definition. */
    notice: { id: number; message: string } | null;
};

/** The editor buffers as this class needs them, which the editor workspace provides. */
export type LanguageServerDocuments = {
    subscribe: (listener: () => void) => () => void;
    subscribeDocument: (listener: () => void) => () => void;
    /** The newest text of a loaded buffer, or null while it is not loaded. */
    document: (key: string) => Text | null;
    /** Gives a buffer's editor state its servers' extension, or takes it away with null. */
    setLanguageServer: (key: string, extension: Extension | null) => void;
};

/** One server a file uses. */
export type FileServer = {
    target: LanguageServerTarget;
    /** LSP `languageId` the server's config gives the file. */
    languageId: string;
};

/** A file shown in the editor that belongs to the projects of some servers. */
export type LanguageServerFile = {
    bufferKey: string;
    path: string;
    /** Every server the file uses together, the most preferred one first. */
    servers: readonly FileServer[];
};

/** The client as this class uses it. */
export type LanguageServerClientHandle = Pick<
    LanguageServerClient,
    "connect" | "openFile" | "closeFile" | "sync" | "didSave" | "dispose"
>;

/** What a socket has to tell the agent to attach. */
export type LanguageServerAttachRequest = {
    target: LanguageServerTarget;
    serverId: string;
    /** Takes the server from another window; never set when reconnecting. */
    takeOver: boolean;
    /** See `createWindowId`. */
    windowId: string;
};

/**
 * Names this load of the page to the agent, which may still hold the page's own dead socket
 * when it reconnects and would otherwise refuse it as another window. It is kept in memory
 * only, since duplicating a tab copies its session storage and would give two windows one id.
 * `crypto.randomUUID` is not used because it needs a secure context.
 */
function createWindowId(): string {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    // The version and variant bits of a random UUID.
    bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
    bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;

    return [...bytes]
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("")
        .replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-");
}

/** Everything the owner provides. */
export type LanguageServersOptions = {
    documents: LanguageServerDocuments;
    openSocket: (request: LanguageServerAttachRequest) => LanguageServerSocket;
    /** Loads the LSP client on first use, which keeps it out of the startup bundle. */
    createClient: (
        options: LanguageServerClientOptions,
    ) => Promise<LanguageServerClientHandle>;
    /** Remembers which server led to a file, so that file keeps using it. */
    origins: LanguageServerOrigins;
    /** Opens a definition or a reference in a file of the device. */
    openLocation: (agentId: string, location: FileLocation) => void;
    /** Shows a search for references, which the user's dialog decides the fate of. */
    showReferences: (request: ReferenceRequest) => void;
    /** A server stopped or could not be reached, so its listed state is out of date. */
    onServersChanged: (agentId: string) => void;
    /** The browser's sign-in session ended, which the socket reported on close. */
    onSessionEnded: () => void;
};

/**
 * Waits between automatic attach attempts after a lost connection. Capped, so an agent that
 * stays away ends in a "Reconnect" action instead of retrying forever.
 */
export const RECONNECT_DELAYS_MS = [500, 1000, 2000, 4000, 8000];

/** Debounce before typed text is sent, so diagnostics follow a pause and not every key. */
export const SYNC_DELAY_MS = 400;

/**
 * How long a server stays attached without any loaded file, so stepping from one previewed
 * file to the next does not reattach, while a server nobody uses can be stopped by the agent.
 */
export const UNUSED_DETACH_MS = 30_000;

/** What the editor needs to know about a file besides what was shown. */
type BoundFile = LanguageServerFile & {
    /** Whether its buffer was seen, since the buffer is created after the file shows. */
    isLoaded: boolean;
    /** The connected servers' documents that `extension` was built from. */
    documents: readonly ServerDocument[];
    /** Kept while the servers stay the same, so the editor is not reconfigured for nothing. */
    extension: Extension | null;
};

/** The live parts of one attachment. A replaced one is recognized by its identity. */
type Attachment = {
    target: LanguageServerTarget;
    serverId: string;
    transport: LanguageServerTransport | null;
    client: LanguageServerClientHandle | null;
    attempt: number;
    retryTimer: ReturnType<typeof setTimeout> | null;
    activity: DelayedActivity;
    /** The activity the editor shows, kept while the handshake still runs. */
    shownActivity: LanguageServerActivity | null;
};

/**
 * Owns the page's connections to language servers, one per config and project, for the lifetime of the
 * page, because open files keep their buffers while the user moves between routes.
 *
 * It only ever attaches to servers that already run. Starting one is an explicit user action
 * that components send over REST; nothing here can start a server, also not after a crash or
 * a lost connection.
 */
export class LanguageServers extends ExternalStore<LanguageServersSnapshot> {
    private readonly windowId = createWindowId();
    private readonly files = new Map<string, BoundFile>();
    private readonly attachments = new Map<string, Attachment>();
    private readonly unusedTimers = new Map<
        string,
        ReturnType<typeof setTimeout>
    >();

    private syncTimer: ReturnType<typeof setTimeout> | null = null;
    private isReconcileQueued = false;
    private nextNoticeId = 1;

    /** Follows the editor's buffers from the start; without connections that costs nothing. */
    constructor(private readonly options: LanguageServersOptions) {
        super({
            connections: new Map(),
            dismissed: new Set(),
            notice: null,
        });
        options.documents.subscribe(() => this.queueReconcile());
        options.documents.subscribeDocument(() => {
            this.queueReconcile();
            this.scheduleSync();
        });
    }

    /**
     * Records that a file is on screen and which servers it uses, replacing those it used
     * before. Its document is then open in each of them while the buffer stays loaded and this
     * window is attached.
     */
    showFile(file: LanguageServerFile) {
        const known = this.files.get(file.bufferKey);

        // The servers of a file can change, for example when a Cargo.toml was added or the
        // user switched to another server of the same group.
        for (const server of known?.servers ?? []) {
            const isKept = file.servers.some(
                (next) =>
                    languageServerTargetKey(next.target) ===
                        languageServerTargetKey(server.target) &&
                    next.languageId === server.languageId,
            );

            if (!isKept) {
                this.attachmentOf(server.target)?.client?.closeFile(file);
            }
        }

        this.files.set(file.bufferKey, {
            ...file,
            isLoaded: this.options.documents.document(file.bufferKey) !== null,
            documents: known?.documents ?? [],
            extension: known?.extension ?? null,
        });
        this.queueReconcile();
    }

    /** Forgets a file that was left before its buffer was ever loaded. */
    leaveFile(bufferKey: string) {
        if (this.options.documents.document(bufferKey) === null) {
            const file = this.files.get(bufferKey);

            if (file !== undefined) {
                this.dropFile(file);
            }
        }
    }

    /**
     * Attaches to a running server. Asking again for the same run is harmless: it only retries
     * after the connection was given up, or when `isFree` tells that no other window uses the
     * server any more. A run that stopped is never attached again.
     */
    attach(target: LanguageServerTarget, serverId: string, isFree = false) {
        const connection = this.connection(target);

        if (
            connection?.serverId === serverId &&
            connection.type !== "lost" &&
            !(connection.type === "in_use" && isFree)
        ) {
            return;
        }

        this.connect(target, serverId, false);
    }

    /** Takes the server from the window that uses it. */
    takeOver(target: LanguageServerTarget) {
        const connection = this.connection(target);

        if (connection !== null) {
            this.connect(target, connection.serverId, true);
        }
    }

    /** Attaches again after automatic reconnecting gave up. */
    reconnect(target: LanguageServerTarget) {
        const connection = this.connection(target);

        if (connection?.type === "lost") {
            this.connect(target, connection.serverId, false);
        }
    }

    /** The project whose server led to a file through go to definition, or null. */
    originOf(agentId: string, path: string): LanguageServerTarget | null {
        return this.options.origins.get(agentId, path);
    }

    /** Reports a file saved in this page, which some servers wait for before checking it. */
    fileSaved(bufferKey: string) {
        const file = this.files.get(bufferKey);

        for (const server of file?.servers ?? []) {
            this.attachmentOf(server.target)?.client?.didSave(bufferKey);
        }
    }

    /** Hides a suggestion or stop message for the rest of this page's life. */
    dismiss(id: string) {
        const current = this.getSnapshot();
        this.publish({
            ...current,
            dismissed: new Set([...current.dismissed, id]),
        });
    }

    /** Closes the shown notice. */
    dismissNotice() {
        this.publish({ ...this.getSnapshot(), notice: null });
    }

    /** The current standing with a project's server, or null before any attachment. */
    private connection(
        target: LanguageServerTarget,
    ): LanguageServerConnection | null {
        return (
            this.getSnapshot().connections.get(
                languageServerTargetKey(target),
            ) ?? null
        );
    }

    /** The attachment of a project, which may still be connecting. */
    private attachmentOf(target: LanguageServerTarget) {
        return this.attachments.get(languageServerTargetKey(target));
    }

    /** Whether an attachment has not been replaced or released meanwhile. */
    private isCurrent(attachment: Attachment) {
        return this.attachmentOf(attachment.target) === attachment;
    }

    /** Publishes the standing with a project's server; null forgets it. */
    private setConnection(
        target: LanguageServerTarget,
        connection: LanguageServerConnection | null,
    ) {
        const current = this.getSnapshot();
        const connections = new Map(current.connections);

        if (connection === null) {
            connections.delete(languageServerTargetKey(target));
        } else {
            connections.set(languageServerTargetKey(target), connection);
        }

        this.publish({ ...current, connections });
    }

    /** Replaces a project's attachment by a new one. */
    private connect(
        target: LanguageServerTarget,
        serverId: string,
        takeOver: boolean,
    ) {
        this.release(target);

        const attachment: Attachment = {
            target,
            serverId,
            transport: null,
            client: null,
            attempt: 0,
            retryTimer: null,
            shownActivity: null,
            activity: new DelayedActivity((activity) => {
                attachment.shownActivity = activity;

                if (attachment.client !== null) {
                    this.publishConnected(attachment);
                }
            }),
        };

        this.attachments.set(languageServerTargetKey(target), attachment);
        this.setConnection(target, { serverId, type: "connecting" });
        this.openTransport(attachment, takeOver);
    }

    /** Opens the socket of an attachment and routes what becomes of it. */
    private openTransport(attachment: Attachment, takeOver: boolean) {
        const transport = new LanguageServerTransport(
            this.options.openSocket({
                target: attachment.target,
                serverId: attachment.serverId,
                takeOver,
                windowId: this.windowId,
            }),
            {
                onReady: () => {
                    void this.startClient(attachment, transport);
                },
                onActivity: (activity) => {
                    if (this.isCurrent(attachment)) {
                        attachment.activity.set(activity);
                    }
                },
                onEnd: (end) => {
                    if (
                        this.isCurrent(attachment) &&
                        attachment.transport === transport
                    ) {
                        this.handleEnd(attachment, end);
                    }
                },
            },
        );

        attachment.transport = transport;
    }

    /** Runs the LSP handshake and then gives the project's files to the server. */
    private async startClient(
        attachment: Attachment,
        transport: LanguageServerTransport,
    ) {
        const isWanted = () =>
            this.isCurrent(attachment) && attachment.transport === transport;

        let client: LanguageServerClientHandle | null = null;

        try {
            client = await this.options.createClient({
                target: attachment.target,
                currentActivity: () => attachment.activity.latest,
                readDocument: (key) => this.options.documents.document(key),
                openLocation: (location) =>
                    this.openLocation(attachment.target, location),
                showReferences: this.options.showReferences,
                notify: (message) => this.notify(message),
            });

            if (!isWanted()) {
                return;
            }

            await client.connect(transport);
        } catch (error) {
            client?.dispose();

            if (isWanted()) {
                transport.dispose();
                this.giveUp(
                    attachment,
                    getErrorMessage(
                        error,
                        "The language server did not accept the connection",
                    ),
                );
            }

            return;
        }

        if (!isWanted()) {
            client.dispose();

            return;
        }

        attachment.client = client;
        attachment.attempt = 0;
        this.publishConnected(attachment);
        this.reconcile();
    }

    /** Publishes a working connection with what the server is busy with. */
    private publishConnected(attachment: Attachment) {
        this.setConnection(attachment.target, {
            serverId: attachment.serverId,
            type: "connected",
            activity: attachment.shownActivity,
        });
    }

    /**
     * Remembers the server that led to a file, whether it is shown now or later. It lets the
     * file attach to that server even when it is outside the project, such as a dependency's
     * source, and jumps made from there carry it on.
     */
    recordOrigin(target: LanguageServerTarget, path: string) {
        this.options.origins.record(path, target);
    }

    /** Opens a place a server found, such as a definition in another file or a reference. */
    openLocation(target: LanguageServerTarget, location: FileLocation) {
        this.recordOrigin(target, location.path);
        this.options.openLocation(target.agentId, location);
    }

    /** Decides what an ended connection means: reconnect only when the server may still run. */
    private handleEnd(attachment: Attachment, end: TransportEnd) {
        this.dropClient(attachment);
        attachment.transport = null;
        const { target, serverId } = attachment;

        switch (end.type) {
            case "in_use":
            case "taken_over":
                this.setConnection(target, {
                    serverId,
                    type: "in_use",
                    takenOver: end.type === "taken_over",
                });
                break;
            case "stopped":
                this.setConnection(target, {
                    serverId,
                    type: "stopped",
                    reason: end.reason,
                    message: end.message,
                });
                this.options.onServersChanged(target.agentId);
                break;
            case "session_ended":
                this.giveUp(attachment, "Signed out");
                this.options.onSessionEnded();
                break;
            case "lost":
                this.scheduleReconnect(attachment);
                break;
        }
    }

    /** Waits for the next backoff step, or offers a manual reconnect after the last one. */
    private scheduleReconnect(attachment: Attachment) {
        const delay = RECONNECT_DELAYS_MS[attachment.attempt];

        if (delay === undefined) {
            this.giveUp(attachment, "The connection was lost");

            return;
        }

        // An agent that restarted lost its servers, so the list tells whether waiting makes
        // sense. Asking once per outage keeps a list answer and an attempt from chasing each
        // other.
        if (attachment.attempt === 0) {
            this.options.onServersChanged(attachment.target.agentId);
        }

        attachment.attempt += 1;
        this.setConnection(attachment.target, {
            serverId: attachment.serverId,
            type: "reconnecting",
        });
        attachment.retryTimer = setTimeout(() => {
            attachment.retryTimer = null;

            if (this.isCurrent(attachment)) {
                this.openTransport(attachment, false);
            }
        }, delay);
    }

    /** Leaves the connection down until the user or a fresh server list asks for it again. */
    private giveUp(attachment: Attachment, message: string) {
        this.setConnection(attachment.target, {
            serverId: attachment.serverId,
            type: "lost",
            message,
        });
    }

    /** Takes the server away from the project's editor states, which keep their others. */
    private dropClient(attachment: Attachment) {
        attachment.client?.dispose();
        attachment.client = null;
        attachment.activity.clear();
        attachment.shownActivity = null;

        for (const file of this.filesOf(attachment.target)) {
            this.connectFile(file);
        }
    }

    /** Detaches from a project's server, which keeps running. */
    private release(target: LanguageServerTarget) {
        const attachment = this.attachmentOf(target);

        if (attachment === undefined) {
            return;
        }

        this.attachments.delete(languageServerTargetKey(target));

        if (attachment.retryTimer !== null) {
            clearTimeout(attachment.retryTimer);
        }

        this.dropClient(attachment);
        attachment.transport?.dispose();
        attachment.transport = null;
    }

    /** The shown or still loaded files of one project. */
    private filesOf(target: LanguageServerTarget): BoundFile[] {
        const key = languageServerTargetKey(target);

        return [...this.files.values()].filter((file) =>
            file.servers.some(
                (server) => languageServerTargetKey(server.target) === key,
            ),
        );
    }

    /**
     * Defers `reconcile` to after the editor's own work, because buffers change in the middle
     * of a state swap, when the view cannot take another change yet.
     */
    private queueReconcile() {
        if (this.isReconcileQueued || this.files.size === 0) {
            return;
        }

        this.isReconcileQueued = true;
        queueMicrotask(() => {
            this.isReconcileQueued = false;
            this.reconcile();
        });
    }

    /** Matches the documents open in the servers to the buffers loaded in the editor. */
    private reconcile() {
        for (const file of this.files.values()) {
            const isLoaded =
                this.options.documents.document(file.bufferKey) !== null;

            if (isLoaded) {
                file.isLoaded = true;
                this.connectFile(file);
            } else if (file.isLoaded) {
                this.dropFile(file);
            }
        }

        this.watchUnused();
    }

    /**
     * Opens a loaded file in all of its connected servers and joins them in its editor state.
     * A server that comes or goes leaves the others' documents and marks alone.
     */
    private connectFile(file: BoundFile) {
        const documents = file.servers.flatMap(({ target, languageId }) => {
            const client = this.attachmentOf(target)?.client ?? null;

            return client === null
                ? []
                : [
                      client.openFile({
                          bufferKey: file.bufferKey,
                          path: file.path,
                          languageId,
                      }),
                  ];
        });

        const isUnchanged =
            documents.length === file.documents.length &&
            documents.every(
                (document, index) => document === file.documents[index],
            );

        if (!isUnchanged) {
            const [first, ...others] = documents;
            file.documents = documents;
            file.extension = first?.joinWith(others) ?? null;
        }

        this.options.documents.setLanguageServer(
            file.bufferKey,
            file.extension,
        );
    }

    /** Closes a file's documents, because its buffer is gone. */
    private dropFile(file: BoundFile) {
        this.files.delete(file.bufferKey);

        for (const { target } of file.servers) {
            this.attachmentOf(target)?.client?.closeFile(file);
        }

        this.options.documents.setLanguageServer(file.bufferKey, null);
        this.watchUnused();
    }

    /** Starts or stops the countdown to detach from servers without any loaded file. */
    private watchUnused() {
        for (const [key, { target }] of this.attachments) {
            const timer = this.unusedTimers.get(key);
            const isUsed = this.filesOf(target).length > 0;

            if (isUsed && timer !== undefined) {
                clearTimeout(timer);
                this.unusedTimers.delete(key);
            } else if (!isUsed && timer === undefined) {
                this.unusedTimers.set(
                    key,
                    setTimeout(() => {
                        this.unusedTimers.delete(key);
                        this.release(target);
                        this.setConnection(target, null);
                    }, UNUSED_DETACH_MS),
                );
            }
        }
    }

    /** Debounces sending edits to the servers. */
    private scheduleSync() {
        if (this.attachments.size === 0) {
            return;
        }

        if (this.syncTimer !== null) {
            clearTimeout(this.syncTimer);
        }

        this.syncTimer = setTimeout(() => {
            this.syncTimer = null;

            for (const attachment of this.attachments.values()) {
                attachment.client?.sync();
            }
        }, SYNC_DELAY_MS);
    }

    /** Shows a message about an action, replacing the previous one. */
    private notify(message: string) {
        this.publish({
            ...this.getSnapshot(),
            notice: { id: this.nextNoticeId, message },
        });
        this.nextNoticeId += 1;
    }
}
