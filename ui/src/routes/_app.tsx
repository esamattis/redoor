import { createFileRoute, redirect } from "@tanstack/react-router";

import { AppShell } from "#ui/shell/app-shell.tsx";
import {
    agentApprovalsQueryOptions,
    agentsQueryOptions,
} from "#ui/features/agents/agent-queries.ts";
import { desktopStartRoute } from "#ui/features/agents/desktop-start.ts";
import { currentUserQueryOptions } from "#ui/features/account/account-queries.ts";
import { fetchQueryUncancelled } from "#ui/api/query-cache.ts";
import { serverInfoQueryOptions } from "#ui/features/server/server-queries.ts";
import { terminalSessionsQueryOptions } from "#ui/features/terminal/terminal-queries.ts";
import { transfersQueryOptions } from "#ui/features/transfers/transfer-queries.ts";
import { userStateQueryOptions } from "#ui/state/user-state.ts";

/**
 * Layout for every authenticated page. Keeping it a pathless route means `/login`
 * is a sibling that never loads shell data or renders shell chrome, so neither
 * the root nor this loader has to ask which page it is on.
 */
export const Route = createFileRoute("/_app")({
    // The shell only primes the cache; components read the same queries, so server events
    // and mutations refresh the UI by invalidating query keys instead of reloading routes.
    loader: async ({ context, location }) => {
        const [currentUser, agents, , serverInfo] = await Promise.all([
            fetchQueryUncancelled(
                context.queryClient,
                currentUserQueryOptions(context.api),
            ),
            fetchQueryUncancelled(
                context.queryClient,
                agentsQueryOptions(context.api),
            ),
            fetchQueryUncancelled(
                context.queryClient,
                transfersQueryOptions(context.api),
            ),
            fetchQueryUncancelled(
                context.queryClient,
                serverInfoQueryOptions(context.api),
            ),
            fetchQueryUncancelled(
                context.queryClient,
                userStateQueryOptions(context.api),
            ),
            // Prefetching never throws: no page may stay unavailable because the approval
            // notification could not load.
            context.queryClient.prefetchQuery(
                agentApprovalsQueryOptions(context.api),
            ),
            // Primes the list the terminal tabs are restored from.
            fetchQueryUncancelled(
                context.queryClient,
                terminalSessionsQueryOptions(context.api),
            ),
        ]);
        context.vault.setOwner(currentUser.name);

        const start = desktopStartRoute({
            serverInfo,
            agents,
            pathname: location.pathname,
            storage: window.sessionStorage,
        });

        if (start !== null) {
            throw redirect({ ...start, replace: true });
        }
    },
    component: AppShell,
});
