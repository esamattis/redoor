import { expect, it } from "vitest";
import { decodeJsonResponse } from "#ui/api/api-transport.ts";
import type { JsonObject } from "./mcp-client";

/** The live MCP fixture the Streamable HTTP 2025-11-25 tests run against. */
type McpStreamableFixture = {
    /** Creates a token scoped to read files on the primary test device. */
    createReadOnlyToken: () => Promise<string>;
    /** Sends a raw HTTP request to `/mcp` with optional headers and JSON body. */
    rawMcp: (options: {
        token?: string;
        body?: unknown;
        headers?: Record<string, string>;
        method?: string;
    }) => Promise<Response>;
};

type JsonRpcErrorBody = {
    error: { code: number; message: string };
};

type InitializeBody = {
    jsonrpc: "2.0";
    id: string | number;
    result: {
        protocolVersion: string;
        capabilities: { tools?: JsonObject };
        serverInfo: { name: string; version: string };
    };
};

type ListToolsBody = {
    result: {
        resultType?: string;
        tools: Array<{ name: string }>;
    };
};

type CallToolBody = {
    result: {
        resultType?: string;
        content: Array<{ type: string; text: string }>;
        structuredContent: JsonObject;
        isError: boolean;
    };
};

/** Registers integration tests for stateless Streamable HTTP (`2025-11-25`) MCP clients. */
export function registerMcpStreamable2025Tests(
    options: McpStreamableFixture,
): void {
    it("supports stateless Streamable HTTP 2025-11-25 clients", async () => {
        const token = await options.createReadOnlyToken();

        const initResponse = await options.rawMcp({
            token,
            headers: { Accept: "application/json, text/event-stream" },
            body: {
                jsonrpc: "2.0",
                id: 0,
                method: "initialize",
                params: {
                    protocolVersion: "2025-11-25",
                    capabilities: {},
                    clientInfo: { name: "kody", version: "1.0.0" },
                },
            },
        });

        // Streamable HTTP clients initialize without MCP-Protocol-Version or params._meta.
        expect(initResponse.status).toBe(200);
        expect(initResponse.headers.get("mcp-session-id")).toBeNull();
        expect(
            await decodeJsonResponse<InitializeBody>(initResponse),
        ).toMatchObject({
            jsonrpc: "2.0",
            id: 0,
            result: {
                protocolVersion: "2025-11-25",
                capabilities: { tools: {} },
                serverInfo: { name: "redoor" },
            },
        });

        const fallbackInit = await options.rawMcp({
            token,
            body: {
                jsonrpc: "2.0",
                id: "init-fallback",
                method: "initialize",
                params: {
                    protocolVersion: "2024-11-05",
                    capabilities: {},
                },
            },
        });

        // Unknown initialize versions negotiate back to the server's latest 2025 revision.
        expect(fallbackInit.status).toBe(200);
        expect(
            (await decodeJsonResponse<InitializeBody>(fallbackInit)).result
                .protocolVersion,
        ).toBe("2025-11-25");

        const compatInit = await options.rawMcp({
            token,
            body: {
                jsonrpc: "2.0",
                id: "init-compat",
                method: "initialize",
                params: {
                    protocolVersion: "2025-06-18",
                    capabilities: {},
                },
            },
        });

        // Compatible 2025 revisions are echoed verbatim per MCP version negotiation rules.
        expect(compatInit.status).toBe(200);
        expect(
            (await decodeJsonResponse<InitializeBody>(compatInit)).result
                .protocolVersion,
        ).toBe("2025-06-18");

        const initializedNotification = await options.rawMcp({
            token,
            headers: { "MCP-Protocol-Version": "2025-11-25" },
            body: {
                jsonrpc: "2.0",
                method: "notifications/initialized",
            },
        });

        // Streamable HTTP notifications have no id and are acknowledged with 202 Accepted.
        expect(initializedNotification.status).toBe(202);
        expect(await initializedNotification.text()).toBe("");

        const pingResponse = await options.rawMcp({
            token,
            headers: { "MCP-Protocol-Version": "2025-11-25" },
            body: {
                jsonrpc: "2.0",
                id: 1,
                method: "ping",
            },
        });

        // Omitted params and ping work on the stateless 2025-11-25 path.
        expect(pingResponse.status).toBe(200);
        expect(await decodeJsonResponse(pingResponse)).toEqual({
            jsonrpc: "2.0",
            id: 1,
            result: {},
        });

        const listResponse = await options.rawMcp({
            token,
            headers: { "MCP-Protocol-Version": "2025-11-25" },
            body: {
                jsonrpc: "2.0",
                id: 2,
                method: "tools/list",
            },
        });

        expect(listResponse.status).toBe(200);
        const listBody = await decodeJsonResponse<ListToolsBody>(listResponse);
        const toolNames = listBody.result.tools.map((tool) => tool.name);

        // 2025-11-25 tools/list omits 2026-07-28 envelope fields and still filters by permissions.
        expect(listBody.result.resultType).toBeUndefined();
        expect(toolNames).toContain("list_devices");
        expect(toolNames).toContain("read_file");
        expect(toolNames).not.toContain("write_file");

        const callResponse = await options.rawMcp({
            token,
            headers: { "MCP-Protocol-Version": "2025-11-25" },
            body: {
                jsonrpc: "2.0",
                id: 3,
                method: "tools/call",
                params: {
                    name: "hello",
                    arguments: { name: "Kody" },
                    _meta: { progressToken: "pt-1" },
                },
            },
        });

        // 2025-11-25 _meta fields like progressToken must not trigger 2026-07-28 routing.
        expect(callResponse.status).toBe(200);
        const callBody = await decodeJsonResponse<CallToolBody>(callResponse);
        expect(callBody.result.resultType).toBeUndefined();
        expect(callBody.result).toEqual({
            content: [{ type: "text", text: "Hello, Kody, from Redoor!" }],
            structuredContent: { greeting: "Hello, Kody, from Redoor!" },
            isError: false,
        });

        const unknownMethod = await options.rawMcp({
            token,
            headers: { "MCP-Protocol-Version": "2025-11-25" },
            body: {
                jsonrpc: "2.0",
                id: 4,
                method: "resources/list",
            },
        });

        // Dispatch errors on 2025-11-25 return HTTP 200 JSON-RPC errors so SDK clients decode them.
        expect(unknownMethod.status).toBe(200);
        expect(
            (await decodeJsonResponse<JsonRpcErrorBody>(unknownMethod)).error
                .code,
        ).toBe(-32_601);

        const badVersionHeader = await options.rawMcp({
            token,
            headers: { "MCP-Protocol-Version": "1900-01-01" },
            body: {
                jsonrpc: "2.0",
                id: 5,
                method: "tools/list",
            },
        });

        // Unsupported MCP-Protocol-Version headers are rejected with HTTP 400 per Streamable HTTP.
        expect(badVersionHeader.status).toBe(400);
        expect(
            (await decodeJsonResponse<JsonRpcErrorBody>(badVersionHeader)).error
                .code,
        ).toBe(-32_022);
    });
}
