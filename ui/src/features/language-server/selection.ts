import type { DiscoverLanguageServerResponse } from "#bindings/DiscoverLanguageServerResponse";
import type { LanguageServerCandidate } from "#bindings/LanguageServerCandidate";
import type { LanguageServerInfo } from "#bindings/LanguageServerInfo";

/** Which server a file uses: one runs per config id and project root on a device. */
export type LanguageServerTarget = {
    agentId: string;
    configId: string;
    name: string;
    projectRoot: string;
};

/** Identifies a target in maps and React keys. */
export function languageServerTargetKey(target: LanguageServerTarget): string {
    return JSON.stringify([
        target.agentId,
        target.configId,
        target.projectRoot,
    ]);
}

/** One server a file should use and what may be offered for it. */
export type LanguageServerSelection = {
    target: LanguageServerTarget;
    /** The live run to attach to, else the newest stopped one, else null. */
    server: LanguageServerInfo | null;
    /** What discovery found for this project; null when another project's server is used. */
    candidate: LanguageServerCandidate | null;
    /** The other servers of its group that match the file, of which none may run beside it. */
    alternatives: LanguageServerCandidate[];
    /**
     * Whether the editor may offer to start a server by itself. Reading a dependency's source
     * must not lead to starting a server for it.
     */
    canSuggest: boolean;
};

/** Directories package managers and toolchains put other people's sources in. */
const DEPENDENCY_DIRECTORIES = [
    "/node_modules/",
    "/.cargo/registry/src/",
    "/.cargo/git/checkouts/",
    "/lib/rustlib/src/",
];

/** Whether a file is a dependency's source rather than the user's own. */
export function isDependencyPath(path: string): boolean {
    return DEPENDENCY_DIRECTORIES.some((directory) => path.includes(directory));
}

/** Whether a listed server still runs, also while it is starting. */
export function isLiveServer(server: LanguageServerInfo): boolean {
    return server.status.type !== "stopped";
}

/** The run that represents a project: the live one, else the most recently listed one. */
export function projectServer(
    servers: readonly LanguageServerInfo[],
    project: Pick<LanguageServerTarget, "configId" | "projectRoot">,
): LanguageServerInfo | null {
    const runs = servers.filter(
        (server) =>
            server.config_id === project.configId &&
            server.project_root === project.projectRoot,
    );

    return runs.find(isLiveServer) ?? runs.at(-1) ?? null;
}

/** The target that would run a candidate on a device. */
export function candidateTarget(
    agentId: string,
    candidate: LanguageServerCandidate,
): LanguageServerTarget {
    return {
        agentId,
        configId: candidate.config_id,
        name: candidate.name,
        projectRoot: candidate.project_root,
    };
}

/**
 * Picks one server of a group: the one that runs, since switching to an alternative must last,
 * else the one that ran last, whose end the editor explains, else the preferred candidate.
 */
function selectFromGroup(input: {
    agentId: string;
    /** The matches of one group, the preferred one first. */
    members: readonly [LanguageServerCandidate, ...LanguageServerCandidate[]];
    servers: readonly LanguageServerInfo[];
    canSuggest: boolean;
}): LanguageServerSelection {
    const [preferred] = input.members;

    const runs = input.members.flatMap((candidate) => {
        const server = projectServer(
            input.servers,
            candidateTarget(input.agentId, candidate),
        );

        return server === null ? [] : [{ candidate, server }];
    });

    const run =
        runs.find((entry) => isLiveServer(entry.server)) ??
        [...runs]
            .sort(
                (a, b) =>
                    input.servers.indexOf(a.server) -
                    input.servers.indexOf(b.server),
            )
            .at(-1);

    const candidate = run?.candidate ?? preferred;

    return {
        target: candidateTarget(input.agentId, candidate),
        server: run?.server ?? null,
        candidate,
        alternatives: input.members.filter((member) => member !== candidate),
        canSuggest: input.canSuggest,
    };
}

/**
 * Picks the servers of a shown file: one of every group and each one without a group. A file
 * reached with go to definition stays on the server that led there while it runs, because
 * discovery would find the dependency's own project or none. Only a file of the user's own
 * whose project has a running server for the same job uses that one, so an old jump does not
 * override it. An empty list means no server fits.
 */
export function selectLanguageServers(input: {
    agentId: string;
    path: string;
    discovered: DiscoverLanguageServerResponse | null;
    origin: LanguageServerTarget | null;
    /** The group of the origin's configuration, which may match nothing around this file. */
    originGroup: string | null;
    servers: readonly LanguageServerInfo[];
}): LanguageServerSelection[] {
    const { agentId, origin, servers } = input;
    const isDependency = isDependencyPath(input.path);
    const alternatives = input.discovered?.alternatives ?? [];

    const own = (input.discovered?.candidates ?? []).map((candidate) =>
        selectFromGroup({
            agentId,
            members: [
                candidate,
                ...alternatives.filter(
                    (other) =>
                        candidate.group !== null &&
                        other.group === candidate.group,
                ),
            ],
            servers,
            canSuggest: !isDependency,
        }),
    );

    const originServer =
        origin === null ? null : projectServer(servers, origin);

    if (
        origin === null ||
        originServer === null ||
        !isLiveServer(originServer)
    ) {
        return own;
    }

    // The group that does the origin's job for this file, if any.
    const rival = own.find((selection) =>
        [selection.candidate, ...selection.alternatives].some(
            (member) =>
                member?.config_id === origin.configId ||
                (Boolean(input.originGroup) &&
                    member?.group === input.originGroup),
        ),
    );

    const usesOwn =
        !isDependency &&
        rival !== undefined &&
        rival.server !== null &&
        isLiveServer(rival.server);

    if (usesOwn) {
        return own;
    }

    const isOwnProject =
        rival?.target.configId === origin.configId &&
        rival.target.projectRoot === origin.projectRoot;

    const selection: LanguageServerSelection = {
        target: origin,
        server: originServer,
        candidate: isOwnProject ? rival.candidate : null,
        alternatives: isOwnProject ? rival.alternatives : [],
        canSuggest: false,
    };

    return rival === undefined
        ? [selection, ...own]
        : own.map((entry) => (entry === rival ? selection : entry));
}
