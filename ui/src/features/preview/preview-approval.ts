import * as React from "react";
import type { PreviewApproval } from "#ui/state/user-state.ts";
import { useUserState } from "#ui/state/user-state.ts";

/** Names the file and the permission an approval is about. */
export type PreviewApprovalTarget = Omit<PreviewApproval, "approvedAt">;

/**
 * How long an approval lasts. A file can change after it was approved, for example by a
 * pull, so the approval is asked again after a while instead of trusting the path forever.
 */
export const PREVIEW_APPROVAL_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Whether an approval is still in force, so a lapsed one counts as never given. */
function isPreviewApprovalCurrent(approval: PreviewApproval, now: number) {
    return now - approval.approvedAt < PREVIEW_APPROVAL_TTL_MS;
}

/** Whether two approvals are about the same file and permission. */
function isSamePreviewApproval(
    a: PreviewApprovalTarget,
    b: PreviewApprovalTarget,
) {
    return a.agentId === b.agentId && a.path === b.path && a.kind === b.kind;
}

/** Whether the file's preview may currently use the permission. */
export function isPreviewApproved(
    approvals: PreviewApproval[],
    target: PreviewApprovalTarget,
    now = Date.now(),
) {
    return approvals.some(
        (approval) =>
            isSamePreviewApproval(approval, target) &&
            isPreviewApprovalCurrent(approval, now),
    );
}

/**
 * Gives or revokes an approval. Lapsed approvals are dropped in the same write, so the list
 * never holds more than the last week's approvals without a separate cleanup sweep.
 */
export function setPreviewApproval(
    approvals: PreviewApproval[],
    change: PreviewApprovalTarget & { approved: boolean },
    now = Date.now(),
): PreviewApproval[] {
    const kept = approvals.filter(
        (approval) =>
            !isSamePreviewApproval(approval, change) &&
            isPreviewApprovalCurrent(approval, now),
    );

    if (!change.approved) {
        return kept;
    }

    return [
        ...kept,
        {
            agentId: change.agentId,
            path: change.path,
            kind: change.kind,
            approvedAt: now,
        },
    ];
}

/**
 * Reads and changes whether one file's preview may use a permission, like `useState`, so a
 * preview's toggle paints at once while the approval is saved in the background.
 */
export function usePreviewApproval(
    target: PreviewApprovalTarget,
): [boolean, (approved: boolean) => void] {
    const [userState, setUserState] = useUserState();
    const { agentId, path, kind } = target;

    const approved = isPreviewApproved(userState.previewApprovals, {
        agentId,
        path,
        kind,
    });

    const setApproved = React.useCallback(
        (next: boolean) =>
            setUserState((state) => ({
                ...state,
                previewApprovals: setPreviewApproval(state.previewApprovals, {
                    agentId,
                    path,
                    kind,
                    approved: next,
                }),
            })),
        [setUserState, agentId, path, kind],
    );

    return [approved, setApproved];
}
