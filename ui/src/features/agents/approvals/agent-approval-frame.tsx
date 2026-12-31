import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import { useAtom } from "jotai";
import { ShieldAlert, ShieldQuestion } from "lucide-react";

import type { PendingAgent } from "#bindings";
import { Toast } from "#ui/components/toast.tsx";
import { cn } from "#ui/utils/cn.ts";
import { agentApprovalsQueryOptions } from "#ui/features/agents/agent-queries.ts";
import { PendingAgentRequest } from "./pending-agent-request.tsx";
import { agentDecisionNoticeAtom } from "./use-agent-decision.ts";

const rootRouteApi = getRouteApi("__root__");

/**
 * Puts the notification about waiting agents above the whole application shell.
 *
 * It takes its own space instead of floating, so it covers no control on a phone, and layout
 * containment makes the shell below the containing block of its fixed layers. The full-window
 * terminal and editor and the side menu drawers therefore end below the notification and can
 * never hide it. Containment is only on while the notification shows, so views normally lay
 * out against the window.
 */
export function AgentApprovalFrame(props: { children: React.ReactNode }) {
    const { api } = rootRouteApi.useRouteContext();
    const approvals = useQuery(agentApprovalsQueryOptions(api));
    const pending = approvals.data?.pending ?? [];
    const [first] = pending;

    return (
        <>
            <ApprovalAnnouncement pending={pending} />
            {first === undefined ? null : (
                <ApprovalNotification
                    agent={first}
                    otherCount={pending.length - 1}
                />
            )}
            <div
                className={cn(
                    "relative flex min-h-0 flex-1",
                    // The drawer may fill most of the window, so it gives up the most the
                    // notification can take. Otherwise its header would leave the screen.
                    first !== undefined &&
                        "contain-layout [--drawer-max-height:calc(85dvh-15rem)]",
                )}
            >
                <DecisionNotice />
                {props.children}
            </div>
        </>
    );
}

/** Shows the agent that has waited longest and leads to the others on the Devices page. */
function ApprovalNotification(props: {
    agent: PendingAgent;
    otherCount: number;
}) {
    const isKeyChanged = props.agent.approved_fingerprint !== null;
    const Icon = isKeyChanged ? ShieldAlert : ShieldQuestion;

    return (
        <section
            aria-label="Device approval request"
            className={cn(
                "@container/approval max-h-60 shrink-0 overflow-y-auto border-b",
                isKeyChanged
                    ? "border-amber-500/50 bg-amber-500/10"
                    : "border-blue-500/40 bg-blue-500/10",
            )}
        >
            <div className="flex gap-3 px-3 py-2.5 @2xl:px-4">
                <Icon
                    className={cn(
                        "mt-0.5 h-5 w-5 shrink-0 @max-2xl:hidden",
                        isKeyChanged ? "text-amber-400" : "text-blue-400",
                    )}
                    aria-hidden="true"
                />
                <div className="min-w-0 flex-1">
                    <PendingAgentRequest
                        key={props.agent.id}
                        agent={props.agent}
                        note={
                            props.otherCount > 0 ? (
                                <Link
                                    to="/agents"
                                    className="-my-1 py-1 font-medium text-blue-400 hover:underline"
                                >
                                    {props.otherCount} more waiting
                                </Link>
                            ) : null
                        }
                    />
                </div>
            </div>
        </section>
    );
}

/**
 * Tells screen readers about the newest waiting agent. The text only names the agent, so a
 * refetch that merely updates when it was last seen changes nothing and is not read again.
 * It is always mounted, because a live region announces changes, not its own arrival.
 */
function ApprovalAnnouncement(props: { pending: PendingAgent[] }) {
    const newest = props.pending.at(-1);

    return (
        <span aria-live="polite" className="sr-only">
            {newest === undefined
                ? ""
                : newest.approved_fingerprint === null
                  ? `The device ${newest.agent_name} wants to connect and needs your approval.`
                  : `Warning: the device ${newest.agent_name} wants to connect with a different key than the approved one.`}
        </span>
    );
}

/** Confirms the last decision after the request it was made on has left the screen. */
function DecisionNotice() {
    const [notice, setNotice] = useAtom(agentDecisionNoticeAtom);

    if (notice === null) {
        return null;
    }

    return (
        <Toast
            key={notice.message}
            tone={notice.tone}
            onDismiss={() => setNotice(null)}
        >
            {notice.message}
        </Toast>
    );
}
