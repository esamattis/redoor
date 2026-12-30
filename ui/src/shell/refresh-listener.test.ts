import { expect, test } from "vitest";
import { agentsWithReplacedConnection } from "./refresh-listener.ts";
import { agentInfo } from "#ui/features/agents/test-agent-info.ts";

test("only a replaced, ended or new connection counts as a connection change", () => {
    const previous = [
        agentInfo("same"),
        agentInfo("reconnected"),
        agentInfo("dropped"),
        agentInfo("chatty"),
    ];

    const next = [
        agentInfo("same"),
        agentInfo("reconnected", { connection_id: "new-socket" }),
        agentInfo("dropped", { status: "disconnected" }),
        agentInfo("chatty", { connection_issue: "still trying" }),
        agentInfo("added"),
    ];

    // Lifecycle chatter holds no stale cached data to refresh. An agent that appeared may
    // hold data refetched while a restarted server did not list it yet.
    expect(agentsWithReplacedConnection(previous, next)).toEqual([
        "reconnected",
        "dropped",
        "added",
    ]);
});
