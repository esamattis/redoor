import { createFileRoute, redirect } from "@tanstack/react-router";

import { loadSystemdRoute } from "#ui/features/systemd/systemd-queries.ts";
import { useRouteAgent } from "#ui/features/agents/use-active-agent.ts";
import { SystemdRouteError } from "#ui/features/systemd/systemd-states.tsx";
import { SystemdUsersList } from "#ui/features/systemd/users-list.tsx";

export const Route = createFileRoute("/_app/agents/$deviceName/systemd/user/")({
    /**
     * Only a root agent can reach other users' managers, so any other agent goes straight to
     * its own user's page instead of a list with one entry.
     */
    loader: async ({ context, params, parentMatchPromise }) => {
        const { overview } = await loadSystemdRoute(
            context,
            parentMatchPromise,
        );

        if (overview !== null && !overview.is_root) {
            throw redirect({
                to: "/agents/$deviceName/systemd/user/$user",
                params: {
                    deviceName: params.deviceName,
                    user: overview.username,
                },
                replace: true,
            });
        }
    },
    component: UsersPage,
    errorComponent: SystemdRouteError,
});

/** Lists every user manager a root agent can manage. */
function UsersPage() {
    const agent = useRouteAgent();

    return <SystemdUsersList agent={agent} />;
}
