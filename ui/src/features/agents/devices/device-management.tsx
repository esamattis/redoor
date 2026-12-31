import * as React from "react";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import { HardDrive, Plus } from "lucide-react";

import type { AgentKeyDecision, PendingAgent } from "#bindings";
import type { Agent } from "#ui/api/api-client.ts";
import { ClearableInput } from "#ui/components/clearable-input.tsx";
import { ConfirmationDialog } from "#ui/components/confirmation-dialog.tsx";
import { LinkButton } from "#ui/components/link-button.tsx";
import {
    agentApprovalsQueryOptions,
    protocolMismatchesQueryOptions,
} from "#ui/features/agents/agent-queries.ts";
import { AgentRestartDialog } from "#ui/features/agents/agent-restart-button.tsx";
import { useNow } from "#ui/features/agents/agent-time.ts";
import { PendingAgentRequest } from "#ui/features/agents/approvals/pending-agent-request.tsx";
import { RemoveApprovalDialog } from "#ui/features/agents/approvals/remove-approval-dialog.tsx";
import { useAgents } from "#ui/features/agents/use-agents.ts";
import { serverInfoQueryOptions } from "#ui/features/server/server-queries.ts";
import {
    HistoryEntryStore,
    useHistoryEntryState,
} from "#ui/state/history-entry-state.ts";
import { ApprovedDeviceRow, DeniedAgentRow } from "./decision-rows.tsx";
import { filterDeviceGroups, groupDevices } from "./device-groups.ts";
import type { DeviceEntry } from "./device-groups.ts";
import { DeviceRow } from "./device-row.tsx";
import type { DeviceRowActions } from "./device-row.tsx";
import { DeviceSection } from "./device-section.tsx";
import { RefusedAgents } from "./refused-agents.tsx";
import { useDeviceLifecycle } from "./use-device-lifecycle.ts";

const rootRouteApi = getRouteApi("__root__");

/** Below this many entries the whole list is quicker to scan than to filter. */
const FILTER_MIN_ENTRIES = 8;

const deviceFilters = new HistoryEntryStore<string>();

/** Which confirmation is open, with what it is about. */
type OpenDialog =
    | { kind: "restart"; agentId: string }
    | { kind: "disconnect"; agentId: string }
    | { kind: "remove-approval"; approval: AgentKeyDecision; name: string };

/**
 * The Devices page: requests waiting for a decision first, then the devices by how much they
 * need the user, then agents that were denied or refused.
 */
export function DeviceManagement() {
    const { api } = rootRouteApi.useRouteContext();
    const agents = useAgents();
    const { data: server } = useSuspenseQuery(serverInfoQueryOptions(api));

    const { data: approvals } = useSuspenseQuery(
        agentApprovalsQueryOptions(api),
    );

    const mismatches = useQuery(protocolMismatchesQueryOptions(api));
    const now = useNow();
    const [dialog, setDialog] = React.useState<OpenDialog | null>(null);
    const closeDialog = () => setDialog(null);
    const lifecycle = useDeviceLifecycle({ onShutdown: closeDialog });

    // Kept per history entry, so coming back from a device shows the same narrowed list.
    const [filter, updateFilter] = useHistoryEntryState<string>({
        store: deviceFilters,
        scope: "devices",
        initial: () => "",
    });

    const groups = React.useMemo(
        () => groupDevices(agents, approvals.decisions),
        [agents, approvals.decisions],
    );

    const shown = React.useMemo(
        () => filterDeviceGroups(groups, filter),
        [groups, filter],
    );

    const deviceCount =
        groups.attention.length +
        groups.connected.length +
        groups.offline.length;

    const shownCount =
        shown.attention.length +
        shown.connected.length +
        shown.offline.length +
        shown.denied.length;

    const actions: DeviceRowActions = {
        onStart: lifecycle.start,
        onShutdown: (agent) =>
            setDialog({ kind: "disconnect", agentId: agent.id }),
        onRestart: (agent) => setDialog({ kind: "restart", agentId: agent.id }),
        onRemoveApproval: (approval, name) =>
            setDialog({ kind: "remove-approval", approval, name }),
    };

    /** Rows of one group, whichever kind of entry each of them is. */
    const renderEntries = (entries: Array<DeviceEntry<Agent>>) =>
        entries.map((entry) =>
            entry.kind === "approval" ? (
                <ApprovedDeviceRow
                    key={entry.approval.id}
                    approval={entry.approval}
                    onRemoveApproval={actions.onRemoveApproval}
                />
            ) : (
                <DeviceRow
                    key={entry.agent.id}
                    agent={entry.agent}
                    approval={entry.approval}
                    server={server}
                    now={now}
                    pendingAction={lifecycle.pending.get(entry.agent.id)}
                    mutationError={lifecycle.errors.get(entry.agent.id)}
                    actions={actions}
                />
            ),
        );

    return (
        <div className="px-4 py-6 @xl:px-8 @xl:py-8">
            <div className="mx-auto max-w-5xl">
                <DevicesHeader
                    connectedCount={
                        agents.filter((agent) => agent.status === "connected")
                            .length
                    }
                    deviceCount={deviceCount}
                    attentionCount={groups.attention.length}
                />
                <PendingAgents pending={approvals.pending} />
                {deviceCount + groups.denied.length >= FILTER_MIN_ENTRIES ||
                filter !== "" ? (
                    <ClearableInput
                        label="Filter devices by name or host"
                        clearLabel="Clear filter"
                        value={filter}
                        placeholder="Filter by name or host"
                        onChange={(value) => updateFilter(() => value)}
                        className="mt-6 @xl:max-w-xs"
                    />
                ) : null}
                {deviceCount === 0 ? <NoDevices /> : null}
                {filter !== "" && shownCount === 0 ? (
                    <p className="mt-6 text-sm text-slate-400">
                        No devices match the filter.
                    </p>
                ) : null}
                <DeviceSection
                    title="Needs attention"
                    count={shown.attention.length}
                    tone="attention"
                >
                    {renderEntries(shown.attention)}
                </DeviceSection>
                <DeviceSection title="Connected" count={shown.connected.length}>
                    {renderEntries(shown.connected)}
                </DeviceSection>
                <DeviceSection title="Offline" count={shown.offline.length}>
                    {renderEntries(shown.offline)}
                </DeviceSection>
                <DeviceSection
                    title="Denied"
                    count={shown.denied.length}
                    description="These agents know the agent token but may not connect."
                >
                    {shown.denied.map((denial) => (
                        <DeniedAgentRow
                            key={denial.id}
                            denial={denial}
                            approvedFingerprint={
                                approvals.decisions.find(
                                    (entry) =>
                                        entry.decision === "approved" &&
                                        entry.agent_id === denial.agent_id,
                                )?.fingerprint ?? null
                            }
                        />
                    ))}
                </DeviceSection>
                {mismatches.data ? (
                    <RefusedAgents
                        attempts={mismatches.data.attempts}
                        serverProtocol={mismatches.data.server_protocol}
                        serverVersion={server.version}
                    />
                ) : null}
            </div>
            <DeviceDialog
                dialog={dialog}
                agents={agents}
                lifecycle={lifecycle}
                onClose={closeDialog}
            />
        </div>
    );
}

/** Names the page and sums the devices up, so their state is clear before any row is read. */
function DevicesHeader(props: {
    connectedCount: number;
    deviceCount: number;
    attentionCount: number;
}) {
    return (
        <header className="flex items-center justify-between gap-4">
            <div className="min-w-0">
                <h1 className="text-2xl font-bold text-slate-100">Devices</h1>
                {props.deviceCount === 0 ? null : (
                    <p className="mt-1 text-sm text-slate-400">
                        {props.connectedCount} connected ·{" "}
                        {props.deviceCount - props.connectedCount} offline
                        {props.attentionCount === 0 ? null : (
                            <span className="text-amber-300">
                                {" "}
                                · {props.attentionCount}{" "}
                                {props.attentionCount === 1 ? "needs" : "need"}{" "}
                                attention
                            </span>
                        )}
                    </p>
                )}
            </div>
            <LinkButton
                to="/agents/new"
                size="sm"
                className="min-h-10 shrink-0 @xl:min-h-9"
            >
                <Plus className="h-4 w-4" aria-hidden="true" />
                Add device
            </LinkButton>
        </header>
    );
}

/**
 * Every agent waiting for a decision. The shell's notification shows only one of them, so
 * this is where several are compared and decided.
 */
function PendingAgents(props: { pending: PendingAgent[] }) {
    return (
        <DeviceSection
            title="Waiting for approval"
            count={props.pending.length}
            tone="attention"
        >
            {props.pending.map((agent) => (
                <li
                    key={agent.id}
                    aria-label={`Waiting agent ${agent.agent_name}`}
                    className="px-3 py-3 @xl:px-4"
                >
                    <PendingAgentRequest agent={agent} />
                </li>
            ))}
        </DeviceSection>
    );
}

/** Names both ways to get a first device, since an empty list gives no hint of either. */
function NoDevices() {
    return (
        <div className="mt-6 rounded-lg border border-dashed border-slate-700 px-6 py-10 text-center">
            <HardDrive
                className="mx-auto h-10 w-10 text-slate-500"
                aria-hidden="true"
            />
            <h2 className="mt-3 font-semibold text-slate-200">
                No devices yet
            </h2>
            <p className="mx-auto mt-1 max-w-md text-sm text-slate-400">
                Add a device this server connects to over SSH, or run the Redoor
                agent on the device with the config from the{" "}
                <Link to="/" className="text-blue-400 hover:underline">
                    server home
                </Link>
                . It then asks for approval here.
            </p>
        </div>
    );
}

/** The confirmation of the row action that was chosen last. */
function DeviceDialog(props: {
    dialog: OpenDialog | null;
    agents: Agent[];
    lifecycle: ReturnType<typeof useDeviceLifecycle>;
    onClose: () => void;
}) {
    const { dialog, lifecycle, onClose } = props;

    if (dialog === null) {
        return null;
    }

    if (dialog.kind === "remove-approval") {
        return (
            <RemoveApprovalDialog
                approval={dialog.approval}
                name={dialog.name}
                onClose={onClose}
            />
        );
    }

    // Looked up on every render, so the dialog follows the device while it reconnects.
    const agent = props.agents.find((entry) => entry.id === dialog.agentId);

    if (agent === undefined) {
        return null;
    }

    if (dialog.kind === "restart") {
        return <AgentRestartDialog agent={agent} onClose={onClose} />;
    }

    return (
        <ConfirmationDialog
            isOpen
            title={`Disconnect ${agent.name}?`}
            description="Stops the Redoor agent and disables automatic reconnection. Active transfers and terminals for this device will be interrupted."
            confirmLabel="Disconnect"
            busyLabel="Disconnecting…"
            isBusy={lifecycle.pending.get(agent.id) === "shutdown"}
            errorMessage={lifecycle.errors.get(agent.id) ?? null}
            onClose={onClose}
            onConfirm={() => lifecycle.shutdown(agent)}
        />
    );
}
