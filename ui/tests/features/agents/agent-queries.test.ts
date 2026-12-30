import { QueryClient } from "@tanstack/react-query";
import { isNotFound } from "@tanstack/react-router";
import { expect, test, vi } from "vitest";
import type { AgentInfoResponse } from "#bindings/AgentInfoResponse";
import { ApiClient } from "#ui/api/api-client.ts";
import {
    agentsQueryOptions,
    loadAgentByName,
} from "#ui/features/agents/agent-queries.ts";
import { agentInfo } from "../../helpers/test-agent-info.ts";

test("refetching an unchanged inventory keeps agent identities stable", async () => {
    const queryClient = new QueryClient();
    const api = new ApiClient("http://localhost");
    const options = agentsQueryOptions(api);
    const inventory = [agentInfo("a"), agentInfo("b")];
    queryClient.setQueryData(options.queryKey, inventory);
    const before = queryClient.getQueryData(options.queryKey) ?? [];
    const clientA = api.agentFor(before[0] ?? agentInfo("missing"));

    await queryClient.fetchQuery({
        ...options,
        staleTime: 0,
        // A fresh equal copy is what an unchanged server response looks like after parsing.
        queryFn: () => [agentInfo("a"), agentInfo("b")],
    });

    const unchanged = queryClient.getQueryData(options.queryKey) ?? [];

    // Structural sharing is what keeps memos and effects keyed on an agent from rerunning.
    expect(unchanged).toBe(before);
    expect(api.agentFor(unchanged[0] ?? agentInfo("missing"))).toBe(clientA);

    await queryClient.fetchQuery({
        ...options,
        staleTime: 0,
        queryFn: () => [agentInfo("a"), agentInfo("b", { status: "stopped" })],
    });

    const changed = queryClient.getQueryData(options.queryKey) ?? [];

    // Agents whose data did not change must keep their identity when a sibling changes.
    expect(changed[0]).toBe(before[0]);
    expect(api.agentFor(changed[0] ?? agentInfo("missing"))).toBe(clientA);
    // The changed agent gets a new snapshot, and therefore a new request client.
    expect(changed[1]).not.toBe(before[1]);
});

/** Builds a loader context whose inventory request answers with `serverInventory`. */
function deviceContext(
    cached: AgentInfoResponse[] | null,
    serverInventory: AgentInfoResponse[],
) {
    const queryClient = new QueryClient();
    const api = new ApiClient("http://localhost");

    const listAgentInfos = vi
        .spyOn(api, "listAgentInfos")
        .mockResolvedValue(serverInventory);

    if (cached !== null) {
        queryClient.setQueryData(agentsQueryOptions(api).queryKey, cached);
    }

    return { context: { api, queryClient }, listAgentInfos };
}

test("a device URL resolves its name to the device id", async () => {
    const { context } = deviceContext(
        [agentInfo("dev_aaaaaaaaaaaaaaaaaaaa", { name: "pi" })],
        [],
    );

    const agent = await loadAgentByName(context, "pi");

    // Everything after the URL acts on the id, so the name must map to the right device.
    expect(agent.id).toBe("dev_aaaaaaaaaaaaaaaaaaaa");
});

test("an exact id in a device URL wins over a name", async () => {
    const { context } = deviceContext(
        [
            agentInfo("dev_aaaaaaaaaaaaaaaaaaaa", { name: "pi" }),
            agentInfo("dev_bbbbbbbbbbbbbbbbbbbb", {
                name: "dev_aaaaaaaaaaaaaaaaaaaa",
            }),
        ],
        [],
    );

    const agent = await loadAgentByName(context, "dev_aaaaaaaaaaaaaaaaaaaa");

    // The REST API resolves an exact id first, and links built from an id must agree.
    expect(agent.name).toBe("pi");
});

test("a name missing from the cached inventory is looked up on the server", async () => {
    const { context, listAgentInfos } = deviceContext(
        [agentInfo("dev_aaaaaaaaaaaaaaaaaaaa", { name: "old" })],
        [agentInfo("dev_aaaaaaaaaaaaaaaaaaaa", { name: "renamed" })],
    );

    const agent = await loadAgentByName(context, "renamed");

    // A rename or add in another tab must not be reported as "device not found".
    expect(listAgentInfos).toHaveBeenCalledTimes(1);
    expect(agent.id).toBe("dev_aaaaaaaaaaaaaaaaaaaa");
});

test("an unknown device name is reported as not found", async () => {
    const { context } = deviceContext(
        [agentInfo("dev_aaaaaaaaaaaaaaaaaaaa", { name: "pi" })],
        [agentInfo("dev_aaaaaaaaaaaaaaaaaaaa", { name: "pi" })],
    );

    const error = await loadAgentByName(context, "unknown").catch(
        (cause: unknown) => cause,
    );

    // The device route renders its "device not found" page for this outcome, not an error.
    expect(isNotFound(error)).toBe(true);
});
