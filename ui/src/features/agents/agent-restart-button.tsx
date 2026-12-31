import type { Agent } from "#ui/api/api-client.ts";
import {
    RestartButton,
    RestartDialog,
} from "#ui/components/restart-button.tsx";
import { useAgentReconnect } from "./use-agent-reconnect.ts";

/** Said wherever an agent restart is confirmed. */
const RESTART_DESCRIPTION =
    "The agent will restart with the same arguments. In-flight transfers and terminals are interrupted.";

/**
 * The confirmed restart for one agent, with the wait for the agent to reconnect.
 */
export function AgentRestartButton(props: { agent: Agent }) {
    const { waitForAgentRestart } = useAgentReconnect(props.agent);

    return (
        <RestartButton
            target={`agent ${props.agent.name}`}
            description={RESTART_DESCRIPTION}
            restart={() => props.agent.restart()}
            waitUntilReady={waitForAgentRestart}
        />
    );
}

/**
 * The same confirmation for the device list, whose row menu closes when Restart is chosen and
 * would unmount a dialog of its own while the restart is still running.
 */
export function AgentRestartDialog(props: {
    agent: Agent;
    onClose: () => void;
}) {
    const { waitForAgentRestart } = useAgentReconnect(props.agent);

    return (
        <RestartDialog
            isOpen
            onClose={props.onClose}
            target={`agent ${props.agent.name}`}
            description={RESTART_DESCRIPTION}
            restart={() => props.agent.restart()}
            waitUntilReady={waitForAgentRestart}
        />
    );
}
