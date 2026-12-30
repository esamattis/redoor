import { createFileRoute, Navigate, redirect } from "@tanstack/react-router";
import type { ErrorComponentProps } from "@tanstack/react-router";
import { HardDrive } from "lucide-react";
import { z } from "zod";

import { deviceRoute } from "#ui/state/browser-route.ts";
import { LanguageServersView } from "#ui/features/language-server/servers-view.tsx";
import { LinkButton } from "#ui/components/link-button.tsx";
import { RouteError } from "#ui/components/route-error.tsx";
import {
    isLanguageServersUnsupportedError,
    languageServerListQueryOptions,
} from "#ui/features/language-server/queries.ts";
import { fetchQueryUncancelled } from "#ui/api/query-cache.ts";
import { loadDeviceRouteAgent } from "#ui/features/agents/agent-queries.ts";
import { useRouteAgent } from "#ui/features/agents/use-active-agent.ts";

export const Route = createFileRoute(
    "/_app/agents/$deviceName/language-servers",
)({
    validateSearch: z.object({
        /** The server whose log is shown, so the editor can link straight to it. */
        server: z.string().optional().catch(undefined),
    }),
    loader: async ({ context, params, parentMatchPromise }) => {
        const agent = await loadDeviceRouteAgent(context, parentMatchPromise);

        if (agent.status !== "connected") {
            throw redirect({
                to: "/agents/$deviceName",
                params: { deviceName: params.deviceName },
            });
        }

        await fetchQueryUncancelled(
            context.queryClient,
            languageServerListQueryOptions(agent),
        );
    },
    component: LanguageServersPage,
    errorComponent: LanguageServersRouteError,
});

/** Leaves the page when the device disconnects, since only a live agent has servers to show. */
function LanguageServersPage() {
    const agent = useRouteAgent();
    const search = Route.useSearch();
    const navigate = Route.useNavigate();

    if (agent.status !== "connected") {
        return <Navigate {...deviceRoute(agent, "/agents/$deviceName")} />;
    }

    return (
        <LanguageServersView
            agent={agent}
            selectedId={search.server ?? null}
            onSelect={(server) => {
                // Picking a log is a view choice, not a place to come back to.
                void navigate({ search: { server }, replace: true });
            }}
        />
    );
}

/**
 * Explains a device whose agent is too old for language servers and leads to where it can be
 * upgraded, instead of showing the agent's complaint about a command it does not know.
 */
function LanguageServersRouteError(props: ErrorComponentProps) {
    const agent = useRouteAgent();

    if (!isLanguageServersUnsupportedError(props.error)) {
        return (
            <RouteError
                error={props.error}
                info={props.info}
                reset={props.reset}
            />
        );
    }

    return (
        <main className="flex h-full items-center justify-center p-6">
            <section className="max-w-lg text-center">
                <h1 className="text-2xl font-semibold text-slate-100">
                    The agent must be upgraded
                </h1>
                <p className="mt-2 mb-6 text-slate-400">
                    The Redoor agent on {agent.name} is too old to run language
                    servers. Upgrade it on the device page to use them.
                </p>
                <LinkButton {...deviceRoute(agent, "/agents/$deviceName")}>
                    <HardDrive className="h-4 w-4" aria-hidden="true" />
                    Device
                </LinkButton>
            </section>
        </main>
    );
}
