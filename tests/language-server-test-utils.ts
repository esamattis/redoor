import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { onTestFinished } from "vitest";
import WebSocket from "ws";
import { z } from "zod";
import type { Agent, ApiClient } from "#ui/api/api-client.ts";
import type { LanguageServerEvent } from "#bindings/LanguageServerEvent";
import type { LanguageServerInfo } from "#bindings/LanguageServerInfo";
import type { StartLanguageServerRequest } from "#bindings/StartLanguageServerRequest";
import { waitForValue, webSocketDataToString } from "./test-utils";

/** The scripted server every test starts through the request's custom command. */
const FAKE_SERVER = fileURLToPath(
    new URL("./fixtures/fake-language-server.mjs", import.meta.url),
);

/** Validates text frames so a test fails on a malformed event instead of hanging. */
const languageServerEventSchema: z.ZodType<LanguageServerEvent> =
    z.discriminatedUnion("type", [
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
    ]);

const jsonSchema = z.json();

/** Any JSON value, which is all that JSON-RPC parameters and results are. */
type JsonValue = z.infer<typeof jsonSchema>;

/** Parameters of a request or notification. */
type LspParams = { [name: string]: JsonValue };

/** Any JSON-RPC message from the server. */
const messageSchema = z.object({
    jsonrpc: z.literal("2.0"),
    id: z.union([z.number(), z.string()]).optional(),
    method: z.string().optional(),
    params: jsonSchema.optional(),
    result: jsonSchema.optional(),
    error: z.object({ code: z.number(), message: z.string() }).optional(),
});

export type LspMessage = z.infer<typeof messageSchema>;

/** One entry of the fake server's own record of what reached it. */
const receivedSchema = z.array(
    z.object({ method: z.string().optional(), params: jsonSchema }),
);

/** The server a window attaches to. */
type WindowTarget = {
    agent: Agent;
    id: string;
    /** Replaces a window that is attached already. */
    takeOver?: boolean;
    /** The page's id, to reconnect as the same page; a new page without one. */
    window?: string;
};

/** The attach URL of a target, built here so tests can also send what the UI never would. */
export function languageServerSocketUrl(
    api: ApiClient,
    target: WindowTarget,
): string {
    const url = new URL(
        `/api/v1/agents/${target.agent.id}/language-servers/${target.id}/ws`,
        api.baseUrl,
    );

    url.protocol = "ws:";
    url.searchParams.set("take_over", String(target.takeOver ?? false));
    url.searchParams.set("window", target.window ?? randomUUID());

    return url.toString();
}

/** One attached editor window that records every event and message from the start. */
export class LanguageServerWindow {
    readonly socket: WebSocket;
    readonly events: LanguageServerEvent[] = [];
    readonly messages: LspMessage[] = [];
    isClosed = false;
    private readonly listeners = new Set<() => void>();
    private readonly decoder = new TextDecoder();
    private partial = "";
    private nextId = 0;

    /** Opens the attach socket of the target and starts recording. */
    constructor(api: ApiClient, target: WindowTarget) {
        this.socket = new WebSocket(languageServerSocketUrl(api, target), {
            headers: api.getAuthHeaders(),
        });
        this.socket.binaryType = "arraybuffer";
        this.socket.on("message", (data, isBinary) => {
            if (isBinary && data instanceof ArrayBuffer) {
                this.receive(data);
            } else {
                this.events.push(
                    languageServerEventSchema.parse(
                        JSON.parse(webSocketDataToString(data)),
                    ),
                );
            }

            this.notify();
        });
        this.socket.on("close", () => {
            this.isClosed = true;
            this.notify();
        });
        this.socket.on("error", () => {});
        onTestFinished(() => this.socket.close());
    }

    /** Adds stream bytes; a message may span frames and a frame may hold several. */
    private receive(data: ArrayBuffer): void {
        const lines = (
            this.partial +
            this.decoder.decode(new Uint8Array(data), { stream: true })
        ).split("\n");

        this.partial = lines.pop() ?? "";

        for (const line of lines) {
            this.messages.push(messageSchema.parse(JSON.parse(line)));
        }
    }

    /** Wakes every pending wait so it re-checks its condition. */
    private notify(): void {
        for (const listener of this.listeners) {
            listener();
        }
    }

    /** Resolves once `check` returns a value, re-checked on every frame and on close. */
    waitFor<T>(
        description: string,
        check: () => T | undefined,
        timeoutMs = 10_000,
    ): Promise<T> {
        return new Promise((resolve, reject) => {
            const listener = () => {
                const value = check();

                if (value !== undefined) {
                    clearTimeout(timeout);
                    this.listeners.delete(listener);
                    resolve(value);
                }
            };

            const timeout = setTimeout(() => {
                this.listeners.delete(listener);
                reject(
                    new Error(
                        `${description} did not happen; events ${JSON.stringify(this.events)}, closed ${this.isClosed}, messages ${JSON.stringify(this.messages).slice(-1000)}`,
                    ),
                );
            }, timeoutMs);

            this.listeners.add(listener);
            listener();
        });
    }

    /** Waits for one event type and returns the first such event. */
    waitForEvent<T extends LanguageServerEvent["type"]>(
        type: T,
    ): Promise<Extract<LanguageServerEvent, { type: T }>> {
        return this.waitFor(`event ${type}`, () =>
            this.events.find(
                (event): event is Extract<LanguageServerEvent, { type: T }> =>
                    event.type === type,
            ),
        );
    }

    /** Waits until the server closed the socket. */
    waitForClose(): Promise<true> {
        return this.waitFor("socket close", () =>
            this.isClosed ? true : undefined,
        );
    }

    /** Sends one message as a line. */
    private send(message: Omit<LspMessage, "jsonrpc">): void {
        this.socket.send(
            new TextEncoder().encode(
                `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`,
            ),
        );
    }

    /** Sends a notification. */
    notifyServer(method: string, params: LspParams): void {
        this.send({ method, params });
    }

    /** Sends a request and returns its whole response. */
    async request(
        method: string,
        params: LspParams = {},
        timeoutMs?: number,
    ): Promise<LspMessage> {
        this.nextId += 1;
        const id = this.nextId;
        this.send({ id, method, params });

        return this.waitFor(
            `response to ${method}`,
            () => this.messages.find((message) => message.id === id),
            timeoutMs,
        );
    }

    /** Waits for `ready` and completes the handshake; returns the `initialize` result. */
    async initialize(): Promise<JsonValue | undefined> {
        await this.waitForEvent("ready");
        const response = await this.request("initialize", {
            capabilities: {},
        });
        this.notifyServer("initialized", {});

        return response.result;
    }

    /** Asks the fake server which messages reached it. */
    async receivedByServer() {
        return receivedSchema.parse(
            (await this.request("test/received")).result,
        );
    }
}

/** A start request that runs the fake server for `projectRoot`. */
export function fakeServerRequest(
    projectRoot: string,
    options: Partial<StartLanguageServerRequest> = {},
): StartLanguageServerRequest {
    return {
        config_id: "rust_analyzer",
        name: "rust-analyzer",
        config_path: null,
        project_root: projectRoot,
        command: [process.execPath, FAKE_SERVER],
        env: {},
        settings: null,
        settings_sections: ["rust-analyzer"],
        watch_files: false,
        watch_extensions: [],
        timeouts: { idle_minutes: 60, detached_minutes: 10 },
        stops: [],
        ...options,
    };
}

/** Starts a server and removes it with its entry when the test ends. */
export async function startServer(
    agent: Agent,
    request: StartLanguageServerRequest,
): Promise<LanguageServerInfo> {
    const info = await agent.startLanguageServer(request);
    onTestFinished(() => removeServer(agent, info.id));

    return info;
}

/** Stops and forgets a server, whatever state a test left it in. */
export async function removeServer(agent: Agent, id: string): Promise<void> {
    // The first request stops a live server, the second one removes the entry.
    while (await findServer(agent, id)) {
        await agent.deleteLanguageServer(id);
    }
}

/** The listed entry of a server, if there is one. */
export async function findServer(
    agent: Agent,
    id: string,
): Promise<LanguageServerInfo | undefined> {
    return (await agent.listLanguageServers()).servers.find(
        (server) => server.id === id,
    );
}

/** Waits until a server is listed with the given status and returns its entry. */
export async function waitForStatus(
    agent: Agent,
    id: string,
    status: LanguageServerInfo["status"]["type"],
): Promise<LanguageServerInfo> {
    return waitForValue({
        description: `language server ${id} to be ${status}`,
        predicate: async () => {
            const server = await findServer(agent, id);

            return server?.status.type === status ? server : undefined;
        },
    });
}
