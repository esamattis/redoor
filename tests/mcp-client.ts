import { onTestFinished } from "vitest";
import { z } from "zod";
import { decodeJsonResponse } from "#ui/api/api-transport.ts";

export const MCP_PROTOCOL_VERSION = "2026-07-28";

export type JsonPrimitive = string | number | boolean | null;

export type JsonValue = JsonPrimitive | JsonObject | JsonValue[];

export type JsonObject = { [key: string]: JsonValue };

export type McpRequestMetadata = {
    "io.modelcontextprotocol/protocolVersion": string;
    "io.modelcontextprotocol/clientCapabilities": JsonObject;
    "io.modelcontextprotocol/clientInfo"?: {
        name: string;
        version: string;
    };
    [key: string]: JsonValue | undefined;
};

export type McpResponse<TResult = JsonObject> = {
    jsonrpc: "2.0";
    id: string | number;
    result: TResult;
};

type JsonSchema = z.core.JSONSchema.JSONSchema;

export type McpTool = {
    name: string;
    inputSchema: JsonSchema;
    outputSchema: JsonSchema;
    annotations?: {
        readOnlyHint?: boolean;
        destructiveHint?: boolean;
        idempotentHint?: boolean;
        openWorldHint?: boolean;
    };
};

type McpOperationContent = JsonObject & {
    operation_id: string;
    state: string;
};

/** Encodes mirrored name values using the 2026-07-28 HTTP sentinel rules. */
function encodeHeaderValue(value: string): string {
    const safe = /^[\x20-\x7e]+$/.test(value);

    const needsEncoding =
        !safe ||
        value.trim() !== value ||
        (value.startsWith("=?base64?") && value.endsWith("?="));

    return needsEncoding
        ? `=?base64?${Buffer.from(value).toString("base64")}?=`
        : value;
}

/** Forbids undeclared properties, so a field missing from a published schema fails the test. */
function strictSchema(schema: JsonSchema): JsonSchema {
    /** Applies the same rule to a nested schema; boolean schemas have nothing to tighten. */
    const nested = (child: JsonSchema | boolean) =>
        typeof child === "boolean" ? child : strictSchema(child);

    const strict: JsonSchema = { ...schema };

    if (schema.properties !== undefined) {
        strict.properties = Object.fromEntries(
            Object.entries(schema.properties).map(([name, child]) => [
                name,
                nested(child),
            ]),
        );
    }

    // Objects without properties are tools without arguments; a schema for the additional
    // properties means a map with free keys, which stays as it is.
    if (
        schema.type === "object" &&
        typeof schema.additionalProperties !== "object"
    ) {
        strict.additionalProperties = false;
    }

    if (schema.items !== undefined && !Array.isArray(schema.items)) {
        strict.items = nested(schema.items);
    }

    if (schema.anyOf !== undefined) {
        strict.anyOf = schema.anyOf.map(strictSchema);
    }

    return strict;
}

/** Strict validators for the two published schemas of one tool. */
type ToolValidators = { input: z.ZodType; output: z.ZodType };

/**
 * Validators for the published schemas, by endpoint and tool name. They are shared by all
 * clients of a test file because listing tools spends the per-token request budget.
 */
const toolValidators = new Map<string, ToolValidators>();

/** Thin revision-specific client is used because the current SDK targets initialization-era MCP. */
export class McpTestClient {
    private nextId = 1;
    private readonly requests = new Set<AbortController>();

    public constructor(
        private readonly endpoint: string,
        private readonly token: string,
        private readonly metadata: McpRequestMetadata,
    ) {}

    /** Discovers protocol identity and advertised capabilities without establishing a session. */
    public async discover(metadata?: Partial<McpRequestMetadata>) {
        return this.request<{
            resultType: string;
            supportedVersions: string[];
            capabilities: JsonObject;
        }>("server/discover", {}, { metadata });
    }

    /** Lists the caller-visible deterministic tool catalog. */
    public async listTools(metadata?: Partial<McpRequestMetadata>) {
        return this.request<{
            resultType: string;
            tools: McpTool[];
        }>("tools/list", {}, { metadata });
    }

    /**
     * Calls one tool with all authorization and metadata repeated on this request. Every
     * successful call is checked against the tool's published schemas, so all MCP tests keep
     * them in sync with the accepted arguments and the actual results.
     */
    public async callTool<TStructured extends JsonObject = JsonObject>(
        name: string,
        arguments_: JsonObject = {},
        metadata?: Partial<McpRequestMetadata>,
    ) {
        const response = await this.request<{
            resultType: string;
            content: JsonObject[];
            structuredContent?: TStructured;
            isError?: boolean;
        }>(
            "tools/call",
            { name, arguments: arguments_ },
            {
                metadata,
                mirroredName: name,
            },
        );

        const validators = await this.validators(name);
        // Only accepted calls get here, so an undeclared argument means the schema omits it.
        const accepted = validators.input.safeParse(arguments_);

        if (!accepted.success) {
            throw new Error(
                `${name} accepted arguments its inputSchema does not declare: ${accepted.error.message}`,
            );
        }

        const parsed = validators.output.safeParse(
            response.result.structuredContent,
        );

        if (!parsed.success) {
            throw new Error(
                `${name} result does not match its outputSchema: ${parsed.error.message}`,
            );
        }

        return response;
    }

    /** Returns the validators of one tool, listing the catalog only when it is not known yet. */
    private async validators(name: string): Promise<ToolValidators> {
        const key = (tool: string) => `${this.endpoint} ${tool}`;
        const known = toolValidators.get(key(name));

        if (known !== undefined) return known;

        for (const tool of (await this.listTools()).result.tools) {
            toolValidators.set(key(tool.name), {
                input: z.fromJSONSchema(strictSchema(tool.inputSchema)),
                output: z.fromJSONSchema(strictSchema(tool.outputSchema)),
            });
        }

        const listed = toolValidators.get(key(name));

        if (listed === undefined)
            throw new Error(`${name} is missing from tools/list`);

        return listed;
    }

    /** Reads one principal-owned operation without relying on transport session state. */
    public async getOperation(operationId: string) {
        return this.callTool<McpOperationContent>("get_operation", {
            operation_id: operationId,
        });
    }

    /**
     * Polls until an operation reaches an explicit terminal or ambiguous state. The interval
     * backs off to one second because every poll spends the token's per-minute MCP request
     * budget; polling four times a second would spend all of it within one full timeout.
     */
    public async waitForOperation(
        operationId: string,
        timeoutMs: number = 30_000,
    ) {
        const deadline = Date.now() + timeoutMs;
        let intervalMs = 20;

        for (;;) {
            const response = await this.getOperation(operationId);
            const state = response.result.structuredContent?.state;

            if (
                state !== undefined &&
                [
                    "completed",
                    "failed",
                    "canceled",
                    "timed_out",
                    "interrupted",
                    "unknown",
                ].includes(state)
            ) {
                return response;
            }

            if (Date.now() >= deadline) {
                throw new Error(
                    `Timed out waiting for operation ${operationId}`,
                );
            }

            await new Promise<void>((resolve) => {
                setTimeout(resolve, intervalMs);
            });
            intervalMs = Math.min(intervalMs * 2, 1000);
        }
    }

    /** Exposes method-level requests so section 2 can add polling without another transport. */
    public async request<TResult = JsonObject>(
        method: string,
        params: JsonObject,
        options: {
            metadata?: Partial<McpRequestMetadata>;
            mirroredName?: string;
        } = {},
    ): Promise<McpResponse<TResult>> {
        const id = this.nextId++;
        const controller = new AbortController();
        this.requests.add(controller);
        const requestMetadata = { ...this.metadata, ...options.metadata };

        const headers = new Headers({
            Authorization: `Bearer ${this.token}`,
            Accept: "application/json, text/event-stream",
            "Content-Type": "application/json",
            "MCP-Protocol-Version": String(
                requestMetadata["io.modelcontextprotocol/protocolVersion"],
            ),
            "Mcp-Method": method,
        });

        if (options.mirroredName !== undefined) {
            headers.set("Mcp-Name", encodeHeaderValue(options.mirroredName));
        }

        try {
            const response = await fetch(this.endpoint, {
                method: "POST",
                headers,
                body: JSON.stringify({
                    jsonrpc: "2.0",
                    id,
                    method,
                    params: { ...params, _meta: requestMetadata },
                }),
                signal: controller.signal,
            });

            const body = await decodeJsonResponse<
                McpResponse<TResult> & {
                    error?: { code: number; message: string };
                }
            >(response);

            if (!response.ok || body.error !== undefined) {
                throw new Error(
                    `MCP ${method} failed (${response.status}): ${JSON.stringify(body.error ?? body)}`,
                );
            }

            return body;
        } finally {
            this.requests.delete(controller);
        }
    }

    /** Aborts request-scoped streams and future polling owned by this client instance. */
    public close(): void {
        for (const request of this.requests) {
            request.abort();
        }

        this.requests.clear();
    }
}

/** Creates an independent client and binds cleanup to the currently running Vitest test. */
export function createMcpTestClient(options: {
    endpoint: string;
    token: string;
    metadata?: Partial<McpRequestMetadata>;
}): McpTestClient {
    const client = new McpTestClient(options.endpoint, options.token, {
        "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
        "io.modelcontextprotocol/clientCapabilities": {},
        "io.modelcontextprotocol/clientInfo": {
            name: "redoor-vitest",
            version: "1.0.0",
        },
        ...options.metadata,
    });

    onTestFinished(() => client.close());

    return client;
}

type RawMcpRequest = {
    jsonrpc: string;
    id: string;
    method: string;
    params: JsonObject;
};

/** Constructs one valid request body so individual rejection tests alter only one condition. */
export function requestBody(
    method: string,
    params: JsonObject = {},
    protocolVersion: string = MCP_PROTOCOL_VERSION,
): RawMcpRequest {
    return {
        jsonrpc: "2.0",
        id: "raw-1",
        method,
        params: {
            ...params,
            _meta: {
                "io.modelcontextprotocol/protocolVersion": protocolVersion,
                "io.modelcontextprotocol/clientCapabilities": {},
            },
        },
    };
}
