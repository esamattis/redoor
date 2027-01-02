import type { AgentInfoResponse, ServerInfoResponse } from "#bindings";
import { deviceRoute } from "#ui/state/browser-route.ts";

/** Session key that outlives reloads and sign-ins of a window, but not the window. */
const STARTED_KEY = "redoor:desktop-started";

/**
 * Where the first page load of a desktop app window leads instead of the server home: this
 * computer's device, which is what the app is opened for. Null everywhere else, so the home
 * page stays reachable afterwards, also when a server restart reloads it.
 */
export function desktopStartRoute(options: {
    serverInfo: Pick<ServerInfoResponse, "desktop">;
    agents: AgentInfoResponse[];
    pathname: string;
    storage: Pick<Storage, "getItem" | "setItem">;
}) {
    const { serverInfo, storage } = options;

    if (!serverInfo.desktop || storage.getItem(STARTED_KEY) !== null) {
        return null;
    }

    storage.setItem(STARTED_KEY, "true");

    const device = options.agents.find((agent) => agent.built_in);

    return options.pathname === "/" && device !== undefined
        ? deviceRoute(device, "/agents/$deviceName")
        : null;
}
