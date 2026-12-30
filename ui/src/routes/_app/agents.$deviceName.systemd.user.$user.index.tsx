import { createFileRoute } from "@tanstack/react-router";

import {
    loadSystemdRoute,
    systemdUnitsQueryOptions,
} from "#ui/features/systemd/systemd-queries.ts";
import { useRouteAgent } from "#ui/features/agents/use-active-agent.ts";
import { SystemdRouteError } from "#ui/features/systemd/systemd-states.tsx";
import {
    SystemdUnitList,
    systemdUnitListSearchSchema,
} from "#ui/features/systemd/unit-list.tsx";
import { UserManagerHeader } from "#ui/features/systemd/user-manager.tsx";

export const Route = createFileRoute(
    "/_app/agents/$deviceName/systemd/user/$user/",
)({
    validateSearch: systemdUnitListSearchSchema,
    loader: async ({ context, params, parentMatchPromise }) => {
        const { agent, overview } = await loadSystemdRoute(
            context,
            parentMatchPromise,
        );

        // Primed without throwing: a manager that is not running is shown inline with the
        // offer to enable linger.
        if (overview !== null) {
            await context.queryClient.prefetchQuery(
                systemdUnitsQueryOptions(agent, {
                    type: "user",
                    name: params.user,
                }),
            );
        }
    },
    component: UserUnitsPage,
    errorComponent: SystemdRouteError,
});

/** Lists one user's units under that user's linger state. */
function UserUnitsPage() {
    const agent = useRouteAgent();
    const params = Route.useParams();
    const search = Route.useSearch();
    const navigate = Route.useNavigate();

    return (
        <SystemdUnitList
            key={params.user}
            agent={agent}
            scope={{ type: "user", name: params.user }}
            header={<UserManagerHeader agent={agent} user={params.user} />}
            search={search}
            onSearchChange={(next) =>
                void navigate({ search: next, replace: true })
            }
        />
    );
}
