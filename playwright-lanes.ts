/**
 * How the Playwright suite splits its specs between servers that run at the same time.
 *
 * A serial spec changes state that belongs to its server: the device list, the one test
 * account's settings and vault, or the server process. It cannot share a server with other
 * running specs, but it does not need the machine to itself, so the serial specs run in lanes
 * with a server, agents, home directory and logs of their own, next to the parallel specs.
 * This module has no side effects so the port setup script can read the layout before
 * `test_ports.json` exists.
 */

/** Lanes the suite runs, each as its own Playwright process. */
export const PLAYWRIGHT_LANES = ["parallel", "devices", "settings"] as const;

/** One lane of the suite. */
export type PlaywrightLane = (typeof PLAYWRIGHT_LANES)[number];

/** Environment variable that tells a Playwright process, its workers and server their lane. */
export const PLAYWRIGHT_LANE_ENV = "REDOOR_PLAYWRIGHT_LANE";

/**
 * Specs of `ui/e2e/serial/` that run in the `devices` lane: devices, SSH, terminals, the
 * vault and the server process. Every other serial spec runs in the `settings` lane, so a new
 * one needs no entry here. The lists only balance the two lanes, with one exception: specs
 * that connect to the SSH test host stay in one lane, because they share its accounts.
 */
export const DEVICE_LANE_SPECS = [
    "agent-management",
    "change-password",
    "connect-redirect",
    "device-names",
    "device-order",
    "rd-open",
    "restart",
    "ssh-device-keys",
    "ssh-direct-connect",
    "terminal",
    "terminal-clipboard",
    "terminal-env",
    "terminal-sessions",
    "vault",
];

/** Number of consecutive ports, starting at the reserved Playwright port, the lanes use. */
export const PLAYWRIGHT_PORT_COUNT = PLAYWRIGHT_LANES.length;

/** What a lane's server must not share with the servers of other lanes. */
type LaneFixture = {
    /** Lane, or null when one server runs every spec in turn. */
    lane: PlaywrightLane | null;
    /** Offset of the server port from the reserved Playwright port. */
    portOffset: number;
    /** Home directory of the server, relative to the project root. */
    home: string;
    /** Server config file, relative to the project root. */
    config: string;
    /** Path prefix of the lane's log files, relative to the project root. */
    logPrefix: string;
    /** Prefix of the application names that keep the data directories of the agents apart. */
    agentAppName: string;
    /** Ends the ids of the managed devices, whose daemons are named after them. */
    deviceIdSuffix: string;
};

/** Reads a lane name, rejecting typos that would otherwise run the wrong specs. */
function parseLane(name: string | undefined): PlaywrightLane | null {
    if (name === undefined || name === "") {
        return null;
    }

    const lane = PLAYWRIGHT_LANES.find((candidate) => candidate === name);

    if (lane === undefined) {
        throw new Error(`Unknown ${PLAYWRIGHT_LANE_ENV}: ${name}`);
    }

    return lane;
}

/**
 * The fixture of the current process's lane. Without a lane, as when running a single spec,
 * it is the one of the parallel lane.
 */
export function currentLaneFixture(): LaneFixture {
    const lane = parseLane(process.env[PLAYWRIGHT_LANE_ENV]);
    const suffix = lane === null || lane === "parallel" ? "" : `-${lane}`;

    return {
        lane,
        portOffset: lane === null ? 0 : PLAYWRIGHT_LANES.indexOf(lane),
        home: `.test-playwright-home${suffix}`,
        config: `.test-playwright-config${suffix}.toml`,
        logPrefix: `log/playwright${suffix}`,
        agentAppName: `redoor-playwright${suffix}`,
        deviceIdSuffix: (suffix.at(1) ?? "a").repeat(6),
    };
}
