import { readFile, readdir } from "node:fs/promises";
import { $ } from "zx";

/** Variable that marks every process of one test run, since children inherit it. */
export const RUN_ID_VARIABLE = "REDOOR_E2E_RUN";

/**
 * App name of a run. The system hides the environment of the server and agents, because they
 * protect their memory, but this name is in their command lines.
 */
export function appNameOfRun(runId: string): string {
    return `redoor-e2e-${runId.slice(0, 8)}`;
}

/** A process started by the app under test, directly or not. */
export type RunProcess = { pid: number; command: string };

/** The drivers of the test itself carry the mark too, but are not part of the app. */
const driverNames = ["tauri-driver", "WebKitWebDriver"];

/** Reads a file of a process that may just have ended or may not show it. */
async function readProcessFile(pid: number, name: string): Promise<string> {
    return readFile(`/proc/${pid}/${name}`, "utf8").catch(() => "");
}

/** Describes a process when it belongs to the run. */
async function readRunProcess(
    pid: number,
    runId: string,
): Promise<RunProcess | undefined> {
    const [environment, commandLine] = await Promise.all([
        readProcessFile(pid, "environ"),
        readProcessFile(pid, "cmdline"),
    ]);

    const command = commandLine.split("\0").join(" ").trim();

    const isMarked = environment
        .split("\0")
        .includes(`${RUN_ID_VARIABLE}=${runId}`);

    return isMarked || command.includes(appNameOfRun(runId))
        ? { pid, command }
        : undefined;
}

/**
 * Finds the processes of a run by what they inherited or were called with. Parent links do not work for
 * this, because agents and terminals detach from the server on purpose.
 */
async function listLinuxProcesses(runId: string): Promise<RunProcess[]> {
    const entries = await readdir("/proc");

    const processes = await Promise.all(
        entries
            .filter((entry) => /^\d+$/.test(entry))
            .map((entry) => readRunProcess(Number(entry), runId)),
    );

    // Zombies have no command line; only their parent, the driver, can remove them.
    return processes
        .filter((found) => found !== undefined)
        .filter(({ command }) => command !== "");
}

/** Same as on Linux, except that `ps` is what shows the environment of own processes. */
async function listMacProcesses(runId: string): Promise<RunProcess[]> {
    const output = await $({ quiet: true })`ps -axEww -o pid=,command=`;

    return output.stdout
        .split("\n")
        .filter(
            (line) =>
                line.includes(`${RUN_ID_VARIABLE}=${runId}`) ||
                line.includes(appNameOfRun(runId)),
        )
        .map((line) => {
            const [pid = "", ...command] = line.trim().split(/\s+/);

            return { pid: Number(pid), command: command.join(" ") };
        });
}

/** Everything of a run that is still alive, without the test drivers. */
export async function listRunProcesses(runId: string): Promise<RunProcess[]> {
    const processes =
        process.platform === "darwin"
            ? await listMacProcesses(runId)
            : await listLinuxProcesses(runId);

    return processes.filter(
        ({ command }) =>
            !driverNames.some((name) =>
                (command.split(" ")[0] ?? "").endsWith(name),
            ),
    );
}

/** Ends whatever a failed test left behind, so it cannot disturb the next one. */
export async function killRunProcesses(runId: string): Promise<void> {
    for (const { pid } of await listRunProcesses(runId)) {
        try {
            process.kill(pid, "SIGKILL");
        } catch {
            // Ended by itself.
        }
    }
}
