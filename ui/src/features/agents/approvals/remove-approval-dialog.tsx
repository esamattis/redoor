import type { AgentKeyDecision } from "#bindings";
import { ConfirmationDialog } from "#ui/components/confirmation-dialog.tsx";
import { getErrorMessage } from "#ui/utils/error.ts";
import { KeyFingerprint } from "./key-fingerprint.tsx";
import { useAgentDecision } from "./use-agent-decision.ts";

/**
 * Confirms removing the approval of a device, because the device disconnects at once and
 * cannot come back before it is approved again. Mounted only while open.
 */
export function RemoveApprovalDialog(props: {
    approval: AgentKeyDecision;
    /** The current device name, which a rename may have changed since the approval. */
    name: string;
    onClose: () => void;
}) {
    const decision = useAgentDecision({
        id: props.approval.id,
        name: props.name,
    });

    return (
        <ConfirmationDialog
            isOpen
            title={`Remove the approval of ${props.name}?`}
            description="The device disconnects now, which interrupts its transfers and terminals. It must be approved again before it can connect."
            confirmLabel="Remove approval"
            busyLabel="Removing…"
            isBusy={decision.isPending}
            errorMessage={
                decision.isError
                    ? getErrorMessage(
                          decision.error,
                          "Could not remove the approval",
                      )
                    : null
            }
            onClose={props.onClose}
            onConfirm={() =>
                decision.mutate("remove", { onSuccess: props.onClose })
            }
        >
            <KeyFingerprint
                value={props.approval.fingerprint}
                label={`Approved fingerprint of ${props.name}`}
            />
        </ConfirmationDialog>
    );
}
