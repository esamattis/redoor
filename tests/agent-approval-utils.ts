/** Approving agents through the REST API, the way their user does on the Devices page. */

import type { PendingAgent } from "#bindings";
import type { ApiClient } from "#ui/api/api-client.ts";
import { waitForValue } from "./test-utils";

/** Waits until an agent that `matches` waits for the approval of the user of `apiClient`. */
export async function waitForPendingAgent(
    apiClient: ApiClient,
    matches: (agent: PendingAgent) => boolean,
    timeoutMs = 15_000,
): Promise<PendingAgent> {
    return waitForValue({
        timeoutMs,
        description: "an agent waiting for approval",
        predicate: async () =>
            (await apiClient.getAgentApprovals()).pending.find(matches),
    });
}

/** Approves the agent called `agentName` like its user would, once it asks. */
export async function approveAgent(
    apiClient: ApiClient,
    agentName: string,
    timeoutMs?: number,
): Promise<PendingAgent> {
    const pending = await waitForPendingAgent(
        apiClient,
        (agent) => agent.agent_name === agentName,
        timeoutMs,
    );

    await apiClient.approveAgent(pending.id);

    return pending;
}
