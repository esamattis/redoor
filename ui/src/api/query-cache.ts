import { isCancelledError } from "@tanstack/react-query";
import type {
    FetchQueryOptions,
    InvalidateOptions,
    Query,
    QueryClient,
    QueryKey,
} from "@tanstack/react-query";
import type {
    CaseSensitivity,
    GitBranchScope,
    GitDiffMode,
    GitRefSort,
} from "#bindings";
import type { ApiClient } from "./api-client.ts";

/**
 * Keeps cache refreshes from turning an otherwise valid route load into an error.
 * More than one refresh can cancel successive fetches, so a fixed retry count
 * would still occasionally surface a normal TanStack Query cancellation.
 */
export async function fetchQueryUncancelled<
    TQueryFnData,
    TError = Error,
    TData = TQueryFnData,
    TQueryKey extends QueryKey = QueryKey,
>(
    queryClient: QueryClient,
    options: FetchQueryOptions<TQueryFnData, TError, TData, TQueryKey>,
): Promise<TData> {
    for (;;) {
        try {
            return await queryClient.fetchQuery(options);
        } catch (error) {
            if (!isCancelledError(error)) {
                throw error;
            }
        }
    }
}

/** The router context route loaders receive, which is enough to prime the query cache. */
export type QueryContext = { api: ApiClient; queryClient: QueryClient };

/**
 * Tags the editor's device text, which only the editor refetches (on focus and reload).
 * Agent-wide invalidation skips it so unrelated mutations do not download open files again.
 */
export const EDITOR_BUFFER_META = { editorBuffer: true } as const;

/** Describes the filters shared by recursive path and content search keys and options. */
type RecursiveSearchParams = {
    query: string;
    timeoutSeconds: number;
    includeHidden: boolean;
    respectGitignore: boolean;
    caseSensitivity: CaseSensitivity;
};

/** Extends the shared filters with the entry-type filter only path search has. */
export type FileSearchParams = RecursiveSearchParams & {
    directoriesOnly: boolean;
};

/** Extends the shared filters with the line-oriented options only content grep has. */
export type ContentGrepParams = RecursiveSearchParams & {
    regex: boolean;
    contextSize: number;
};

/**
 * Centralizes cache keys so loaders, components, and mutations share server state.
 *
 * Everything that belongs to one agent lives under `agent(id)`, so one prefix refreshes or
 * drops a whole agent. The inventory list is deliberately a sibling (`agents()`) and not
 * the parent: refreshing the list must not mark every agent's files stale.
 */
export const queryKeys = {
    all: ["server-state"] as const,
    /** The inventory list of all agents, kept as plain `AgentInfoResponse` data. */
    agents: () => [...queryKeys.all, "agents"] as const,
    /** Prefix of every agent's subtree, for refreshing all agents at once. */
    allAgentData: () => [...queryKeys.all, "agent"] as const,
    /** Prefix of everything cached for one agent. */
    agent: (agentId: string) => [...queryKeys.allAgentData(), agentId] as const,
    agentDetails: (agentId: string) =>
        [...queryKeys.agent(agentId), "details"] as const,
    /** The agent's running or last upgrade, tracked by the server. */
    agentUpgrade: (agentId: string) =>
        [...queryKeys.agent(agentId), "upgrade"] as const,
    /** Editable TOML settings of a managed agent. */
    agentConfiguration: (agentId: string) =>
        [...queryKeys.agent(agentId), "configuration"] as const,
    /** Host key an SSH device presents right now, probed over the network. */
    sshHostKey: (agentId: string) =>
        [...queryKeys.agent(agentId), "ssh-host-key"] as const,
    /** How an SSH device's managed key is stored: encrypted, held by the server or not. */
    sshKeyStatus: (agentId: string) =>
        [...queryKeys.agent(agentId), "ssh-key-status"] as const,
    agentLoggingLevel: (agentId: string) =>
        [...queryKeys.agent(agentId), "logging-level"] as const,
    accounts: (agentId: string) =>
        [...queryKeys.agent(agentId), "accounts"] as const,
    trash: (agentId: string) => [...queryKeys.agent(agentId), "trash"] as const,
    /** Prefix of everything addressed by a filesystem path on one agent. */
    filesystem: (agentId: string) =>
        [...queryKeys.agent(agentId), "filesystem"] as const,
    /** Prefix of every cached directory or file `ls` result of one agent. */
    browserListings: (agentId: string) =>
        [...queryKeys.filesystem(agentId), "listing"] as const,
    browserListing: (agentId: string, path: string) =>
        [...queryKeys.browserListings(agentId), path] as const,
    metadata: (agentId: string, path: string) =>
        [...queryKeys.filesystem(agentId), "metadata", path] as const,
    /** Editor bytes; their query options carry `EDITOR_BUFFER_META`. */
    fileContent: (agentId: string, path: string) =>
        [...queryKeys.filesystem(agentId), "content", path] as const,
    git: (agentId: string) => [...queryKeys.agent(agentId), "git"] as const,
    gitContext: (agentId: string, path: string) =>
        [...queryKeys.git(agentId), "context", path] as const,
    gitStatus: (agentId: string, path: string, all = false) =>
        [...queryKeys.git(agentId), "status", path, { all }] as const,
    /** The file list's Git column; under `git` so focus refreshes and mutations reach it. */
    gitDirectoryEntries: (agentId: string, path: string) =>
        [...queryKeys.git(agentId), "directory-entries", path] as const,
    /** The editor's Git gutter; under `git` so focus refreshes and mutations reach it. */
    gitFileBases: (agentId: string, path: string) =>
        [...queryKeys.git(agentId), "file-bases", path] as const,
    gitDiff: (agentId: string, files: string[], mode: GitDiffMode) =>
        [...queryKeys.git(agentId), "diff", files, mode] as const,
    gitRevisionTree: (agentId: string, path: string, rev: string) =>
        [...queryKeys.git(agentId), "revision-tree", rev, path] as const,
    gitRevisionContent: (agentId: string, path: string, rev: string) =>
        [...queryKeys.git(agentId), "revision-content", rev, path] as const,
    /** Keyed by the opt-in too, so the default and the larger file limit never share data. */
    gitCommitDiff: (
        agentId: string,
        path: string,
        diff: { rev: string; all: boolean },
    ) =>
        [
            ...queryKeys.git(agentId),
            "commit-diff",
            diff.rev,
            path,
            { all: diff.all },
        ] as const,
    gitCommitNeighbors: (agentId: string, path: string, rev: string) =>
        [...queryKeys.git(agentId), "commit-neighbors", rev, path] as const,
    gitLog: (agentId: string, path: string, rev: string | null) =>
        [...queryKeys.git(agentId), "log", rev, path] as const,
    gitRefs: (agentId: string, repositoryRoot: string, list: GitRefListOrder) =>
        [
            ...queryKeys.git(agentId),
            "refs",
            list.kind,
            list.kind === "branches" ? list.scope : null,
            list.sort,
            repositoryRoot,
        ] as const,
    gitWorktrees: (agentId: string, repositoryRoot: string) =>
        [...queryKeys.git(agentId), "worktrees", repositoryRoot] as const,
    gitWorktreeStatus: (agentId: string, worktreePath: string) =>
        [...queryKeys.git(agentId), "worktree-status", worktreePath] as const,
    fileSearch: (agentId: string, path: string, search: FileSearchParams) =>
        [...queryKeys.agent(agentId), "file-search", path, search] as const,
    contentGrep: (agentId: string, path: string, search: ContentGrepParams) =>
        [...queryKeys.agent(agentId), "content-grep", path, search] as const,
    lineExcerpts: (agentId: string, searchId: string) =>
        [...queryKeys.agent(agentId), "line-excerpts", searchId] as const,
    /** Prefix of an agent's systemd state, which a daemon-reload can change all of. */
    systemd: (agentId: string) =>
        [...queryKeys.agent(agentId), "systemd"] as const,
    /**
     * Whether systemd has loaded a saved unit file, asked after each save in the editor. The
     * user manager asked about is part of the key, since naming another user changes which
     * managers match.
     */
    systemdPathStatus: (agentId: string, path: string, user?: string) =>
        [
            ...queryKeys.systemd(agentId),
            "path-status",
            path,
            user ?? null,
        ] as const,
    /** Who the agent is to systemd, its own linger and, for root agents, every user manager. */
    systemdOverview: (agentId: string) =>
        [...queryKeys.systemd(agentId), "overview"] as const,
    /** The units of one manager; the scope key is `system` or `user/<name>`. */
    systemdUnits: (agentId: string, scopeKey: string) =>
        [...queryKeys.systemd(agentId), "units", scopeKey] as const,
    /** The status of one unit of one manager. */
    systemdUnit: (agentId: string, scopeKey: string, unit: string) =>
        [...queryKeys.systemd(agentId), "unit", scopeKey, unit] as const,
    /** Prefix of an agent's language servers: the list, discovery answers and logs. */
    languageServers: (agentId: string) =>
        [...queryKeys.agent(agentId), "language-servers"] as const,
    languageServerList: (agentId: string) =>
        [...queryKeys.languageServers(agentId), "list"] as const,
    /** Which project and server fit one file. */
    languageServerDiscovery: (
        agentId: string,
        path: string,
        specsKey: string,
    ) =>
        [
            ...queryKeys.languageServers(agentId),
            "discovery",
            path,
            specsKey,
        ] as const,
    languageServerLogs: (agentId: string, serverId: string) =>
        [...queryKeys.languageServers(agentId), "logs", serverId] as const,
    transfers: () => [...queryKeys.all, "transfers"] as const,
    /** Resumable partials, rediscovered from the connected destination agents. */
    partials: () => [...queryKeys.all, "partials"] as const,
    serverInfo: () => [...queryKeys.all, "server-info"] as const,
    currentUser: () => [...queryKeys.all, "current-user"] as const,
    /** Agents waiting for approval and the stored decisions about agent keys. */
    agentApprovals: () => [...queryKeys.all, "agent-approvals"] as const,
    protocolMismatches: () =>
        [...queryKeys.all, "protocol-mismatches"] as const,
    userState: () => [...queryKeys.all, "user-state"] as const,
    /** Every terminal session the server knows; the tabs of every window follow it. */
    terminalSessions: () => [...queryKeys.all, "terminal-sessions"] as const,
    /** An open file's stored editor buffer, keyed like the open files list. */
    editorBuffer: (key: string) =>
        [...queryKeys.all, "editor-buffer", key] as const,
    accessTokens: () => [...queryKeys.all, "access-tokens"] as const,
    /** One pending `redoor remote login` request, for its approval page. */
    cliLogin: (id: string) => [...queryKeys.all, "cli-login", id] as const,
    /** Every signed-in browser session, for the sessions page. */
    browserSessions: () => [...queryKeys.all, "browser-sessions"] as const,
    /** The vault status, which every vault change invalidates. */
    vault: () => [...queryKeys.all, "vault"] as const,
    /** The account's vault-encrypted SSH keys; under the vault, so its changes refresh them. */
    vaultSshKeys: () => [...queryKeys.vault(), "ssh-keys"] as const,
    serverLoggingLevel: () =>
        [...queryKeys.all, "server-logging-level"] as const,
};

/** Refreshes mutable mirrors without replacing working copies or immutable Git history. */
function isServerMirror(query: Query): boolean {
    return (
        query.meta?.editorBuffer !== true &&
        query.meta?.immutableHistory !== true
    );
}

/**
 * Marks one agent's cached data stale and refetches whatever is on screen. Mutations and
 * server events share this single entry point after changing an agent's state, so no
 * caller has to know which keys a change might touch. Editor buffers are excluded: only
 * the editor decides when its clean text may be replaced. Commit-pinned history is also
 * excluded, since unrelated changes cannot alter it and must not cancel its pagination.
 */
export function invalidateAgentData(
    queryClient: QueryClient,
    agentId: string,
    options?: InvalidateOptions,
): Promise<void> {
    return queryClient.invalidateQueries(
        {
            queryKey: queryKeys.agent(agentId),
            predicate: isServerMirror,
        },
        options,
    );
}

/** Refreshes every agent's cached data when a change cannot be attributed to one agent. */
export function invalidateAllAgentData(
    queryClient: QueryClient,
): Promise<void> {
    return queryClient.invalidateQueries({
        queryKey: queryKeys.allAgentData(),
        predicate: isServerMirror,
    });
}

/** Names the two ref listings the Git view offers. */
export type GitRefListKind = "branches" | "tags";

/**
 * Which ref listing to read and in which order, kept together because both pick the rows.
 * Only branches have a scope, since tags are never remote-tracking.
 */
export type GitRefListOrder =
    | { kind: "branches"; scope: GitBranchScope; sort: GitRefSort }
    | { kind: "tags"; sort: GitRefSort };
