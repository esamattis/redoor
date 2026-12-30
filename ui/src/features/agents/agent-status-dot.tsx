import type { Agent } from "#ui/api/api-client.ts";

/** Shares home-chip lifecycle colors so connection state stays scannable in every agent list. */
export function AgentStatusDot(props: {
    agent: Pick<Agent, "status" | "connectionIssue">;
}) {
    return (
        <span
            className={`h-1.5 w-1.5 shrink-0 rounded-full ${statusDotClass(props.agent)}`}
            aria-hidden="true"
        />
    );
}

/**
 * Green while connected, red for a diagnostic, amber for every other lifecycle state.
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

    return "bg-amber-400";
}
