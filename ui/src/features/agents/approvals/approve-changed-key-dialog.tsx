import { ConfirmationDialog } from "#ui/components/confirmation-dialog.tsx";
import { KeyFingerprint } from "./key-fingerprint.tsx";

/**
 * Confirms approving a key for a device that is already approved with another one. The two
 * cases look the same to the server, a reinstalled agent and someone posing as the device,
 * so the user has to see both keys and what approving replaces.
 */
export function ApproveChangedKeyDialog(props: {
    isOpen: boolean;
    name: string;
    fingerprint: string;
    approvedFingerprint: string;
    isBusy: boolean;
    errorMessage: string | null;
    onClose: () => void;
    onConfirm: () => void;
}) {
    return (
        <ConfirmationDialog
            isOpen={props.isOpen}
            title={`Approve a new key for ${props.name}?`}
            description="This device is already approved with another key. Approve the new one only if you reinstalled the agent or moved it to another machine. Otherwise someone may be posing as this device."
            confirmLabel="Approve new key"
            busyLabel="Approving…"
            size="medium"
            isBusy={props.isBusy}
            errorMessage={props.errorMessage}
            onClose={props.onClose}
            onConfirm={props.onConfirm}
        >
            <dl className="space-y-3 text-sm">
                <div>
                    <dt className="text-slate-400">New key</dt>
                    <dd className="mt-1">
                        <KeyFingerprint
                            value={props.fingerprint}
                            label={`New fingerprint of ${props.name}`}
                        />
                    </dd>
                </div>
                <div>
                    <dt className="text-slate-400">Approved key</dt>
                    <dd className="mt-1">
                        <KeyFingerprint
                            value={props.approvedFingerprint}
                            label={`Approved fingerprint of ${props.name}`}
                        />
                    </dd>
                </div>
            </dl>
            <p className="mt-4 text-sm text-slate-400">
                The new key replaces the approved one, and a connection that
                uses the old key is closed.
            </p>
        </ConfirmationDialog>
    );
}
