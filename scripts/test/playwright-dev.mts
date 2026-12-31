#!/usr/bin/env node
import {
    glob,
    mkdir,
    readFile,
    rm,
    writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { $ } from 'zx';
import type { ProcessPromise } from 'zx';
import { z } from "zod";
import { currentLaneFixture } from "../../playwright-lanes.ts";
import {
    approvedIdentity,
    writeAgentIdentity,
    writeApprovedDecisions,
} from "../../tests/test-agent-identities.ts";
import { stageTestBinary } from "./stage-test-binary.mts";

const PROJECT_ROOT = fileURLToPath(new URL("../../", import.meta.url));

const LANE = currentLaneFixture();

const HOME_DIRECTORY = join(PROJECT_ROOT, LANE.home);

const SERVER_LOG = `${LANE.logPrefix}-redoor.log`;

const AGENT1_LOG = `${LANE.logPrefix}-agent1_src.log`;

const AGENT2_LOG = `${LANE.logPrefix}-agent2_custom.log`;

const STAGED_BINARY = join(HOME_DIRECTORY, "redoor-test-binary");

const AGENT_APP_NAMES = [
    `${LANE.agentAppName}-agent1`,
    `${LANE.agentAppName}-agent2`,
] as const;

const TERMINAL_SHELL = join(HOME_DIRECTORY, "terminal-shell");

const AGENT1_TRASH_DIRECTORY = join(HOME_DIRECTORY, "agent1-trash");

const portsSchema = z.object({ playwright: z.number().int().positive() });

type Child = { name: string; process: ProcessPromise };

/** Removes only logs owned by this lane, because the other lanes may be writing theirs. */
async function clearPlaywrightLogs(): Promise<void> {
    await Promise.all(
        [SERVER_LOG, AGENT1_LOG, AGENT2_LOG].map((log) =>
            rm(join(PROJECT_ROOT, log), { force: true }),
        ),
    );
}

/** Seeds enough history to verify bounded latest-log reads without prior suite activity. */
async function seedLogFixtures(): Promise<void> {
    const newline = `
`;

    const lines = Array.from(
        { length: 510 },
        (_, index) =>
            `[history-fixture] ${String(index + 1).padStart(3, "0")}`,
    );

    const agentLines = Array.from(
        { length: 510 },
        (_, index) =>
            `[agent-history-fixture] ${String(index + 1).padStart(3, "0")}`,
    );

    await Promise.all([
        writeFile(
            join(PROJECT_ROOT, SERVER_LOG),
            lines.join(newline) + newline,
        ),
        writeFile(
            join(PROJECT_ROOT, AGENT1_LOG),
            agentLines.join(newline) + newline,
        ),
    ]);
}

/**
 * Gives both agents new identities that the server's user has approved. Their data
 * directories outlive the server's home, so what an earlier run left there, such as the pinned
 * key of a server that no longer exists, has to go first.
 */
async function prepareAgentIdentities(userDirectory: string): Promise<void> {
    writeApprovedDecisions(userDirectory);

    for (const [index, appName] of AGENT_APP_NAMES.entries()) {
        const dataDirectory = join(homedir(), ".local", "share", appName);
        await rm(dataDirectory, { recursive: true, force: true });
        writeAgentIdentity(dataDirectory, approvedIdentity(index));
    }
}

/** Prepares isolated state and a binary that cannot change beneath this test run. */
async function prepareFixtures(): Promise<number> {
    // The full test pipeline already built these assets; standalone browser runs still build them.
    if (process.env.REDOOR_TEST_PREBUILT !== "1") {
        await $({ cwd: PROJECT_ROOT, stdio: "inherit" })`pnpm run build`;
    }

    // Daemons of an aborted earlier run would otherwise keep reconnecting to the new server.
    await stopManagedDaemons();
    await rm(HOME_DIRECTORY, { recursive: true, force: true });
    await mkdir(join(HOME_DIRECTORY, "lazy-agent"), { recursive: true });
    await mkdir(join(PROJECT_ROOT, "dev_agents/agent2"), { recursive: true });
    // Ignore the agent's login flag and user startup files: prompts and shell plugins must
    // not consume early test input or scroll a row while Playwright is selecting it.
    const shell = (await $`command -v sh`.quiet()).stdout.trim();
    await writeFile(
        TERMINAL_SHELL,
        `#!${shell}
unset ENV BASH_ENV
PS1='redoor-test> '
PS2='> '
export PS1 PS2
exec sh -i
`,
        { mode: 0o755 },
    );
    await stageTestBinary(STAGED_BINARY);
    await clearPlaywrightLogs();
    await seedLogFixtures();
    await writeFile(
        join(PROJECT_ROOT, LANE.config),
        `[server]
username = "test-user"
password = "test-password"
`,
    );
    const playwrightDataDir = join(HOME_DIRECTORY, ".local", "share", "redoor");
    const playwrightUserDir = join(playwrightDataDir, "users", "test-user");
    await mkdir(playwrightUserDir, { recursive: true, mode: 0o700 });
    await writeFile(join(playwrightDataDir, "layout-version"), "2\n", {
        mode: 0o600,
    });
    await writeFile(
        join(playwrightUserDir, "account.json"),
        JSON.stringify(
            {
                version: 1,
                username: "test-user",
                agent_token: "test-agent-token",
            },
            null,
            2,
        ),
        { mode: 0o600 },
    );
    await writeFile(
        join(playwrightUserDir, "agents.json"),
        JSON.stringify(
            {
                version: 1,
                agents: [
                    {
                        kind: "local",
                        id: `dev_playwrightlazy${LANE.deviceIdSuffix}`,
                        name: "lazy_managed",
                        home: `${LANE.home}/lazy-agent`,
                        terminal_env: {},
                    },
                    {
                        kind: "local",
                        id: `dev_playwrightfail${LANE.deviceIdSuffix}`,
                        name: "failing_managed",
                        home: `${LANE.home}/missing-agent-directory`,
                        terminal_env: {},
                    },
                ],
            },
            null,
            2,
        ),
        { mode: 0o600 },
    );

    await prepareAgentIdentities(playwrightUserDir);

    const ports = portsSchema.parse(
        JSON.parse(
            await readFile(join(PROJECT_ROOT, "test_ports.json"), "utf8"),
        ),
    );

    return ports.playwright + LANE.portOffset;
}

/** Starts one owned child with inherited output so failures retain their original logs. */
function startChild(
    name: string,
    args: string[],
    environment: NodeJS.ProcessEnv,
): Child {
    const processPromise = $({
        cwd: PROJECT_ROOT,
        stdio: "inherit",
        env: { ...process.env, SHELL: TERMINAL_SHELL, ...environment },
    })`${STAGED_BINARY} ${args}`.nothrow();

    return { name, process: processPromise };
}

/** Stops every sibling and waits so no listener or reconnecting agent survives the wrapper. */
async function stopChildren(children: Child[]): Promise<void> {
    await Promise.allSettled(
        children.map(async (child) => {
            if (child.process.child?.exitCode !== null) {
                return;
            }

            await child.process.kill("SIGTERM").catch(() => undefined);
        }),
    );

    const gracefulExit = Promise.allSettled(
        children.map((child) => child.process),
    );

    let timeout: NodeJS.Timeout | undefined;

    const outcome = await Promise.race([
        gracefulExit.then(() => "exited" as const),
        new Promise<"timeout">((resolve) => {
            timeout = setTimeout(() => resolve("timeout"), 2000);
        }),
    ]);

    if (timeout !== undefined) {
        clearTimeout(timeout);
    }

    if (outcome === "timeout") {
        await Promise.allSettled(
            children.map((child) =>
                child.process.kill("SIGKILL").catch(() => undefined),
            ),
        );
        await gracefulExit;
    }
}

/**
 * Kills the managed agent daemons the server started under the fixture home. They run in
 * their own session and outlive the server by design, so stopping the server leaves them.
 */
async function stopManagedDaemons(): Promise<void> {
    const share = join(HOME_DIRECTORY, ".local", "share");

    for await (const pidFile of glob("*-dev_*/agent.pid", { cwd: share })) {
        try {
            const record = z
                .object({ pid: z.number().int().positive() })
                .parse(JSON.parse(await readFile(join(share, pidFile), "utf8")));

            const cmdline = await readFile(`/proc/${record.pid}/cmdline`, "utf8");

            // Only a daemon of this namespace; the PID may have been reused.
            if (cmdline.includes(pidFile.split("/")[0] ?? "")) {
                process.kill(record.pid, "SIGKILL");
            }
        } catch {
            // No record, no process, or not a daemon anymore.
        }
    }
}

/** Fails fast when any shared process exits instead of letting later specs hit a dead server. */
async function supervise(): Promise<void> {
    const port = await prepareFixtures();

    const agent1Environment: NodeJS.ProcessEnv = {
        REDOOR_APP_NAME: AGENT_APP_NAMES[0],
    };

    if (process.platform === "linux") {
        agent1Environment.REDOOR_AGENT_TRASH_DIRECTORY =
            AGENT1_TRASH_DIRECTORY;
    }

    const children = [
        startChild(
            "server",
            [
                "server",
                "--config",
                LANE.config,
                "--port",
                String(port),
                "--log",
                SERVER_LOG,
            ],
            {
                HOME: HOME_DIRECTORY,
                REDOOR_PORT: String(port),
                // SSH devices get the stripped staged copy instead of the much larger debug build.
                REDOOR_TEST_DEBUG_BINARY: STAGED_BINARY,
            },
        ),
        startChild(
            "agent1_src",
            [
                "agent",
                `ws://127.0.0.1:${port}`,
                "--name",
                "agent1_src",
                "--token",
                "test-agent-token",
                "--home",
                PROJECT_ROOT,
                "--log",
                AGENT1_LOG,
            ],
            agent1Environment,
        ),
        startChild(
            "agent2_custom",
            [
                "agent",
                `ws://127.0.0.1:${port}`,
                "--name",
                "agent2_custom",
                "--token",
                "test-agent-token",
                "--home",
                join(PROJECT_ROOT, "dev_agents/agent2"),
                "--log",
                AGENT2_LOG,
            ],
            { REDOOR_APP_NAME: AGENT_APP_NAMES[1] },
        ),
    ];

    let finishSignal: ((signal: NodeJS.Signals) => void) | undefined;

    const signal = new Promise<NodeJS.Signals>((resolve) => {
        finishSignal = resolve;
    });

    const handleSignal = (received: NodeJS.Signals) => finishSignal?.(received);
    process.once("SIGINT", handleSignal);
    process.once("SIGTERM", handleSignal);

    try {
        const outcome = await Promise.race([
            signal.then((received) => ({ type: "signal" as const, received })),
            ...children.map(async (child) => ({
                type: "exit" as const,
                child,
                output: await child.process,
            })),
        ]);

        if (outcome.type === "exit") {
            throw new Error(
                `${outcome.child.name} exited unexpectedly with code ${outcome.output.exitCode}`,
            );
        }
    } finally {
        process.removeListener("SIGINT", handleSignal);
        process.removeListener("SIGTERM", handleSignal);
        await stopChildren(children);
        await stopManagedDaemons();
    }
}

await supervise();
