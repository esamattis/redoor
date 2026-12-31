import { createFileRoute } from "@tanstack/react-router";

import { fetchQueryUncancelled } from "#ui/api/query-cache.ts";
import { agentApprovalsQueryOptions } from "#ui/features/agents/agent-queries.ts";
import { DeviceManagement } from "#ui/features/agents/devices/device-management.tsx";

export const Route = createFileRoute("/_app/agents/")({
    // The shell primes the inventory; approvals are only required to show this page.
    loader: async ({ context }) => {
        await fetchQueryUncancelled(
            context.queryClient,
            agentApprovalsQueryOptions(context.api),
        );
    },
    component: DeviceManagement,
});
