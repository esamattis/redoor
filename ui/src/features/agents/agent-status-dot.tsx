import type { Agent } from "#ui/api/api-client.ts";
import { cn } from "#ui/utils/cn.ts";

/** Shares home-chip lifecycle colors so connection state stays scannable in every agent list. */
export function AgentStatusDot(props: {
    agent: Pick<Agent, "status" | "connectionIssue">;
    /** Resizes the dot where it stands beside larger text than in the compact lists. */
    className?: string;
}) {
    return (
        <span
            className={cn(
                "h-1.5 w-1.5 shrink-0 rounded-full",
                statusDotClass(props.agent),
                props.className,
            )}
            aria-hidden="true"
        />
    );
}

/**
 * Green while connected, red for a diagnostic, grey while stopped and amber for every other
 * lifecycle state. Stopped is the normal state of a device nobody is using, so it must not
 * look like a warning.
 *
 * Connected wins because a live connection can carry an issue that does not affect it, such as
 * a locked SSH key after a server restart adopted the still running daemon.
 */
function statusDotClass(
    agent: Pick<Agent, "status" | "connectionIssue">,
): string {
    if (agent.status === "connected") {
        return "bg-emerald-500";
    }

    if (agent.connectionIssue) {
        return "bg-red-500";
    }

    if (agent.status === "stopped") {
        return "bg-slate-600";
    }

    return "bg-amber-400";
}
