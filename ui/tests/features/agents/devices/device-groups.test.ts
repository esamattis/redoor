import { expect, test } from "vitest";
import type { AgentKeyDecision, AgentInfoResponse } from "#bindings";
import { Agent } from "#ui/api/api-client.ts";
import {
    filterDeviceGroups,
    groupDevices,
} from "#ui/features/agents/devices/device-groups.ts";
import type { DeviceGroups } from "#ui/features/agents/devices/device-groups.ts";
import { agentInfo } from "../../../helpers/test-agent-info.ts";

/** Wraps inventory data like the page does. */
function agent(id: string, overrides: Partial<AgentInfoResponse> = {}): Agent {
    return new Agent("http://redoor.test", agentInfo(id, overrides));
}

/** A stored decision whose id tells it apart from others about the same device. */
function decision(
    id: string,
    overrides: Partial<AgentKeyDecision> = {},
): AgentKeyDecision {
    return {
        id,
        agent_id: id,
        agent_name: id,
        hostname: `${id}.local`,
        fingerprint: `SHA256:${id}`,
        decision: "approved",
        decided_at: 1,
        ...overrides,
    };
}

/** Reduces groups to what a reader sees, with bare approvals marked. */
function names(groups: DeviceGroups<Agent>) {
    const label = (entry: DeviceGroups<Agent>["offline"][number]) =>
        entry.kind === "device"
            ? entry.agent.name
            : `approval:${entry.approval.agent_name}`;

    return {
        attention: groups.attention.map(label),
        connected: groups.connected.map(label),
        offline: groups.offline.map(label),
        denied: groups.denied.map((entry) => entry.id),
    };
}

test("splits devices by state and puts every problem first", () => {
    const groups = groupDevices(
        [
            agent("stopped", { status: "stopped", managed: true }),
            agent("beta"),
            agent("alpha"),
            // A connected device can still have a problem that needs the user.
            agent("locked", { connection_issue: "The SSH key is locked" }),
            agent("cloned", {
                status: "disconnected",
                duplicate_id: { hostnames: ["one", "two"], since: 1 },
            }),
            agent("starting", { status: "starting", managed: true }),
        ],
        [],
    );

    expect(names(groups)).toEqual({
        attention: ["cloned", "locked"],
        connected: ["alpha", "beta"],
        offline: ["starting", "stopped"],
        denied: [],
    });
});

test("attaches approvals to listed devices and keeps the others removable", () => {
    const laptop = decision("laptop-key", { agent_id: "laptop" });

    const groups = groupDevices(
        [agent("laptop"), agent("managed", { managed: true })],
        [laptop, decision("away")],
    );

    // The approval travels with the device by id, and a managed device never has one.
    expect(groups.connected).toMatchObject([
        { kind: "device", approval: laptop },
        { kind: "device", approval: null },
    ]);
    // A device the inventory does not know can only be removed through its approval.
    expect(names(groups).offline).toEqual(["approval:away"]);
});

test("a denied key never hides or changes the approved device it poses as", () => {
    const groups = groupDevices(
        [
            agent("laptop", { status: "disconnected" }),
            agent("denied-only", { status: "disconnected" }),
        ],
        [
            decision("good-key", { agent_id: "laptop" }),
            decision("bad-key", { agent_id: "laptop", decision: "denied" }),
            decision("other-key", {
                agent_id: "denied-only",
                decision: "denied",
            }),
        ],
    );

    expect(names(groups)).toMatchObject({
        // The denied entry stands for the device that has nothing but a denial.
        offline: ["laptop"],
        denied: ["bad-key", "other-key"],
    });
    expect(groups.offline).toMatchObject([{ approval: { id: "good-key" } }]);
});

test("filters every group by name and host", () => {
    const groups = groupDevices(
        [
            agent("web", { ssh_target: "root@web.lab" }),
            agent("nas", { status: "stopped", ssh_target: "root@nas.lab" }),
            agent("laptop"),
        ],
        [
            decision("away", { hostname: "away.LAB" }),
            decision("intruder", { decision: "denied" }),
        ],
    );

    expect(names(filterDeviceGroups(groups, " Lab "))).toEqual({
        attention: [],
        connected: ["web"],
        offline: ["approval:away", "nas"],
        denied: [],
    });
    // Only whitespace is no filter, so nothing disappears while the user starts to type.
    expect(filterDeviceGroups(groups, " ")).toBe(groups);
});
