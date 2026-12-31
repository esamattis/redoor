import * as React from "react";
import { Ban, Check, ShieldOff, Trash2 } from "lucide-react";

import type { AgentKeyDecision } from "#bindings";
import { Button } from "#ui/components/button.tsx";
import { IconButton } from "#ui/components/icon-button.tsx";
import { ApproveChangedKeyDialog } from "#ui/features/agents/approvals/approve-changed-key-dialog.tsx";
import { KeyFingerprint } from "#ui/features/agents/approvals/key-fingerprint.tsx";
import { useAgentDecision } from "#ui/features/agents/approvals/use-agent-decision.ts";
import { getErrorMessage } from "#ui/utils/error.ts";
import { DeviceRowLayout, deviceRowButtonClass } from "./device-row-layout.tsx";

/** Dates are enough for a decision the user made some time ago. */
function formatDecisionDate(decidedAt: number): string {
    return new Date(decidedAt).toLocaleDateString(undefined, {
        dateStyle: "medium",
    });
}

/**
 * An approved device that has not connected since the server started. It has no page to open,
 * so removing the approval is all that can be done with it.
 */
export function ApprovedDeviceRow(props: {
    approval: AgentKeyDecision;
    onRemoveApproval: (approval: AgentKeyDecision, name: string) => void;
}) {
    const { approval } = props;

    return (
        <DeviceRowLayout
            label={`Device ${approval.agent_name}`}
            status={
                <span className="h-2 w-2 shrink-0 rounded-full bg-slate-600" />
            }
            name={
                <span className="truncate font-semibold text-slate-300">
                    {approval.agent_name}
                </span>
            }
            meta={`Standalone · ${approval.hostname} · Not connected since the server started · Approved ${formatDecisionDate(approval.decided_at)}`}
            actions={
                <Button
                    type="button"
                    aria-label={`Remove approval of ${approval.agent_name}`}
                    tooltip="Forget this device, so it must be approved again to connect"
                    variant="secondary"
                    size="sm"
                    className={deviceRowButtonClass}
                    onClick={() =>
                        props.onRemoveApproval(approval, approval.agent_name)
                    }
                >
                    <ShieldOff className="h-4 w-4" aria-hidden="true" />
                    Remove
                </Button>
            }
        />
    );
}

/**
 * A denied agent. Approving it is a second thought about a mistaken denial; removing the
 * entry lets the agent ask again. Neither needs a confirmation, since both only undo an
 * earlier decision, except when approving would replace the device's approved key.
 */
export function DeniedAgentRow(props: {
    denial: AgentKeyDecision;
    /** The device's approved key, which approving this one would replace. */
    approvedFingerprint: string | null;
}) {
    const { denial, approvedFingerprint } = props;
    const [isConfirming, setIsConfirming] = React.useState(false);

    const decision = useAgentDecision({
        id: denial.id,
        name: denial.agent_name,
    });

    const errorMessage = decision.isError
        ? getErrorMessage(decision.error, "Could not save the decision")
        : null;

    return (
        <DeviceRowLayout
            label={`Denied agent ${denial.agent_name}`}
            status={<Ban className="h-3.5 w-3.5 shrink-0 text-red-400" />}
            name={
                <span className="truncate font-semibold text-slate-300">
                    {denial.agent_name}
                </span>
            }
            meta={
                <>
                    {denial.hostname} · Denied{" "}
                    {formatDecisionDate(denial.decided_at)}
                    <KeyFingerprint
                        value={denial.fingerprint}
                        label={`Fingerprint of ${denial.agent_name}`}
                    />
                </>
            }
            actions={
                <>
                    <Button
                        type="button"
                        aria-label={`Approve ${denial.agent_name}`}
                        tooltip="Let this device connect after all"
                        variant="secondary"
                        size="sm"
                        className={deviceRowButtonClass}
                        disabled={decision.isPending}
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
                        Approve
                    </Button>
                    <IconButton
                        type="button"
                        label={`Remove denied agent ${denial.agent_name}`}
                        tooltip="Forget the denial, so the agent can ask again"
                        variant="ghost"
                        className="h-10 w-10 @xl:h-9 @xl:w-9"
                        disabled={decision.isPending}
                        onClick={() => decision.mutate("remove")}
                    >
                        <Trash2 className="h-4 w-4" aria-hidden="true" />
                    </IconButton>
                </>
            }
        >
            {errorMessage !== null && !isConfirming ? (
                <p role="alert" className="mt-2 text-sm text-red-300">
                    {errorMessage}
                </p>
            ) : null}
            {approvedFingerprint === null ? null : (
                <ApproveChangedKeyDialog
                    isOpen={isConfirming}
                    name={denial.agent_name}
                    fingerprint={denial.fingerprint}
                    approvedFingerprint={approvedFingerprint}
                    isBusy={decision.isPending}
                    errorMessage={errorMessage}
                    onClose={() => {
                        decision.reset();
                        setIsConfirming(false);
                    }}
                    onConfirm={() => decision.mutate("approve")}
                />
            )}
        </DeviceRowLayout>
    );
}
