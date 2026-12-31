import { TriangleAlert } from "lucide-react";

import type { ProtocolMismatchAttempt } from "#bindings";
import { DeviceRowLayout } from "./device-row-layout.tsx";
import { DeviceSection } from "./device-section.tsx";

/**
 * Lists agents the server refused because they speak another protocol version. Such agents
 * never register, so without this list they would only be visible in the server log.
 */
export function RefusedAgents(props: {
    attempts: ProtocolMismatchAttempt[];
    serverProtocol: string;
    serverVersion: string;
}) {
    return (
        <DeviceSection
            title="Refused agent connections"
            count={props.attempts.length}
            tone="attention"
            description={`These agents speak a different protocol than this server (${props.serverProtocol}). Upgrade them to the server's version ${props.serverVersion} to connect them.`}
        >
            {props.attempts.map((attempt) => (
                <RefusedAgentRow
                    key={`${attempt.remote_address}-${attempt.forwarded_for ?? ""}-${attempt.agent_version ?? ""}`}
                    attempt={attempt}
                />
            ))}
        </DeviceSection>
    );
}

/**
 * One refused agent. Behind a reverse proxy the peer is the proxy for every agent, so the
 * forwarded client names the row and the proxy is only mentioned.
 */
function RefusedAgentRow(props: { attempt: ProtocolMismatchAttempt }) {
    const { attempt } = props;
    const address = attempt.forwarded_for ?? attempt.remote_address;

    const protocols =
        attempt.offered_protocols.length > 0
            ? attempt.offered_protocols.join(", ")
            : "none";

    return (
        <DeviceRowLayout
            label={`Refused agent at ${address}`}
            status={
                <TriangleAlert className="h-3.5 w-3.5 shrink-0 text-amber-400" />
            }
            name={
                <span className="break-all font-mono text-sm text-slate-200">
                    {address}
                </span>
            }
            meta={`${attempt.forwarded_for === null ? "" : `Via ${attempt.remote_address} · `}Version ${attempt.agent_version ?? "unknown"} · Offered protocol ${protocols} · ${new Date(attempt.at).toLocaleString()}`}
            actions={null}
        />
    );
}
