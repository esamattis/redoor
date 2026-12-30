import { z } from "zod";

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
export const languageServerListSchema = z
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
