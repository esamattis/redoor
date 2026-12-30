import type { Transport } from "@codemirror/lsp-client";
import { z } from "zod";

import type { LanguageServerActivity } from "#bindings/LanguageServerActivity";
import type { LanguageServerEvent } from "#bindings/LanguageServerEvent";
import { SESSION_ENDED_CLOSE_CODE } from "#ui/api/api-client.ts";

/** The largest binary frame the server relays, so longer messages are split. */
export const MAX_FRAME_BYTES = 64 * 1024;

/**
 * The longest message accepted from the server, matching the agent's own bound, so a broken
 * stream without line ends cannot fill the page's memory.
 */
const MAX_MESSAGE_BYTES = 32 * 1024 * 1024;

const NEWLINE = 0x0a;

/** Validates lifecycle events at the socket boundary before they drive the state machine. */
const eventSchema: z.ZodType<LanguageServerEvent> = z.discriminatedUnion(
    "type",
    [
        z.object({ type: z.literal("ready") }),
        z.object({
            type: z.literal("activity"),
            activity: z
                .object({
                    title: z.string(),
                    message: z.string().nullable(),
                    percentage: z.number().nullable(),
                })
                .nullable(),
        }),
        z.object({ type: z.literal("in_use") }),
        z.object({ type: z.literal("taken_over") }),
        z.object({
            type: z.literal("stopped"),
            reason: z
                .enum(["requested", "idle", "detached", "failed"])
                .nullable(),
            message: z.string(),
        }),
    ],
);

/**
 * Reassembles newline-terminated messages from a byte stream whose frame boundaries mean
 * nothing. Bytes are only decoded once a whole line has arrived, so a character split between
 * two frames is never damaged.
 */
export class NdjsonDecoder {
    private pending: Uint8Array[] = [];
    private pendingBytes = 0;
    private readonly text = new TextDecoder();

    /** Takes one frame and returns the messages it completed; throws on an endless one. */
    push(frame: Uint8Array): string[] {
        const messages: string[] = [];
        let start = 0;

        for (
            let end = frame.indexOf(NEWLINE);
            end !== -1;
            end = frame.indexOf(NEWLINE, start)
        ) {
            this.append(frame.subarray(start, end));
            const message = this.takeLine();

            if (message !== "") {
                messages.push(message);
            }

            start = end + 1;
        }

        this.append(frame.subarray(start));

        return messages;
    }

    /** Keeps a piece of an unfinished line, joined only at its end to avoid copying often. */
    private append(piece: Uint8Array) {
        if (piece.length === 0) {
            return;
        }

        this.pendingBytes += piece.length;

        if (this.pendingBytes > MAX_MESSAGE_BYTES) {
            throw new Error("The language server sent an oversized message");
        }

        this.pending.push(piece);
    }

    /** Decodes and forgets the collected line. */
    private takeLine(): string {
        const line = new Uint8Array(this.pendingBytes);
        let offset = 0;

        for (const piece of this.pending) {
            line.set(piece, offset);
            offset += piece.length;
        }

        this.pending = [];
        this.pendingBytes = 0;

        return this.text.decode(line);
    }
}

/**
 * Replaces halves of characters by the replacement character. A document can contain one, for
 * example after a Vim command deleted the other half, JSON writes it as an escape, and
 * rust-analyzer exits when it reads that. The replacement has the same UTF-16 length, so
 * positions stay right. Escapes are read in order, because source code may contain the text
 * of such an escape, which JSON writes with a second backslash.
 */
export function replaceLoneSurrogates(json: string): string {
    return json.replace(/\\(?:\\|u[dD][89a-fA-F][0-9a-fA-F]{2})/g, (escape) =>
        escape === "\\\\" ? escape : "\\ufffd",
    );
}

/**
 * Turns one compact JSON message into the frames to send. They are cut by bytes, also inside
 * a character, because the receiver joins them before decoding.
 */
export function encodeNdjsonFrames(message: string): Uint8Array<ArrayBuffer>[] {
    const bytes = new TextEncoder().encode(`${replaceLoneSurrogates(message)}
`);

    const frames: Uint8Array<ArrayBuffer>[] = [];

    for (let start = 0; start < bytes.length; start += MAX_FRAME_BYTES) {
        frames.push(bytes.subarray(start, start + MAX_FRAME_BYTES));
    }

    return frames;
}

/** Why a language server socket is over. */
export type TransportEnd =
    | Exclude<LanguageServerEvent, { type: "ready" | "activity" }>
    /** Closed without a final event: the agent or the network went away, not the server. */
    | { type: "lost" }
    /** The browser's sign-in session ended, so attaching again would be refused. */
    | { type: "session_ended" };

/** What the owner of a transport hears about it; `onEnd` comes once and last. */
export type TransportHandlers = {
    onReady: () => void;
    /** The server began, changed or finished background work such as indexing. */
    onActivity: (activity: LanguageServerActivity | null) => void;
    onEnd: (end: TransportEnd) => void;
};

/** The parts of a browser WebSocket used here, so tests can drive one without a server. */
export type LanguageServerSocket = Pick<
    WebSocket,
    "send" | "close" | "addEventListener" | "binaryType"
>;

/**
 * Carries LSP messages between the LSP client and a server's websocket. Text frames are
 * redoor's lifecycle events and binary frames the NDJSON byte stream. One transport covers one
 * attachment: after it ends, another one with a new socket is needed.
 */
export class LanguageServerTransport implements Transport {
    private readonly receivers = new Set<(message: string) => void>();
    private readonly decoder = new NdjsonDecoder();
    private isReady = false;
    private isEnded = false;

    /** Listens at once, since the server may refuse the attachment with its first frame. */
    constructor(
        private readonly socket: LanguageServerSocket,
        private readonly handlers: TransportHandlers,
    ) {
        socket.binaryType = "arraybuffer";
        socket.addEventListener("message", (event) => {
            if (!this.isEnded) {
                this.receive(event.data);
            }
        });
        socket.addEventListener("close", (event) =>
            this.end(
                event.code === SESSION_ENDED_CLOSE_CODE
                    ? { type: "session_ended" }
                    : { type: "lost" },
            ),
        );
    }

    /** Sends one message; throws when the attachment is over, as the LSP client expects. */
    send(message: string) {
        if (!this.isReady || this.isEnded) {
            throw new Error("The language server is not connected");
        }

        for (const frame of encodeNdjsonFrames(message)) {
            this.socket.send(frame);
        }
    }

    /** Registers the LSP client as a receiver of messages. */
    subscribe(handler: (message: string) => void) {
        this.receivers.add(handler);
    }

    /** Removes a receiver again. */
    unsubscribe(handler: (message: string) => void) {
        this.receivers.delete(handler);
    }

    /** Detaches from the server without reporting an end, because the owner asked for it. */
    dispose() {
        this.isEnded = true;
        this.receivers.clear();
        this.socket.close();
    }

    /** Routes one frame; a frame that breaks the protocol ends the connection. */
    private receive(data: unknown) {
        try {
            if (data instanceof ArrayBuffer) {
                for (const message of this.decoder.push(new Uint8Array(data))) {
                    this.deliver(message);
                }

                return;
            }

            const event = eventSchema.parse(JSON.parse(z.string().parse(data)));

            if (event.type === "ready") {
                this.isReady = true;
                this.handlers.onReady();
            } else if (event.type === "activity") {
                this.handlers.onActivity(event.activity);
            } else {
                this.end(event);
            }
        } catch (error) {
            console.warn("Invalid language server frame", error);
            this.end({ type: "lost" });
        }
    }

    /**
     * Hands a message to the client. One message it cannot handle must not end the
     * connection, since the messages after it are still intact.
     */
    private deliver(message: string) {
        for (const receiver of this.receivers) {
            try {
                receiver(message);
            } catch (error) {
                console.warn(
                    "Failed to handle a language server message",
                    error,
                );
            }
        }
    }

    /** Reports the end once and closes the socket. */
    private end(end: TransportEnd) {
        if (this.isEnded) {
            return;
        }

        this.dispose();
        this.handlers.onEnd(end);
    }
}
