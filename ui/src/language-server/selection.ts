import type { LanguageServerCandidate } from "#bindings/LanguageServerCandidate";
import type { LanguageServerInfo } from "#bindings/LanguageServerInfo";
import type { LanguageServerKind } from "#bindings/LanguageServerKind";

/** Which server a file uses: one runs per kind and project root on a device. */
export type LanguageServerTarget = {
    agentId: string;
    kind: LanguageServerKind;
    projectRoot: string;
};

/** Identifies a target in maps and React keys. */
export function languageServerTargetKey(target: LanguageServerTarget): string {
    return JSON.stringify([target.agentId, target.kind, target.projectRoot]);
}

/** The server a file should use and what may be offered for it. */
export type LanguageServerSelection = {
    target: LanguageServerTarget;
    /** The project's configuration key. */
    configRoot: string;
    /** The live run to attach to, else the newest stopped one, else null. */
    server: LanguageServerInfo | null;
    /** What discovery found for this project; null when another project's server is used. */
    candidate: LanguageServerCandidate | null;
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
function projectServer(
    servers: readonly LanguageServerInfo[],
    project: Pick<LanguageServerTarget, "kind" | "projectRoot">,
): LanguageServerInfo | null {
    const runs = servers.filter(
        (server) =>
            server.kind === project.kind &&
            server.project_root === project.projectRoot,
    );

    return runs.find(isLiveServer) ?? runs.at(-1) ?? null;
}

/**
 * Picks the server of a shown file. A file reached with go to definition stays on the server
 * that led there while it runs, because discovery would find the dependency's own project or
 * none. Only a file of the user's own whose project has a running server uses that one, so an
 * old jump does not override it. Null means no server fits.
 */
export function selectLanguageServer(input: {
    agentId: string;
    path: string;
    candidate: LanguageServerCandidate | null;
    origin: LanguageServerTarget | null;
    servers: readonly LanguageServerInfo[];
}): LanguageServerSelection | null {
    const { candidate, origin } = input;
    const isDependency = isDependencyPath(input.path);

    const own =
        candidate === null
            ? null
            : projectServer(input.servers, {
                  kind: candidate.kind,
                  projectRoot: candidate.project_root,
              });

    const usesOwn = own !== null && isLiveServer(own) && !isDependency;

    const originServer =
        origin === null ? null : projectServer(input.servers, origin);

    if (
        !usesOwn &&
        origin !== null &&
        originServer !== null &&
        isLiveServer(originServer)
    ) {
        const isOwnProject =
            candidate?.kind === origin.kind &&
            candidate.project_root === origin.projectRoot;

        return {
            target: origin,
            configRoot: originServer.config_root,
            server: originServer,
            candidate: isOwnProject ? candidate : null,
            canSuggest: false,
        };
    }

    if (candidate === null) {
        return null;
    }

    return {
        target: {
            agentId: input.agentId,
            kind: candidate.kind,
            projectRoot: candidate.project_root,
        },
        configRoot: candidate.config_root,
        server: own,
        candidate,
        canSuggest: !isDependency,
    };
}
