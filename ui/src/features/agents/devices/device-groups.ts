import type { AgentKeyDecision } from "#bindings";
import type { Agent } from "#ui/api/api-client.ts";
import { sortAgentsByName } from "#ui/features/agents/agents.ts";

/** What grouping reads of a device, so tests need no request client. */
type GroupableAgent = Pick<
    Agent,
    | "id"
    | "name"
    | "status"
    | "managed"
    | "sshTarget"
    | "connectionIssue"
    | "duplicateId"
>;

/** One device of the list. */
export type DeviceEntry<T> =
    /** A device in the inventory, with its approval when it is a standalone agent. */
    | { kind: "device"; agent: T; approval: AgentKeyDecision | null }
    /**
     * An approval whose device has not connected since the server started. The inventory
     * does not know it, but the user must still be able to remove the approval.
     */
    | { kind: "approval"; approval: AgentKeyDecision };

/** The sections of the Devices page, each ordered by name. */
export type DeviceGroups<T> = {
    /** Devices with a problem, connected or not, because only these need the user. */
    attention: Array<DeviceEntry<T>>;
    connected: Array<DeviceEntry<T>>;
    offline: Array<DeviceEntry<T>>;
    denied: AgentKeyDecision[];
};

/** Orders and names both kinds of entry the same way. */
function entryIdentity<T extends GroupableAgent>(
    entry: DeviceEntry<T>,
): { id: string; name: string } {
    return entry.kind === "device"
        ? { id: entry.agent.id, name: entry.agent.name }
        : { id: entry.approval.id, name: entry.approval.agent_name };
}

/** Sorts entries by the name on screen, like every other device list. */
function sortEntries<T extends GroupableAgent>(
    entries: Array<DeviceEntry<T>>,
): Array<DeviceEntry<T>> {
    return sortAgentsByName(
        entries.map((entry) => ({ ...entryIdentity(entry), entry })),
    ).map((sortable) => sortable.entry);
}

/**
 * Merges the inventory with the stored decisions and splits the result into the sections of
 * the Devices page.
 *
 * Denials stay apart from the devices, because the same device id can have an approved key
 * and the denied key of someone posing as it. A standalone device whose only decision is a
 * denial is left out of the inventory sections while it is offline: it is the leftover of a
 * connection from before the denial, and the denied entry already stands for it.
 */
export function groupDevices<T extends GroupableAgent>(
    agents: readonly T[],
    decisions: readonly AgentKeyDecision[],
): DeviceGroups<T> {
    const denied = decisions.filter((entry) => entry.decision === "denied");

    // Every approval not claimed by a listed device is shown on its own below.
    const unclaimed = new Set(
        decisions.filter((entry) => entry.decision === "approved"),
    );

    const attention: Array<DeviceEntry<T>> = [];
    const connected: Array<DeviceEntry<T>> = [];
    const offline: Array<DeviceEntry<T>> = [];

    for (const agent of agents) {
        const approval =
            [...unclaimed].find((entry) => entry.agent_id === agent.id) ?? null;

        if (approval !== null) {
            unclaimed.delete(approval);
        }

        const isConnected = agent.status === "connected";

        if (
            !agent.managed &&
            !isConnected &&
            approval === null &&
            denied.some((entry) => entry.agent_id === agent.id)
        ) {
            continue;
        }

        const entry = { kind: "device", agent, approval } as const;

        if (agent.connectionIssue !== null || agent.duplicateId !== null) {
            attention.push(entry);
        } else if (isConnected) {
            connected.push(entry);
        } else {
            offline.push(entry);
        }
    }

    for (const approval of unclaimed) {
        offline.push({ kind: "approval", approval });
    }

    return {
        attention: sortEntries(attention),
        connected: sortEntries(connected),
        offline: sortEntries(offline),
        denied: sortAgentsByName(
            denied.map((entry) => ({
                id: entry.id,
                name: entry.agent_name,
                entry,
            })),
        ).map((sortable) => sortable.entry),
    };
}

/**
 * Narrows the groups to a typed text. It matches what identifies a device on screen, its
 * name and the host it runs on, so a device can be found by either.
 */
export function filterDeviceGroups<T extends GroupableAgent>(
    groups: DeviceGroups<T>,
    filter: string,
): DeviceGroups<T> {
    const query = filter.trim().toLocaleLowerCase();

    if (query === "") {
        return groups;
    }

    const matches = (texts: Array<string | null | undefined>) =>
        texts.some((text) => text?.toLocaleLowerCase().includes(query));

    const matchesDecision = (entry: AgentKeyDecision) =>
        matches([entry.agent_name, entry.hostname]);

    const matchesEntry = (entry: DeviceEntry<T>) =>
        entry.kind === "approval"
            ? matchesDecision(entry.approval)
            : matches([
                  entry.agent.name,
                  entry.agent.sshTarget,
                  entry.approval?.hostname,
              ]);

    return {
        attention: groups.attention.filter(matchesEntry),
        connected: groups.connected.filter(matchesEntry),
        offline: groups.offline.filter(matchesEntry),
        denied: groups.denied.filter(matchesDecision),
    };
}
