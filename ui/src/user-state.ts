import * as React from "react";
import { getRouteApi } from "@tanstack/react-router";
import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { atom, useStore } from "jotai";
import type { createStore } from "jotai";
import { z } from "zod";
import type { ApiClient } from "#ui/api-client";
import type { CaretReport } from "#ui/editor/editor-workspace";
import { queryKeys } from "#ui/queries";
import { getErrorMessage } from "#ui/utils/error";
import { moveKeyedItems, moveKeyedSubsequence } from "#ui/utils/reorder";
import type { ItemMove } from "#ui/utils/reorder";

const rootRouteApi = getRouteApi("__root__");

/** One remembered path so the agent list can restore a specific file or directory. */
export const bookmarkSchema = z.object({
    agentId: z.string(),
    path: z.string(),
    name: z.string(),
    entryType: z.enum(["file", "directory"]),
});

export type Bookmark = z.infer<typeof bookmarkSchema>;

/**
 * A line to select and center the next time an open file is shown, set when the file is
 * opened from a diff or search result without going to it. `id` tells a new request apart
 * from one already applied: the file's buffer remembers the applied id, so the line is
 * shown once, on whichever computer shows the file first, and never again after that.
 */
export const openFileRevealSchema = z.object({
    line: z.number().int().min(1),
    id: z.string(),
});

export type OpenFileReveal = z.infer<typeof openFileRevealSchema>;

/**
 * One open editor file, listed in the left menu so it can be reopened without browsing. Its
 * buffer (unsaved text, caret, undo history) is kept on the server while it stays open.
 */
export const openFileSchema = z.object({
    agentId: z.string(),
    path: z.string(),
    name: z.string(),
    agentName: z.string(),
    /**
     * The caret line, so the menu can show where the file was left without loading its
     * buffer, which may be megabytes. It follows the buffer's writes and a line request.
     */
    line: z.number().int().min(1).optional().catch(undefined),
    // A malformed request only loses the line, never the open file itself.
    reveal: openFileRevealSchema.optional().catch(undefined),
    /**
     * When the file was last opened, shown, left or edited, in epoch milliseconds, so files
     * the user has stopped working on can be closed automatically. Files opened before this
     * was recorded have none until the auto-close sweep stamps them.
     */
    touchedAt: z.number().optional().catch(undefined),
    /**
     * Whether the file's buffer had unsaved edits when it was last written, so the open files
     * list can mark it without loading a buffer this page has not shown, and so the mark
     * follows the user to another computer. A buffer loaded in the page reports its own state.
     */
    dirty: z.boolean().optional().catch(undefined),
});

export type OpenFile = z.infer<typeof openFileSchema>;

/**
 * Terminal tab order and the active tab, by server session id, so a reload restores the
 * tabs as the user arranged them. Ids of sessions that no longer exist are ignored.
 */
export const terminalTabsSchema = z.object({
    order: z.array(z.string()).catch([]),
    active: z.string().nullable().catch(null),
});

export type TerminalTabs = z.infer<typeof terminalTabsSchema>;

/**
 * What a file's preview may do beyond showing its own text. Both are off by default because
 * they let the file reach the network: images can tell a remote server when and from where
 * the file was opened, and scripts can send out whatever the page holds.
 */
export const previewApprovalKindSchema = z.enum(["images", "scripts"]);

export type PreviewApprovalKind = z.infer<typeof previewApprovalKindSchema>;

/**
 * One file the user let load images or run scripts in its preview. It is kept in the user
 * state, so the choice follows the user to other computers instead of being asked again.
 */
export const previewApprovalSchema = z.object({
    agentId: z.string(),
    path: z.string(),
    kind: previewApprovalKindSchema,
    /** Epoch milliseconds, so the approval can lapse after `PREVIEW_APPROVAL_TTL_MS`. */
    approvedAt: z.number(),
});

export type PreviewApproval = z.infer<typeof previewApprovalSchema>;

/** Names the file and the permission an approval is about. */
export type PreviewApprovalTarget = Omit<PreviewApproval, "approvedAt">;

/**
 * How long an approval lasts. A file can change after it was approved, for example by a
 * pull, so the approval is asked again after a while instead of trusting the path forever.
 */
export const PREVIEW_APPROVAL_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** A server's own settings, whose names and values only the server knows. */
export const languageServerSettingsSchema = z.record(z.string(), z.unknown());

/**
 * Normalizes a scope path prefix: strips trailing slashes and turns `"/"` or empty into
 * `null` (device-wide), so device-wide scopes have one canonical form.
 */
export function normalizeScopePath(
    path: string | null | undefined,
): string | null {
    if (path === undefined || path === null) {
        return null;
    }

    const trimmed = path.trim().replace(/\/+$/, "");

    if (trimmed === "" || !trimmed.startsWith("/")) {
        return null;
    }

    return trimmed;
}

/**
 * One scoped language server configuration. Kept in user state rather than read from a
 * repository, because a checked-out repository must not decide what redoor runs.
 *
 * Scope is pure path-prefix matching:
 * - Account-wide: `agentId === null` and `path === null`
 * - Device-wide: `agentId !== null` and `path === null`
 * - Directory subtree / project: `agentId !== null` and `path` is a normalized absolute prefix
 */
export const languageServerConfigSchema = z
    .object({
        /** Stable identifier for the server type (e.g. "typescript", "rust_analyzer", "gopls"). */
        id: z.string().min(1),
        /** Human-readable name shown in the editor and server list. */
        name: z.string().min(1),
        /**
         * Servers of one group do the same job, so a file uses at most one of them. A server
         * without a group runs beside any other, for example a linter or Tailwind CSS.
         */
        group: z.string().nullable().optional().catch(null),
        /** Device this config applies to, or null for account-wide. */
        agentId: z
            .string()
            .min(1)
            .nullable()
            .optional()
            .transform((value) => value ?? null),
        /** Absolute directory prefix on `agentId`, or null for device-wide / account-wide. */
        path: z
            .string()
            .nullable()
            .optional()
            .transform((value) => normalizeScopePath(value)),
        /**
         * Program and arguments. Relative paths with `/` resolve against `projectRoot`;
         * bare names resolve via `PATH`.
         */
        command: z.array(z.string().min(1)).min(1),
        /** File extensions (lowercase, without leading dot) mapped to LSP `languageId`. */
        languages: z.record(z.string(), z.string()).catch({}),
        /** Files or relative paths in an ancestor directory marking `projectRoot`. */
        rootMarkers: z.array(z.string().min(1)).catch([]),
        /** Section names under which this server asks for its own settings. */
        settingsSections: z.array(z.string().min(1)).catch([]),
        /** Whether the agent polls for external file changes (`workspace/didChangeWatchedFiles`). */
        watchFiles: z.boolean().catch(false),
        /** Whether the editor offers to start the server when it finds one. */
        suggest: z.boolean().catch(true),
        env: z.record(z.string(), z.string()).catch({}),
        /** Server settings, or null for the server's defaults. */
        settings: languageServerSettingsSchema.nullable().catch(null),
    })
    .transform((config) => ({
        ...config,
        // Account-wide configs have no device, so a path prefix would be meaningless.
        path: config.agentId === null ? null : config.path,
    }));

export type LanguageServerConfig = z.infer<typeof languageServerConfigSchema>;

/** Uniquely identifies one saved configuration slot in `state.json`. */
export type LanguageServerConfigKey = Pick<
    LanguageServerConfig,
    "id" | "agentId" | "path"
>;

/** Files that mark a Python project, whichever server works on it. */
const PYTHON_ROOT_MARKERS = [
    "pyproject.toml",
    "setup.py",
    "setup.cfg",
    "requirements.txt",
    "Pipfile",
    ".git",
];

/**
 * Premade built-in language servers represented in the same generic schema. Within a group the
 * first installed one is preferred.
 */
export const PREMADE_LANGUAGE_SERVERS: readonly LanguageServerConfig[] = [
    {
        id: "typescript",
        name: "TypeScript",
        group: "typescript",
        agentId: null,
        path: null,
        command: ["./node_modules/.bin/tsc", "--lsp", "--stdio"],
        languages: {
            ts: "typescript",
            mts: "typescript",
            cts: "typescript",
            tsx: "typescriptreact",
            js: "javascript",
            mjs: "javascript",
            cjs: "javascript",
            jsx: "javascriptreact",
        },
        rootMarkers: ["node_modules/typescript/package.json"],
        settingsSections: ["js/ts", "typescript", "javascript"],
        watchFiles: true,
        suggest: true,
        env: {},
        settings: null,
    },
    {
        id: "rust_analyzer",
        name: "rust-analyzer",
        group: "rust",
        agentId: null,
        path: null,
        command: ["rust-analyzer"],
        languages: {
            rs: "rust",
        },
        rootMarkers: ["Cargo.toml"],
        settingsSections: ["rust-analyzer"],
        watchFiles: false,
        suggest: true,
        env: {},
        settings: null,
    },
    {
        id: "basedpyright",
        name: "basedpyright",
        group: "python",
        agentId: null,
        path: null,
        command: ["basedpyright-langserver", "--stdio"],
        languages: {
            py: "python",
            pyi: "python",
        },
        rootMarkers: ["pyrightconfig.json", ...PYTHON_ROOT_MARKERS],
        settingsSections: ["basedpyright", "python"],
        watchFiles: true,
        suggest: true,
        env: {},
        settings: null,
    },
    {
        id: "pyright",
        name: "Pyright",
        group: "python",
        agentId: null,
        path: null,
        command: ["pyright-langserver", "--stdio"],
        languages: {
            py: "python",
            pyi: "python",
        },
        rootMarkers: ["pyrightconfig.json", ...PYTHON_ROOT_MARKERS],
        settingsSections: ["python", "pyright"],
        watchFiles: true,
        suggest: true,
        env: {},
        settings: null,
    },
    {
        id: "ty",
        name: "ty",
        group: "python",
        agentId: null,
        path: null,
        command: ["ty", "server"],
        languages: {
            py: "python",
            pyi: "python",
        },
        rootMarkers: ["ty.toml", ...PYTHON_ROOT_MARKERS],
        settingsSections: ["ty"],
        watchFiles: true,
        suggest: true,
        env: {},
        settings: null,
    },
    {
        id: "pylsp",
        name: "Python LSP Server",
        group: "python",
        agentId: null,
        path: null,
        command: ["pylsp"],
        languages: {
            py: "python",
            pyi: "python",
        },
        rootMarkers: [...PYTHON_ROOT_MARKERS],
        settingsSections: ["pylsp"],
        watchFiles: false,
        suggest: true,
        env: {},
        settings: null,
    },
    // A linter that is meant to run beside one of the servers above.
    {
        id: "ruff",
        name: "Ruff",
        group: "python-lint",
        agentId: null,
        path: null,
        command: ["ruff", "server"],
        languages: {
            py: "python",
            pyi: "python",
        },
        rootMarkers: ["ruff.toml", ".ruff.toml", "pyproject.toml"],
        settingsSections: ["ruff"],
        watchFiles: false,
        suggest: true,
        env: {},
        settings: null,
    },
    {
        id: "intelephense",
        name: "Intelephense",
        group: "php",
        agentId: null,
        path: null,
        command: ["intelephense", "--stdio"],
        languages: {
            php: "php",
            phtml: "php",
        },
        rootMarkers: ["composer.json", ".git"],
        settingsSections: ["intelephense"],
        watchFiles: true,
        suggest: true,
        env: {},
        settings: null,
    },
    {
        id: "phpactor",
        name: "Phpactor",
        group: "php",
        agentId: null,
        path: null,
        command: ["phpactor", "language-server"],
        languages: {
            php: "php",
            phtml: "php",
        },
        rootMarkers: [
            ".phpactor.json",
            ".phpactor.yml",
            "composer.json",
            ".git",
        ],
        settingsSections: [],
        watchFiles: false,
        suggest: true,
        env: {},
        settings: null,
    },
    {
        id: "gopls",
        name: "gopls",
        group: "go",
        agentId: null,
        path: null,
        command: ["gopls"],
        languages: {
            go: "go",
            mod: "go.mod",
            work: "go.work",
        },
        rootMarkers: ["go.mod", "go.work"],
        settingsSections: ["gopls"],
        watchFiles: true,
        suggest: true,
        env: {},
        settings: null,
    },
];

/** Returns the premade built-in config for `id`, if one exists. */
export function premadeLanguageServer(id: string): LanguageServerConfig | null {
    return PREMADE_LANGUAGE_SERVERS.find((entry) => entry.id === id) ?? null;
}

/**
 * TEMPORARY MIGRATION: Converts pre-generic `languageServers` entries (`{ agentId, configRoot,
 * kind, suggest, command, env, settings }`) into the generic path-prefix-scoped format.
 * Can be removed once users have saved their state with the generic format.
 */
const legacyLanguageServerConfigSchema = z.object({
    agentId: z.string().min(1),
    configRoot: z.string().min(1),
    kind: z.enum(["typescript", "rust_analyzer"]),
    suggest: z.boolean().catch(true),
    command: z.array(z.string().min(1)).min(1).nullable().catch(null),
    env: z.record(z.string(), z.string()).catch({}),
    settings: languageServerSettingsSchema.nullable().catch(null),
});

/** Parses `languageServers`, migrating legacy entries and skipping malformed ones individually. */
const languageServerListSchema = z
    .array(z.unknown())
    .catch([])
    .transform((entries): LanguageServerConfig[] => {
        const result: LanguageServerConfig[] = [];

        for (const entry of entries) {
            const parsed = languageServerConfigSchema.safeParse(entry);

            if (parsed.success) {
                const { data } = parsed;

                // A customized premade saved before groups existed must not start to run
                // beside the servers it is an alternative to.
                result.push({
                    ...data,
                    group:
                        data.group === undefined
                            ? premadeLanguageServer(data.id)?.group
                            : data.group,
                });
                continue;
            }

            const legacy = legacyLanguageServerConfigSchema.safeParse(entry);

            if (legacy.success) {
                const premade = premadeLanguageServer(legacy.data.kind);

                if (premade !== null) {
                    result.push({
                        ...premade,
                        agentId: legacy.data.agentId,
                        path: normalizeScopePath(legacy.data.configRoot),
                        suggest: legacy.data.suggest,
                        command: legacy.data.command ?? premade.command,
                        env: legacy.data.env,
                        settings: legacy.data.settings,
                    });
                }
            }
        }

        return result;
    });

/** Whether two keys refer to the exact same saved configuration slot. */
export function isSameLanguageServerConfigKey(
    a: LanguageServerConfigKey,
    b: LanguageServerConfigKey,
): boolean {
    return (
        a.id === b.id &&
        a.agentId === b.agentId &&
        normalizeScopePath(a.path) === normalizeScopePath(b.path)
    );
}

/** Whether `filePath` falls under `scopePath` (strict directory prefix match). */
export function pathMatchesScope(
    filePath: string,
    scopePath: string | null,
): boolean {
    const normalized = normalizeScopePath(scopePath);

    if (normalized === null) {
        return true;
    }

    return filePath === normalized || filePath.startsWith(`${normalized}/`);
}

/**
 * Specificity rank of a config for `(agentId, filePath)`, or `-1` when it does not apply.
 * Deepest path prefix on that device > device-wide > account-wide > premade built-in (0).
 */
function scopeRank(
    config: LanguageServerConfig,
    target: { agentId: string; path: string },
    isPremade: boolean,
): number {
    if (isPremade) {
        return 0;
    }

    if (config.agentId === null) {
        return 1;
    }

    if (config.agentId !== target.agentId) {
        return -1;
    }

    const prefix = normalizeScopePath(config.path);

    if (prefix === null) {
        return 2;
    }

    if (!pathMatchesScope(target.path, prefix)) {
        return -1;
    }

    return 3 + prefix.length;
}

/**
 * Resolves all effective language server configs for `(agentId, filePath)`, one per `id`,
 * with the most specific matching scope winning (deepest path prefix -> device-wide ->
 * account-wide -> premade built-in). Returned sorted by specificity descending.
 */
export function effectiveLanguageServerConfigs(
    configs: readonly LanguageServerConfig[],
    agentId: string,
    filePath: string,
): LanguageServerConfig[] {
    const best = new Map<
        string,
        { config: LanguageServerConfig; rank: number }
    >();

    const target = { agentId, path: filePath };

    const consider = (config: LanguageServerConfig, isPremade: boolean) => {
        const rank = scopeRank(config, target, isPremade);

        if (rank < 0) {
            return;
        }

        const existing = best.get(config.id);

        if (existing === undefined || rank >= existing.rank) {
            best.set(config.id, { config, rank });
        }
    };

    for (const premade of PREMADE_LANGUAGE_SERVERS) {
        consider(premade, true);
    }

    for (const saved of configs) {
        consider(saved, false);
    }

    return [...best.values()]
        .sort((a, b) => b.rank - a.rank)
        .map((entry) => entry.config);
}

/** Effective language server configuration for a target, along with its saved source if any. */
export type ResolvedLanguageServerConfig = {
    effective: LanguageServerConfig | null;
    /** The exact saved entry that won, or null if the effective config is a premade default. */
    saved: LanguageServerConfig | null;
};

/** Resolves the effective config for one `id` at `(agentId, filePath)` and its saved source. */
export function resolveLanguageServerConfig(
    configs: readonly LanguageServerConfig[],
    target: { agentId: string; path: string; id: string },
): ResolvedLanguageServerConfig {
    const winning =
        effectiveLanguageServerConfigs(
            configs,
            target.agentId,
            target.path,
        ).find((config) => config.id === target.id) ?? null;

    if (winning === null) {
        return { effective: null, saved: null };
    }

    const saved =
        configs.find((entry) =>
            isSameLanguageServerConfigKey(entry, winning),
        ) ?? null;

    return { effective: winning, saved };
}

/** Compares two language server configs' behavior fields (ignoring scope). */
export function isSameLanguageServerDefinition(
    a: LanguageServerConfig,
    b: LanguageServerConfig,
): boolean {
    return (
        a.id === b.id &&
        a.name === b.name &&
        (a.group ?? null) === (b.group ?? null) &&
        a.suggest === b.suggest &&
        a.watchFiles === b.watchFiles &&
        JSON.stringify(a.command) === JSON.stringify(b.command) &&
        JSON.stringify(a.rootMarkers) === JSON.stringify(b.rootMarkers) &&
        JSON.stringify(a.settingsSections) ===
            JSON.stringify(b.settingsSections) &&
        JSON.stringify(sortedRecord(a.languages)) ===
            JSON.stringify(sortedRecord(b.languages)) &&
        JSON.stringify(sortedRecord(a.env)) ===
            JSON.stringify(sortedRecord(b.env)) &&
        JSON.stringify(a.settings) === JSON.stringify(b.settings)
    );
}

/** Returns a key-sorted shallow copy of a string record for stable equality checks. */
function sortedRecord(record: Record<string, string>): [string, string][] {
    return Object.entries(record).sort(([a], [b]) => a.localeCompare(b));
}

/**
 * Saves a full-snapshot configuration, optionally replacing `previousKey` when a saved entry
 * changed scope. An account-wide entry identical to its premade default needs no entry in
 * `state.json` and is removed instead.
 */
export function setLanguageServerConfig(
    configs: readonly LanguageServerConfig[],
    next: LanguageServerConfig,
    previousKey?: LanguageServerConfigKey,
): LanguageServerConfig[] {
    const normalized: LanguageServerConfig = {
        ...next,
        path: next.agentId === null ? null : normalizeScopePath(next.path),
    };

    const others = configs.filter(
        (config) =>
            !isSameLanguageServerConfigKey(config, normalized) &&
            (previousKey === undefined ||
                !isSameLanguageServerConfigKey(config, previousKey)),
    );

    const premade = premadeLanguageServer(normalized.id);

    if (
        premade !== null &&
        normalized.agentId === null &&
        normalized.path === null &&
        isSameLanguageServerDefinition(normalized, premade)
    ) {
        return others;
    }

    return [...others, normalized];
}

/** Deletes a saved configuration entry by its exact key. */
export function deleteLanguageServerConfig(
    configs: readonly LanguageServerConfig[],
    key: LanguageServerConfigKey,
): LanguageServerConfig[] {
    return configs.filter(
        (config) => !isSameLanguageServerConfigKey(config, key),
    );
}

/** Shortest auto-close delay, so a file is never closed while the user steps away briefly. */
export const MIN_AUTO_CLOSE_HOURS = 1;

/** Longest auto-close delay; anyone wanting more can turn auto-close off instead. */
export const MAX_AUTO_CLOSE_HOURS = 24 * 365;

/**
 * How stale an open file's `touchedAt` may get before a caret report refreshes it. Buffer
 * writes come with every debounced edit, so refreshing on each would turn typing into a
 * stream of settings writes; minutes are far finer than any auto-close delay.
 */
export const TOUCH_REFRESH_MS = 10 * 60 * 1000;

/** Known UI preferences; extra server keys are ignored until they have a schema. */
export const userStateSchema = z.object({
    showHiddenFiles: z.boolean().catch(true),
    theme: z.enum(["system", "dark", "light"]).catch("system"),
    bookmarks: z.array(bookmarkSchema).catch([]),
    openFiles: z.array(openFileSchema).catch([]),
    vimMode: z.boolean().catch(false),
    vimConfig: z.string().catch(""),
    autoCloseOpenFiles: z.boolean().catch(true),
    autoCloseOpenFilesAfterHours: z
        .number()
        .int()
        .min(MIN_AUTO_CLOSE_HOURS)
        .max(MAX_AUTO_CLOSE_HOURS)
        .catch(24),
    wrapEditorLines: z.boolean().catch(false),
    /**
     * Whether diffs start with an edited line as one row marking the changed words, instead
     * of separate removed and added rows. Each diff card can still switch its own file.
     */
    inlineDiffChanges: z.boolean().catch(false),
    recursiveSearchTimeoutSeconds: z.number().int().min(1).max(60).catch(5),
    recursiveSearchIncludeHidden: z.boolean().catch(false),
    recursiveSearchRespectGitignore: z.boolean().catch(true),
    deviceOrder: z.array(z.string()).catch([]),
    showOnlyConnectedDevices: z.boolean().catch(false),
    terminalTabs: terminalTabsSchema.catch({ order: [], active: null }),
    previewApprovals: z.array(previewApprovalSchema).catch([]),
    languageServers: languageServerListSchema,
});

export type UserState = z.infer<typeof userStateSchema>;

/**
 * Derived from the schema's `.catch()` fallbacks, so a default can only be declared in one place
 * and a new preference cannot be forgotten here.
 */
export const defaultUserState: UserState = userStateSchema.parse({});

/** Identifies one bookmarked path so the same file cannot be stored twice. */
export function getBookmarkKey(bookmark: Pick<Bookmark, "agentId" | "path">) {
    return `${bookmark.agentId}:${bookmark.path}`;
}

/** Whether an approval is still in force, so a lapsed one counts as never given. */
function isPreviewApprovalCurrent(approval: PreviewApproval, now: number) {
    return now - approval.approvedAt < PREVIEW_APPROVAL_TTL_MS;
}

/** Whether two approvals are about the same file and permission. */
function isSamePreviewApproval(
    a: PreviewApprovalTarget,
    b: PreviewApprovalTarget,
) {
    return a.agentId === b.agentId && a.path === b.path && a.kind === b.kind;
}

/** Whether the file's preview may currently use the permission. */
export function isPreviewApproved(
    approvals: PreviewApproval[],
    target: PreviewApprovalTarget,
    now = Date.now(),
) {
    return approvals.some(
        (approval) =>
            isSamePreviewApproval(approval, target) &&
            isPreviewApprovalCurrent(approval, now),
    );
}

/**
 * Gives or revokes an approval. Lapsed approvals are dropped in the same write, so the list
 * never holds more than the last week's approvals without a separate cleanup sweep.
 */
export function setPreviewApproval(
    approvals: PreviewApproval[],
    change: PreviewApprovalTarget & { approved: boolean },
    now = Date.now(),
): PreviewApproval[] {
    const kept = approvals.filter(
        (approval) =>
            !isSamePreviewApproval(approval, change) &&
            isPreviewApprovalCurrent(approval, now),
    );

    if (!change.approved) {
        return kept;
    }

    return [
        ...kept,
        {
            agentId: change.agentId,
            path: change.path,
            kind: change.kind,
            approvedAt: now,
        },
    ];
}

/** Lets menus and the agent list share one membership check. */
export function isPathBookmarked(
    bookmarks: Bookmark[],
    target: Pick<Bookmark, "agentId" | "path">,
) {
    const targetKey = getBookmarkKey(target);

    return bookmarks.some((bookmark) => getBookmarkKey(bookmark) === targetKey);
}

/**
 * Identifies one open file so the same path cannot be listed twice. It is also the key of
 * the file's editor buffer, which the server derives the same way from the open files list.
 */
export function getOpenFileKey(file: Pick<OpenFile, "agentId" | "path">) {
    return `${file.agentId}:${file.path}`;
}

/** Lets the editor button and the left menu share one membership check. */
export function isFileOpen(
    openFiles: OpenFile[],
    target: Pick<OpenFile, "agentId" | "path">,
) {
    const targetKey = getOpenFileKey(target);

    return openFiles.some((file) => getOpenFileKey(file) === targetKey);
}

/**
 * Appends a newly opened file so later files stay below earlier ones.
 * Opening a file that is already open keeps its place instead of jumping to the bottom.
 */
export function openFile(
    openFiles: OpenFile[],
    file: OpenFile,
    now = Date.now(),
) {
    if (isFileOpen(openFiles, file)) {
        return openFiles;
    }

    return [...openFiles, { ...file, touchedAt: now }];
}

/**
 * Opens a file without going to it, from a diff or search result. With a line, the file is
 * also asked to show that line the next time it is shown; an already open file keeps its
 * place in the list and only gets the new line, since the user asked to look there now. The
 * shown caret line moves along at once, so the menu confirms the click before any visit.
 */
export function openFileAtLine(
    openFiles: OpenFile[],
    file: OpenFile,
    reveal: OpenFileReveal | undefined,
) {
    const now = Date.now();

    if (reveal === undefined) {
        return openFile(openFiles, file, now);
    }

    if (!isFileOpen(openFiles, file)) {
        return [
            ...openFiles,
            { ...file, reveal, line: reveal.line, touchedAt: now },
        ];
    }

    const targetKey = getOpenFileKey(file);

    return openFiles.map((entry) =>
        getOpenFileKey(entry) === targetKey
            ? { ...entry, reveal, line: reveal.line, touchedAt: now }
            : entry,
    );
}

/**
 * Records where an open file's caret is and whether it has unsaved edits, as its buffer is
 * written, and that the file was touched, since a buffer is only written when the user edits
 * or scrolls it. An unchanged line and unsaved state with a recent touch keeps the same list,
 * so moving within a line or retyping it sends no settings write. While a line request the
 * buffer has not applied is pending, the caret has not gone there yet, so the requested line
 * stays listed and only the unsaved state follows the buffer.
 */
export function setOpenFileLine(
    openFiles: OpenFile[],
    caret: CaretReport,
    now = Date.now(),
) {
    const target = openFiles.find((file) => getOpenFileKey(file) === caret.key);

    if (target === undefined) {
        return openFiles;
    }

    const isDirtyUnchanged = (target.dirty === true) === caret.dirty;

    if (
        target.reveal !== undefined &&
        target.reveal.id !== caret.appliedReveal
    ) {
        return isDirtyUnchanged
            ? openFiles
            : openFiles.map((file) =>
                  file === target ? { ...file, dirty: caret.dirty } : file,
              );
    }

    const isTouchFresh =
        target.touchedAt !== undefined &&
        now - target.touchedAt < TOUCH_REFRESH_MS;

    if (target.line === caret.line && isDirtyUnchanged && isTouchFresh) {
        return openFiles;
    }

    return openFiles.map((file) =>
        file === target
            ? { ...file, line: caret.line, dirty: caret.dirty, touchedAt: now }
            : file,
    );
}

/**
 * Marks open files as touched now, when one is shown or left. Unknown keys are ignored, so a
 * file closed meanwhile is not brought back, and an untouched list keeps its identity.
 */
export function touchOpenFiles(
    openFiles: OpenFile[],
    keys: ReadonlySet<string>,
    now = Date.now(),
) {
    if (!openFiles.some((file) => keys.has(getOpenFileKey(file)))) {
        return openFiles;
    }

    return openFiles.map((file) =>
        keys.has(getOpenFileKey(file)) ? { ...file, touchedAt: now } : file,
    );
}

/**
 * The open files untouched for longer than the user's auto-close delay, which the sweep
 * closes unless they have unsaved changes or are on screen. Files without a touch time are
 * not stale: the sweep stamps them first, so they get the full delay from then on.
 */
export function getStaleOpenFiles(
    userState: Pick<
        UserState,
        "openFiles" | "autoCloseOpenFiles" | "autoCloseOpenFilesAfterHours"
    >,
    now = Date.now(),
): OpenFile[] {
    if (!userState.autoCloseOpenFiles) {
        return [];
    }

    const maxAgeMs = userState.autoCloseOpenFilesAfterHours * 60 * 60 * 1000;

    return userState.openFiles.filter(
        (file) =>
            file.touchedAt !== undefined && now - file.touchedAt > maxAgeMs,
    );
}

/** Gives files opened before touch times were recorded one now, so their delay can start. */
export function stampUntouchedOpenFiles(
    openFiles: OpenFile[],
    now = Date.now(),
) {
    if (openFiles.every((file) => file.touchedAt !== undefined)) {
        return openFiles;
    }

    return openFiles.map((file) =>
        file.touchedAt === undefined ? { ...file, touchedAt: now } : file,
    );
}

/** Drops one open file without reordering the files that remain. */
export function closeFile(
    openFiles: OpenFile[],
    target: Pick<OpenFile, "agentId" | "path">,
) {
    const targetKey = getOpenFileKey(target);

    return openFiles.filter((file) => getOpenFileKey(file) !== targetKey);
}

/** Shares open file order between the sidebar and the menu drawer over the editor. */
export function reorderOpenFiles(openFiles: OpenFile[], move: ItemMove) {
    return moveKeyedItems(openFiles, getOpenFileKey, move);
}

/**
 * Reorders one device's bookmarks inside the global list.
 * Other devices keep their slots so a local drag cannot transfer ownership.
 */
export function reorderBookmarks(
    bookmarks: Bookmark[],
    agentId: string,
    move: ItemMove,
) {
    return moveKeyedSubsequence(
        bookmarks,
        {
            keyOf: getBookmarkKey,
            inScope: (bookmark) => bookmark.agentId === agentId,
        },
        move,
    );
}

/** Drops repeated saved ids so the first remembered placement wins. */
function dedupeIds(ids: string[]) {
    const seen = new Set<string>();
    const ordered: string[] = [];

    for (const id of ids) {
        if (seen.has(id)) {
            continue;
        }

        seen.add(id);
        ordered.push(id);
    }

    return ordered;
}

/**
 * Shows saved devices first, then inventory devices that have no saved slot.
 * Unavailable ids stay out of the render list without being forgotten by a later move.
 */
export function resolveDeviceOrder(savedIds: string[], inventoryIds: string[]) {
    const seen = new Set<string>();
    const ordered: string[] = [];

    for (const id of dedupeIds(savedIds)) {
        seen.add(id);

        if (inventoryIds.includes(id)) {
            ordered.push(id);
        }
    }

    for (const id of inventoryIds) {
        if (seen.has(id)) {
            continue;
        }

        seen.add(id);
        ordered.push(id);
    }

    return ordered;
}

/**
 * Records a visible device move without normalizing a cancelled gesture.
 * Unavailable ids stay in their saved slots so a returning device keeps its place.
 */
export function commitDeviceOrder(
    savedIds: string[],
    inventoryIds: string[],
    move: ItemMove,
) {
    if (
        !inventoryIds.includes(move.activeId) ||
        !inventoryIds.includes(move.overId)
    ) {
        return savedIds;
    }

    const complete = dedupeIds(savedIds);

    for (const id of inventoryIds) {
        if (!complete.includes(id)) {
            complete.push(id);
        }
    }

    const inventory = new Set(inventoryIds);

    const next = moveKeyedSubsequence(
        complete,
        {
            keyOf: (id) => id,
            inScope: (id) => inventory.has(id),
        },
        move,
    );

    if (next === complete) {
        return savedIds;
    }

    return next;
}

/** Bookmarking is a toggle so the same menu item can add or remove. */
export function toggleBookmark(bookmarks: Bookmark[], bookmark: Bookmark) {
    if (isPathBookmarked(bookmarks, bookmark)) {
        const targetKey = getBookmarkKey(bookmark);

        return bookmarks.filter((entry) => getBookmarkKey(entry) !== targetKey);
    }

    return [...bookmarks, bookmark];
}

type UserStateUpdater = (prev: UserState) => UserState;

/**
 * What a settings write needs: the API to send it, the query cache it reads the latest value
 * from, and the jotai store to report a failure in. Writes also run outside React, so they
 * cannot reach these through hooks.
 */
type UserStateWriter = {
    api: ApiClient;
    queryClient: QueryClient;
    store: ReturnType<typeof createStore>;
};

let persistPending = 0;

let persistChain: Promise<void> = Promise.resolve();

/**
 * The last failed settings write, so the shell can show a non-blocking toast. Writes run
 * outside React, which is why the writers are handed the application's jotai store.
 */
export const userStatePersistErrorAtom = atom<string | null>(null);

/** Lets window-focus refetch wait until an in-flight write has reached disk. */
export function isUserStatePersistPending() {
    return persistPending > 0;
}

/**
 * Resolves once every queued settings write has finished, including writes queued while
 * waiting, so a fresh read afterwards cannot replace a change that has not been saved yet.
 */
export async function waitForUserStatePersist() {
    while (persistPending > 0) {
        await persistChain;
    }
}

function persistErrorMessage(cause: unknown) {
    return getErrorMessage(cause, "Could not save settings");
}

/** Serializes writes so rapid updates converge on the last visible cache value. */
function persistLatestUserState(writer: UserStateWriter) {
    persistPending += 1;

    const run = persistChain.then(async () => {
        const state =
            writer.queryClient.getQueryData<UserState>(queryKeys.userState()) ??
            defaultUserState;

        try {
            await writer.api.updateUserState({ state });
            writer.store.set(userStatePersistErrorAtom, null);
        } catch (cause) {
            writer.store.set(
                userStatePersistErrorAtom,
                persistErrorMessage(cause),
            );
        }
    });

    persistChain = run.catch(() => undefined);
    void run.finally(() => {
        persistPending -= 1;
    });
}

/** Shares validated preferences between the root loader and interactive updates. */
export function userStateQueryOptions(api: ApiClient) {
    return queryOptions({
        queryKey: queryKeys.userState(),
        queryFn: async () => {
            const response = await api.getUserState();
            const parsed = userStateSchema.safeParse(response.state);

            if (!parsed.success) {
                return defaultUserState;
            }

            return parsed.data;
        },
        staleTime: Number.POSITIVE_INFINITY,
        refetchOnWindowFocus: () =>
            isUserStatePersistPending() ? false : "always",
    });
}

function nextUserState(
    current: UserState,
    update: UserState | UserStateUpdater,
) {
    if (update instanceof Function) {
        return update(current);
    }

    return update;
}

/**
 * Paints a change at once and writes it in the background. Code outside React, such as the
 * editor workspace recording caret lines, updates the settings through this too, so its
 * writes are serialized with the ones made from components.
 */
export function updateUserState(
    writer: UserStateWriter,
    update: UserState | UserStateUpdater,
) {
    const current =
        writer.queryClient.getQueryData<UserState>(queryKeys.userState()) ??
        defaultUserState;

    const next = nextUserState(current, update);

    if (next === current) {
        return;
    }

    writer.queryClient.setQueryData(queryKeys.userState(), next);
    persistLatestUserState(writer);
}

/**
 * Mirrors useState so toggles paint immediately while the server write stays in the background.
 */
export function useUserState(): [
    UserState,
    (update: UserState | UserStateUpdater) => void,
] {
    const { api } = rootRouteApi.useRouteContext();
    const queryClient = useQueryClient();
    const store = useStore();
    const { data } = useQuery(userStateQueryOptions(api));
    const userState = data ?? defaultUserState;

    const setUserState = React.useCallback(
        (update: UserState | UserStateUpdater) =>
            updateUserState({ api, queryClient, store }, update),
        [api, queryClient, store],
    );

    return [userState, setUserState];
}

/**
 * Reads and changes whether one file's preview may use a permission, like `useState`, so a
 * preview's toggle paints at once while the approval is saved in the background.
 */
export function usePreviewApproval(
    target: PreviewApprovalTarget,
): [boolean, (approved: boolean) => void] {
    const [userState, setUserState] = useUserState();
    const { agentId, path, kind } = target;

    const approved = isPreviewApproved(userState.previewApprovals, {
        agentId,
        path,
        kind,
    });

    const setApproved = React.useCallback(
        (next: boolean) =>
            setUserState((state) => ({
                ...state,
                previewApprovals: setPreviewApproval(state.previewApprovals, {
                    agentId,
                    path,
                    kind,
                    approved: next,
                }),
            })),
        [setUserState, agentId, path, kind],
    );

    return [approved, setApproved];
}

/**
 * Finds, for open files that share a name, the fewest parent directories that tell them
 * apart, so the open files list does not show several identical `SKILL.md` rows. Files with
 * a unique name get no entry. The same path on two devices cannot be told apart by its
 * directories, so those copies are left to the device name the row already shows.
 */
export function getOpenFileParentLabels(
    openFiles: readonly OpenFile[],
): Map<string, string> {
    const labels = new Map<string, string>();
    const pathsByName = new Map<string, Set<string>>();

    for (const file of openFiles) {
        const paths = pathsByName.get(file.name) ?? new Set<string>();
        paths.add(file.path);
        pathsByName.set(file.name, paths);
    }

    for (const file of openFiles) {
        const others = [...(pathsByName.get(file.name) ?? [])].flatMap(
            (path) => (path === file.path ? [] : [getParentSegments(path)]),
        );

        if (others.length === 0) {
            continue;
        }

        const parents = getParentSegments(file.path);

        // Grows the shown suffix of parents until no other path ends with the same one.
        for (let count = 1; count <= parents.length; count += 1) {
            const suffix = parents.slice(-count);

            const isShared = others.some(
                (other) =>
                    other.length >= count &&
                    other
                        .slice(-count)
                        .every((segment, index) => segment === suffix[index]),
            );

            if (!isShared || count === parents.length) {
                labels.set(getOpenFileKey(file), suffix.join("/"));
                break;
            }
        }
    }

    return labels;
}

/** Splits a path into its directory names, without the file name or empty segments. */
function getParentSegments(path: string): string[] {
    return path
        .split("/")
        .filter((segment) => segment !== "")
        .slice(0, -1);
}
