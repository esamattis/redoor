import { expect, it, onTestFinished } from "vitest";

import type { ApiClient } from "#ui/api/api-client.ts";
import { createMcpTestClient } from "./mcp-client";

/** Registers the tests of starting and stopping managed devices through MCP. */
export function registerMcpLifecycleTests(options: {
    endpoint: string;
    api: ApiClient;
    /** Home directory of the managed device the tests create. */
    home: string;
    /** Creates a token with every permission on one device. */
    createToken: (deviceId: string) => Promise<string>;
}): void {
    it("keeps device edits whole while MCP starts and stops the device", async () => {
        const { agent } = await options.api.createLocalAgent({
            name: "mcp-race-agent",
            home: options.home,
        });

        const client = createMcpTestClient({
            endpoint: options.endpoint,
            token: await options.createToken(agent.id),
        });

        // A managed daemon outlives its server, so it must not stay behind after a failure.
        onTestFinished(async () => {
            await client.callTool("stop_managed_agent", {
                device_id: agent.id,
            });
        });

        for (let round = 0; round < 10; round += 1) {
            const name = `mcp-race-agent-${round}`;

            const [updated, ...lifecycle] = await Promise.all([
                options.api.updateLocalAgent(agent.id, { name, home: options.home }),
                ...["start", "stop", "start", "start"].map(async (action) =>
                    client.callTool(`${action}_managed_agent`, {
                        device_id: agent.id,
                    }),
                ),
            ]);

            // A start between the edit's stop and its new supervisor would fail the edit
            // after the config was already written.
            expect(updated.agent.name).toBe(name);

            // Waiting for the edit is no reason to refuse the MCP calls themselves.
            for (const response of lifecycle) {
                expect(response.result.isError).not.toBe(true);
            }

            const agents = await options.api.listAgents();

            // The running supervisor and the saved config must describe the same device.
            expect(
                agents.find((entry) => entry.id === agent.id)?.name,
            ).toBe(name);
        }
    });
}
