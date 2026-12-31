import * as React from "react";
import { Check, X } from "lucide-react";

import type { PendingAgent } from "#bindings";
import { Button } from "#ui/components/button.tsx";
import { getErrorMessage } from "#ui/utils/error.ts";
import { ApproveChangedKeyDialog } from "./approve-changed-key-dialog.tsx";
import { KeyFingerprint } from "./key-fingerprint.tsx";
import { useAgentDecision } from "./use-agent-decision.ts";

/**
 * How long the buttons of a request that just appeared stay disabled. Requests appear and
 * replace each other at any moment, so a tap meant for whatever was there before must not
 * approve a machine the user has not even seen.
 */
const MISTAP_GUARD_MS = 700;

/** True once the request has been on screen long enough for a tap to be meant for it. */
function useMistapGuardPassed(): boolean {
    const [hasPassed, setHasPassed] = React.useState(false);

    React.useEffect(() => {
        const timer = window.setTimeout(
            () => setHasPassed(true),
            MISTAP_GUARD_MS,
        );

        return () => window.clearTimeout(timer);
    }, []);

    return hasPassed;
}

/** Names the client behind a reverse proxy first, since the proxy is the same for everyone. */
function describeAddress(agent: PendingAgent): string {
    return agent.forwarded_for === null
        ? agent.remote_address
        : `${agent.forwarded_for} via ${agent.remote_address}`;
}

/**
 * One agent asking to connect: who it says it is, the key that proves it, and the decision.
 * The notification and the Devices page share it, so both warn about a changed key the same
 * way. Give it a `key` of the request id, so its guard and dialog never carry over to
 * another agent. It lays itself out by the nearest container.
 */
export function PendingAgentRequest(props: {
    agent: PendingAgent;
    /** Shown after the name, such as how many other agents are waiting. */
    note?: React.ReactNode;
}) {
    const { agent } = props;
    const { approved_fingerprint: approvedFingerprint } = agent;
    const canDecide = useMistapGuardPassed();
    const [isConfirming, setIsConfirming] = React.useState(false);

    const decision = useAgentDecision({
        id: agent.id,
        name: agent.agent_name,
    });

    const errorMessage = decision.isError
        ? getErrorMessage(decision.error, "Could not save the decision")
        : null;

    /** Drops the error of an attempt the user walked away from. */
    const closeConfirmation = () => {
        decision.reset();
        setIsConfirming(false);
    };

    return (
        <div className="flex flex-col gap-3 @2xl:flex-row @2xl:items-center @2xl:gap-6">
            <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-baseline gap-x-2 text-sm text-slate-200">
                    <p className="min-w-0 wrap-anywhere">
                        <strong className="font-semibold text-slate-100">
                            {agent.agent_name}
                        </strong>{" "}
                        {approvedFingerprint === null
                            ? "wants to connect"
                            : "wants to connect with a different key"}
                    </p>
                    {props.note}
                </div>
                {approvedFingerprint === null ? null : (
                    <p className="mt-0.5 text-xs text-amber-300">
                        This device is already approved with another key. Unless
                        you reinstalled it, someone may be posing as it.
                    </p>
                )}
                <p className="mt-0.5 wrap-anywhere text-xs text-slate-400">
                    {agent.username}@{agent.hostname} · {agent.os} {agent.arch}{" "}
                    · {describeAddress(agent)}
                </p>
                <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5">
                    <KeyFingerprint
                        value={agent.fingerprint}
                        label={`Fingerprint of ${agent.agent_name}`}
                    />
                    <p className="text-xs text-slate-400">
                        Must match{" "}
                        <code className="font-mono text-slate-300">
                            redoor agent fingerprint
                        </code>{" "}
                        or the log on the device.
                    </p>
                </div>
                {errorMessage !== null && !isConfirming ? (
                    <p role="alert" className="mt-1 text-xs text-red-300">
                        {errorMessage}
                    </p>
                ) : null}
            </div>
            <div className="flex shrink-0 gap-2 @max-2xl:*:flex-1">
                <Button
                    type="button"
                    size="sm"
                    variant={
                        approvedFingerprint === null ? "primary" : "warning"
                    }
                    className="min-h-10 w-full"
                    tooltip={
                        approvedFingerprint === null
                            ? "Let this device connect now and in the future"
                            : "Compare the keys before replacing the approved one"
                    }
                    disabled={!canDecide || decision.isPending}
                    onClick={() => {
                        decision.reset();

                        if (approvedFingerprint === null) {
                            decision.mutate("approve");
                        } else {
                            setIsConfirming(true);
                        }
                    }}
                >
                    <Check className="h-4 w-4" aria-hidden="true" />
                    {approvedFingerprint === null ? "Approve" : "Review key"}
                </Button>
                <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    className="min-h-10 w-full"
                    tooltip="Refuse this device and stop asking about it"
                    disabled={!canDecide || decision.isPending}
                    onClick={() => decision.mutate("deny")}
                >
                    <X className="h-4 w-4" aria-hidden="true" />
                    Deny
                </Button>
            </div>
            {approvedFingerprint === null ? null : (
                <ApproveChangedKeyDialog
                    isOpen={isConfirming}
                    name={agent.agent_name}
                    fingerprint={agent.fingerprint}
                    approvedFingerprint={approvedFingerprint}
                    isBusy={decision.isPending}
                    errorMessage={errorMessage}
                    onClose={closeConfirmation}
                    onConfirm={() => decision.mutate("approve")}
                />
            )}
        </div>
    );
}
