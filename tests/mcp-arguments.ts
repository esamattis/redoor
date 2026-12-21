import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

import { createMcpTestClient } from "./mcp-client";
import type { JsonObject } from "./mcp-client";

/** Registers the argument tests on the live MCP fixture, so they need no server of their own. */
export function registerMcpArgumentTests(options: {
    endpoint: string;
    createToken: () => Promise<string>;
    device: string;
    cwd: string;
}): void {
    it("publishes every option it accepts and rejects wrong ones by name", async () => {
        const client = createMcpTestClient({
            endpoint: options.endpoint,
            token: await options.createToken(),
        });

        const { tools } = (await client.listTools()).result;

        for (const { name, inputSchema } of tools) {
            expect(inputSchema, name).toMatchObject({ type: "object" });
            const serialized = JSON.stringify(inputSchema);
            // Not every client resolves references, and clients limit schema sizes.
            expect(serialized, name).not.toContain("$ref");
            expect(serialized.length, name).toBeLessThan(2048);
        }

        const inputOf = (name: string) =>
            tools.find((tool) => tool.name === name)?.inputSchema;

        // Models only use options they can see, with the defaults and limits they imply.
        expect(inputOf("read_file")).toMatchObject({
            required: ["device_id", "path"],
            properties: {
                offset: { type: "integer", default: 0 },
                limit: { type: "integer", maximum: 65_536, default: 65_536 },
                encoding: { enum: ["text", "base64"], default: "text" },
            },
        });
        // Both sides of a transfer declare their fields, not just their names.
        expect(inputOf("copy_path")).toMatchObject({
            properties: {
                source: { properties: { path: { type: "string" } } },
                destination: { properties: { device_id: { type: "string" } } },
                on_existing: { enum: ["error", "replace", "merge"] },
            },
        });

        const root = join(options.cwd, "typed-arguments");
        const path = join(root, ".hidden.txt");
        mkdirSync(root);

        // "Zm9vYmFy" is base64 for "foobar". The client checks each of these calls against
        // the input schema, so an accepted but unpublished option fails here.
        await client.callTool("write_file", {
            device_id: options.device,
            path,
            content: "Zm9vYmFy",
            encoding: "base64",
            on_existing: "error",
        });

        const page = await client.callTool("read_file", {
            device_id: options.device,
            path,
            offset: 3,
            limit: 2,
            encoding: "base64",
        });

        // Offset, limit and encoding all took effect: "ba" is "YmE=".
        expect(page.result.structuredContent).toMatchObject({
            content: "YmE=",
            encoding: "base64",
            next_offset: 5,
            more: true,
        });

        const search = {
            device_id: options.device,
            root,
            include_hidden: true,
            respect_gitignore: false,
            timeout_seconds: 20,
        };

        const names = await client.callTool("search_paths", {
            ...search,
            query: "hidden",
            case_sensitivity: "sensitive",
        });

        // The hidden file is found only because the option was applied.
        expect(names.result.structuredContent?.matches).toHaveLength(1);

        const contents = await client.callTool("search_contents", {
            ...search,
            query: "FOOBAR",
            case_sensitivity: "insensitive",
        });

        // Uppercase would not match under the default smart matching.
        expect(contents.result.structuredContent?.results).toHaveLength(1);

        const command = await client.callTool("run_command", {
            device_id: options.device,
            argv: ["sh", "-c", 'printf "%s" "$TYPED_ARGUMENT"'],
            cwd: root,
            environment: { TYPED_ARGUMENT: "passed" },
        });

        expect(command.result.structuredContent?.stdout).toBe("passed");

        const target = { device_id: options.device, path };

        const wrongCalls: Array<[string, JsonObject, string]> = [
            ["read_file", { ...target, limit: "10" }, "limit"],
            ["read_file", { ...target, encoding: "hex" }, "encoding"],
            ["delete_path", { ...target, recursive: true }, "mode"],
            [
                "run_command",
                {
                    device_id: options.device,
                    argv: ["true"],
                    cwd: root,
                    mode: "detached",
                },
                "mode",
            ],
            [
                "copy_path",
                {
                    source: target,
                    destination: { device_id: options.device, path: "copy" },
                    on_existing: "error",
                },
                "destination.path",
            ],
        ];

        for (const [tool, arguments_, argument] of wrongCalls) {
            // The error names the argument, so a model can correct its own call.
            await expect(
                client.callTool(tool, arguments_),
                `${tool} ${argument}`,
            ).rejects.toThrow(new RegExp(`-32602.*${argument}`));
        }

        // The rejected deletion touched nothing.
        expect(readFileSync(path, "utf8")).toBe("foobar");
    });
}
