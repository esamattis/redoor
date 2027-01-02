import * as React from "react";
import { Link } from "@tanstack/react-router";
import {
    FolderOpen,
    LoaderCircle,
    MoreHorizontal,
    Pencil,
    Play,
    Power,
    RefreshCw,
    ShieldOff,
    TriangleAlert,
} from "lucide-react";

import type { AgentKeyDecision } from "#bindings";
import type { Agent } from "#ui/api/api-client.ts";
import { ActionMenu, ActionMenuButton } from "#ui/components/action-menu.tsx";
import { Button } from "#ui/components/button.tsx";
import { LinkButton } from "#ui/components/link-button.tsx";
import {
    agentLifecycleLabel,
    useAgentLifecyclePhase,
} from "#ui/features/agents/agent-lifecycle.tsx";
import type { AgentLifecyclePhase } from "#ui/features/agents/agent-lifecycle.tsx";
import { AgentStatusDot } from "#ui/features/agents/agent-status-dot.tsx";
import { formatAgentRecency } from "#ui/features/agents/agent-time.ts";
import { DuplicateIdWarning } from "#ui/features/agents/duplicate-id-warning.tsx";
import { browserRoute, deviceRoute } from "#ui/state/browser-route.ts";
import { cn } from "#ui/utils/cn.ts";
import { DeviceRowLayout, deviceRowButtonClass } from "./device-row-layout.tsx";
import { DeviceVersion } from "./device-version.tsx";
import type { ServerBinary } from "./device-version.tsx";

/** What a row asks the page to do, because the page owns the confirmations. */
export type DeviceRowActions = {
    onStart: (agent: Agent) => void;
    onShutdown: (agent: Agent) => void;
    onRestart: (agent: Agent) => void;
    onRemoveApproval: (approval: AgentKeyDecision, name: string) => void;
};

/**
 * One device of the inventory: its state and name first, everything else on one quiet line,
 * and problems at full width below, where a long diagnostic stays readable.
 */
export function DeviceRow(props: {
    agent: Agent;
    approval: AgentKeyDecision | null;
    server: ServerBinary;
    now: number;
    /** The lifecycle request running for this device, if any. */
    pendingAction: "start" | "shutdown" | undefined;
    mutationError: string | undefined;
    actions: DeviceRowActions;
}) {
    const { agent } = props;
    const phase = useAgentLifecyclePhase(agent);

    return (
        <DeviceRowLayout
            label={`Device ${agent.name}`}
            status={
                phase === "connecting" || phase === "stopping" ? (
                    <LoaderCircle
                        className="-mx-0.5 h-3 w-3 shrink-0 animate-spin text-blue-400"
                        aria-hidden="true"
                    />
                ) : (
                    <AgentStatusDot agent={agent} className="h-2 w-2" />
                )
            }
            name={
                <Link
                    {...deviceRoute(agent, "/agents/$deviceName")}
                    className={cn(
                        // Stretched over the row, so the whole row opens the device.
                        "truncate font-semibold after:absolute after:inset-0 hover:text-blue-400",
                        phase === "connected"
                            ? "text-slate-100"
                            : "text-slate-300",
                    )}
                >
                    {agent.name}
                </Link>
            }
            meta={
                <>
                    {deviceSource(agent)}
                    {" · "}
                    <DeviceState agent={agent} phase={phase} now={props.now} />
                    {agent.binary === null ? null : (
                        <>
                            {" · "}
                            <DeviceVersion
                                binary={agent.binary}
                                server={props.server}
                            />
                        </>
                    )}
                </>
            }
            actions={
                <>
                    <PrimaryAction
                        agent={agent}
                        isStarting={props.pendingAction === "start"}
                        isDisabled={props.pendingAction !== undefined}
                        onStart={props.actions.onStart}
                    />
                    <DeviceActionsMenu
                        agent={agent}
                        approval={props.approval}
                        disabled={props.pendingAction !== undefined}
                        actions={props.actions}
                    />
                </>
            }
        >
            {agent.duplicateId ? (
                <DeviceProblem>
                    <DuplicateIdWarning warning={agent.duplicateId} compact />
                </DeviceProblem>
            ) : null}
            {agent.connectionIssue ? (
                <DeviceProblem>
                    <p
                        role="alert"
                        className="whitespace-pre-wrap wrap-anywhere text-amber-300"
                    >
                        {agent.connectionIssue}
                    </p>
                </DeviceProblem>
            ) : null}
            {props.mutationError === undefined ? null : (
                <DeviceProblem>
                    <p role="alert" className="wrap-anywhere text-red-300">
                        {props.mutationError}
                    </p>
                </DeviceProblem>
            )}
        </DeviceRowLayout>
    );
}

/** Says how the server reaches the device, which also tells who can start its agent. */
function deviceSource(agent: Agent): string {
    if (agent.sshTarget !== null) {
        return `SSH ${agent.sshTarget}`;
    }

    return agent.managed ? "Local" : "Standalone";
}

/**
 * The state in words. A start in progress shows its latest step, and a device that never
 * connected only says it is stopped, since that already tells there is nothing to see.
 */
function DeviceState(props: {
    agent: Agent;
    phase: AgentLifecyclePhase;
    now: number;
}) {
    const { agent, phase, now } = props;

    if (phase === "connected") {
        return agent.connectedAt === null
            ? agentLifecycleLabel(phase, agent)
            : formatAgentRecency(agent, now);
    }

    const label = agentLifecycleLabel(phase, agent);
    const step = agent.provisioningStatus.at(-1);

    if (phase === "connecting" && step !== undefined) {
        return (
            <>
                <span className="text-slate-300">{label}</span> {step.message}
            </>
        );
    }

    return phase === "idle" && agent.lastSeenAt !== null
        ? `${label} · ${formatAgentRecency(agent, now)}`
        : label;
}

/** Keeps a problem apart from the metadata without another box inside the list. */
function DeviceProblem(props: { children: React.ReactNode }) {
    return (
        <div className="mt-2 flex gap-2 text-sm">
            <TriangleAlert
                className="mt-0.5 h-4 w-4 shrink-0 text-amber-400"
                aria-hidden="true"
            />
            <div className="min-w-0 flex-1">{props.children}</div>
        </div>
    );
}

/**
 * The one thing a device is most likely opened for: browsing it while it is connected, or
 * connecting it while it is down. A standalone agent is started on its own device, so it has
 * nothing to press while it is offline.
 */
function PrimaryAction(props: {
    agent: Agent;
    isStarting: boolean;
    isDisabled: boolean;
    onStart: (agent: Agent) => void;
}) {
    const { agent } = props;

    if (agent.status === "connected") {
        return agent.cwd === null ? null : (
            <LinkButton
                {...browserRoute(agent, agent.cwd)}
                aria-label={`Browse files on ${agent.name}`}
                variant="secondary"
                size="sm"
                className={deviceRowButtonClass}
            >
                <FolderOpen className="h-4 w-4" aria-hidden="true" />
                Browse
            </LinkButton>
        );
    }

    if (!agent.managed || agent.status === "starting") {
        return null;
    }

    return (
        <Button
            type="button"
            aria-label={`Connect ${agent.name}`}
            tooltip="Start the Redoor agent on the device"
            variant="secondary"
            size="sm"
            className={deviceRowButtonClass}
            isLoading={props.isStarting}
            disabled={props.isDisabled}
            onClick={() => props.onStart(agent)}
        >
            {props.isStarting ? (
                <LoaderCircle
                    className="h-4 w-4 animate-spin"
                    aria-hidden="true"
                />
            ) : (
                <Play className="h-4 w-4" aria-hidden="true" />
            )}
            Connect
        </Button>
    );
}

/** The remaining actions, left out when a device has none so no row opens an empty menu. */
function DeviceActionsMenu(props: {
    agent: Agent;
    approval: AgentKeyDecision | null;
    disabled: boolean;
    actions: DeviceRowActions;
}) {
    const { agent, approval, actions } = props;
    const isConnected = agent.status === "connected";

    const canDisconnect =
        agent.managed &&
        !agent.builtIn &&
        (isConnected || agent.status === "starting");

    if (
        !isConnected &&
        !canDisconnect &&
        !agent.configurationEditable &&
        approval === null
    ) {
        return null;
    }

    return (
        <ActionMenu
            variant="icon"
            label="Actions"
            hideTitle={false}
            triggerAriaLabel={`Open actions for ${agent.name}`}
            title={`${agent.name} actions`}
            closeAriaLabel="Close device actions"
            icon={<MoreHorizontal className="h-4 w-4" aria-hidden="true" />}
            disabled={props.disabled}
            className="h-10 w-10 @xl:h-9 @xl:w-9"
        >
            {(close) => (
                <>
                    {agent.configurationEditable ? (
                        <ActionMenuButton asChild>
                            <Link
                                {...deviceRoute(
                                    agent,
                                    "/agents/$deviceName/edit",
                                )}
                                onClick={close}
                            >
                                <Pencil
                                    className="h-4 w-4"
                                    aria-hidden="true"
                                />
                                Edit
                            </Link>
                        </ActionMenuButton>
                    ) : null}
                    {isConnected ? (
                        <ActionMenuButton
                            onClick={() => {
                                close();
                                actions.onRestart(agent);
                            }}
                        >
                            <RefreshCw className="h-4 w-4" aria-hidden="true" />
                            Restart
                        </ActionMenuButton>
                    ) : null}
                    {canDisconnect ? (
                        <ActionMenuButton
                            tone="danger"
                            onClick={() => {
                                close();
                                actions.onShutdown(agent);
                            }}
                        >
                            <Power className="h-4 w-4" aria-hidden="true" />
                            Disconnect
                        </ActionMenuButton>
                    ) : null}
                    {approval === null ? null : (
                        <ActionMenuButton
                            tone="danger"
                            onClick={() => {
                                close();
                                actions.onRemoveApproval(approval, agent.name);
                            }}
                        >
                            <ShieldOff className="h-4 w-4" aria-hidden="true" />
                            Remove approval
                        </ActionMenuButton>
                    )}
                </>
            )}
        </ActionMenu>
    );
}
