import { queryOptions } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { notFound } from "@tanstack/react-router";
import type { AgentInfoResponse } from "#bindings";
import type { Agent, ApiClient } from "#ui/api/api-client.ts";
import type {
    ManagedAgentFormConfiguration,
    ManagedAgentKind,
} from "./managed-agent-types.ts";
import { queryKeys, fetchQueryUncancelled } from "#ui/api/query-cache.ts";
import type { QueryContext } from "#ui/api/query-cache.ts";

/**
 * How long the inventory is trusted without a refetch. Server events invalidate it, so
 * this only bounds how long a missed event can leave outdated state on screen.
 */
const AGENTS_STALE_MS = 30_000;

/** Load and uptime drift continuously, but not fast enough to refetch on every mount. */
const AGENT_DETAILS_STALE_MS = 10_000;

/** How often the inventory refreshes while a managed agent starts or stops, which pushes no event. */
const MANAGED_STARTUP_POLL_MS = 1000;

/**
 * Shares the retained agent inventory between navigation and status refreshes.
 * While a managed agent is starting, its provisioning steps change without a server
 * event, and while its daemon is being stopped its issue does too, so the list polls until
 * the lifecycle settles.
 */
export function agentsQueryOptions(api: ApiClient) {
    return queryOptions({
        queryKey: queryKeys.agents(),
        queryFn: () => api.listAgentInfos(),
        staleTime: AGENTS_STALE_MS,
        refetchInterval: (query) =>
            query.state.data?.some(
                (agent) =>
                    agent.managed &&
                    (agent.status === "starting" ||
                        agent.status === "stopping"),
            )
                ? MANAGED_STARTUP_POLL_MS
                : false,
    });
}

/**
 * Resolves one agent's request client by id from the inventory cache, fetching it when absent
 * or stale. Loaders use this instead of reading a parent route's data so every route depends
 * on the query cache alone. A missing id throws `notFound()`, because the device page renders
 * one "device not found" view for a deleted device and for an unknown name alike.
 */
export async function loadAgent(
    context: QueryContext,
    agentId: string,
): Promise<Agent> {
    const infos = await fetchQueryUncancelled(
        context.queryClient,
        agentsQueryOptions(context.api),
    );

    const info = infos.find((entry) => entry.id === agentId);

    if (!info) {
        throw notFound();
    }

    return context.api.agentFor(info);
}

/**
 * Finds the device a device URL addresses. URLs carry the name because people read and type
 * them, but an exact id also matches first, the same rule the REST API follows, so a link
 * built from an id still opens the device. Names cannot look like ids, so the two never
 * collide.
 */
function findDeviceInfo(
    infos: AgentInfoResponse[],
    nameOrId: string,
): AgentInfoResponse | undefined {
    return (
        infos.find((entry) => entry.id === nameOrId) ??
        infos.find((entry) => entry.name === nameOrId)
    );
}

/**
 * Resolves the device in a device URL to its request client, so the device route can pin the
 * page to that id. A miss refetches once before giving up: the cached inventory may predate
 * a device that was just added or renamed elsewhere, and "device not found" must not be shown
 * for a device that exists. Throws `notFound()` when the server does not know the name either.
 */
export async function loadAgentByName(
    context: QueryContext,
    deviceName: string,
): Promise<Agent> {
    const cached = findDeviceInfo(
        await fetchQueryUncancelled(
            context.queryClient,
            agentsQueryOptions(context.api),
        ),
        deviceName,
    );

    const info =
        cached ??
        findDeviceInfo(
            await fetchQueryUncancelled(context.queryClient, {
                ...agentsQueryOptions(context.api),
                staleTime: 0,
            }),
            deviceName,
        );

    if (!info) {
        throw notFound();
    }

    return context.api.agentFor(info);
}

/**
 * Loads the device a device page was opened for, from the id its parent route resolved. Child
 * loaders use this instead of resolving the URL name again, so a page left open across a
 * rename keeps acting on the same device even when a child route reloads.
 */
export async function loadDeviceRouteAgent(
    context: QueryContext,
    parentMatchPromise: Promise<{ loaderData?: { deviceId: string } }>,
): Promise<Agent> {
    const deviceId = (await parentMatchPromise).loaderData?.deviceId;

    if (deviceId === undefined) {
        throw notFound();
    }

    return loadAgent(context, deviceId);
}

/**
 * Resolves an agent's request client from the cached inventory, for long-lived owners such
 * as the upload queue that run outside components and loaders. Undefined while the agent is
 * absent from the inventory.
 */
export function findCachedAgent(
    queryClient: QueryClient,
    api: ApiClient,
    agentId: string,
): Agent | undefined {
    const info = queryClient
        .getQueryData(agentsQueryOptions(api).queryKey)
        ?.find((entry) => entry.id === agentId);

    return info ? api.agentFor(info) : undefined;
}

/** Shares live agent facts (load, uptime, mounts) between route loaders and pages. */
export function agentDetailsQueryOptions(agent: Agent) {
    return queryOptions({
        queryKey: queryKeys.agentDetails(agent.id),
        queryFn: () => agent.getDetails(),
        staleTime: AGENT_DETAILS_STALE_MS,
    });
}

/** How often a running upgrade is polled; it pushes no events while it streams the binary. */
const AGENT_UPGRADE_POLL_MS = 1000;

/**
 * Follows an agent upgrade the server runs in the background. It is polled while the server
 * works on it and while the agent restarts, since the server notices the agent's return
 * only when the status is read.
 */
export function agentUpgradeQueryOptions(agent: Agent) {
    return queryOptions({
        queryKey: queryKeys.agentUpgrade(agent.id),
        queryFn: () => agent.getUpgradeStatus(),
        refetchInterval: (query) => {
            const phase = query.state.data?.job?.phase.phase;

            return phase === "preparing" ||
                phase === "uploading" ||
                phase === "restarting"
                ? AGENT_UPGRADE_POLL_MS
                : false;
        },
    });
}

/** Shares a managed agent's TOML settings between the edit loader and its form. */
export function agentConfigurationQueryOptions(
    api: ApiClient,
    agentId: string,
    kind: ManagedAgentKind,
) {
    return queryOptions({
        queryKey: queryKeys.agentConfiguration(agentId),
        queryFn: async (): Promise<ManagedAgentFormConfiguration> =>
            kind === "local"
                ? {
                      kind,
                      value: await api.getLocalAgentConfiguration(agentId),
                  }
                : {
                      kind,
                      value: await api.getSshAgentConfiguration(agentId),
                  },
        staleTime: Number.POSITIVE_INFINITY,
    });
}

/**
 * Probes the host key an SSH device presents. The answer is what the user confirms before
 * any credential is sent, so it is never served from cache: every confirmation step asks
 * the device again instead of trusting an earlier probe. A failed probe is not retried
 * because each attempt is a network round trip the user is waiting on.
 */
export function sshHostKeyQueryOptions(api: ApiClient, agentId: string) {
    return queryOptions({
        queryKey: queryKeys.sshHostKey(agentId),
        queryFn: () => api.getSshHostKey(agentId),
        staleTime: 0,
        gcTime: 0,
        retry: false,
    });
}

/** How an SSH device's managed key is stored, for the configuration page. */
export function sshKeyStatusQueryOptions(api: ApiClient, agentId: string) {
    return queryOptions({
        queryKey: queryKeys.sshKeyStatus(agentId),
        queryFn: () => api.getSshKeyStatus(agentId),
    });
}

/**
 * Refreshes everything a managed SSH key change touches: the inventory, the device's
 * configuration and key status, and the vault's list of encrypted keys.
 */
export async function invalidateSshKeyQueries(
    queryClient: QueryClient,
    agentId: string,
): Promise<void> {
    await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.agents() }),
        queryClient.invalidateQueries({
            queryKey: queryKeys.agentConfiguration(agentId),
        }),
        queryClient.invalidateQueries({
            queryKey: queryKeys.sshKeyStatus(agentId),
        }),
        queryClient.invalidateQueries({ queryKey: queryKeys.vaultSshKeys() }),
    ]);
}

/**
 * How long approvals are trusted without a refetch. The server announces every request and
 * decision, so like the inventory this only bounds the effect of a missed event.
 */
const AGENT_APPROVALS_STALE_MS = 30_000;

/** Shares waiting agents and stored decisions between the shell and the Devices page. */
export function agentApprovalsQueryOptions(api: ApiClient) {
    return queryOptions({
        queryKey: queryKeys.agentApprovals(),
        queryFn: () => api.getAgentApprovals(),
        staleTime: AGENT_APPROVALS_STALE_MS,
    });
}

/** How often the device list rechecks for refused agents, which push no UI events. */
const PROTOCOL_MISMATCH_POLL_MS = 10_000;

/**
 * Polls refused agent connections: a mismatched agent never registers, so no refresh event
 * announces it and the list has to be fetched periodically while the page is open.
 */
export function protocolMismatchesQueryOptions(api: ApiClient) {
    return queryOptions({
        queryKey: queryKeys.protocolMismatches(),
        queryFn: () => api.listProtocolMismatches(),
        refetchInterval: PROTOCOL_MISMATCH_POLL_MS,
    });
}

/** Shares one connected agent's effective threshold without mixing it into inventory. */
export function agentLoggingLevelQueryOptions(agent: Agent) {
    return queryOptions({
        queryKey: queryKeys.agentLoggingLevel(agent.id),
        queryFn: () => agent.getLoggingLevel(),
    });
}

/** Shares one agent-scoped account catalog so path changes reuse the same query. */
export function agentAccountsQueryOptions(agent: Agent) {
    return queryOptions({
        queryKey: queryKeys.accounts(agent.id),
        queryFn: () => agent.accounts(),
        staleTime: Number.POSITIVE_INFINITY,
    });
}
