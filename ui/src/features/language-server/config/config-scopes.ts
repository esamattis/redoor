import type { LanguageServerInfo } from "#bindings/LanguageServerInfo";
import type { LanguageServerConfig } from "#ui/state/language-server-schema.ts";
import {
    normalizeScopePath,
    PREMADE_LANGUAGE_SERVERS,
    premadeLanguageServer,
} from "#ui/state/language-server-schema.ts";

/** Uniquely identifies one saved configuration slot in `state.json`. */
export type LanguageServerConfigKey = Pick<
    LanguageServerConfig,
    "id" | "agentId" | "path"
>;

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

/**
 * Resolves the config a listed run belongs to. Its scope may lie below the project root, as
 * for one package of a workspace, where the root alone would find a broader config or none.
 */
export function resolveServerConfig(
    configs: readonly LanguageServerConfig[],
    agentId: string,
    server: Pick<
        LanguageServerInfo,
        "config_id" | "config_path" | "project_root"
    >,
): ResolvedLanguageServerConfig {
    const { config_path: scope, project_root: root } = server;

    return resolveLanguageServerConfig(configs, {
        agentId,
        // A wider scope must not hide a config that was added for the project itself since.
        path: scope !== null && pathMatchesScope(scope, root) ? scope : root,
        id: server.config_id,
    });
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

/**
 * Whether `config` is a built-in default that applies to its scope anyway, so that saving it
 * would change nothing. An override of a wider scope makes the default worth saving.
 */
export function isBuiltinInEffect(
    configs: readonly LanguageServerConfig[],
    config: LanguageServerConfig,
): boolean {
    const premade = premadeLanguageServer(config.id);

    return (
        premade !== null &&
        isSameLanguageServerDefinition(config, premade) &&
        resolveLanguageServerConfig(configs, {
            agentId: config.agentId ?? "",
            path: config.path ?? "/",
            id: config.id,
        }).saved === null
    );
}

/**
 * Whether saving `next` in place of the entry `savedKey` would replace yet another entry,
 * whose command, environment and settings the user would lose without having seen them.
 */
export function isScopeTaken(
    configs: readonly LanguageServerConfig[],
    next: LanguageServerConfigKey,
    savedKey: LanguageServerConfigKey | null,
): boolean {
    return configs.some(
        (config) =>
            isSameLanguageServerConfigKey(config, next) &&
            (savedKey === null ||
                !isSameLanguageServerConfigKey(config, savedKey)),
    );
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
