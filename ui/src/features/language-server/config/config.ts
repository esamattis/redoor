import type { LanguageServerDiscoverySpec } from "#bindings/LanguageServerDiscoverySpec";
import type { LanguageServerTimeouts } from "#bindings/LanguageServerTimeouts";
import type { StartLanguageServerRequest } from "#bindings/StartLanguageServerRequest";
import { languageServerSettingsSchema } from "#ui/state/language-server-schema.ts";
import type { LanguageServerConfig } from "#ui/state/language-server-schema.ts";
import type { UserState } from "#ui/state/user-state.ts";

/** The parts of a configuration that are typed as text in the dialog. */
export type LanguageServerConfigText = {
    name: string;
    group: string;
    command: string;
    languages: string;
    rootMarkers: string;
    settingsSections: string;
    env: string;
    settings: string;
};

/** What each text field turned into, or why it cannot be saved. */
export type ParsedLanguageServerConfig =
    | {
          ok: true;
          value: Pick<
              LanguageServerConfig,
              | "name"
              | "group"
              | "command"
              | "languages"
              | "rootMarkers"
              | "settingsSections"
              | "env"
              | "settings"
          >;
      }
    | {
          ok: false;
          errors: Partial<Record<keyof LanguageServerConfigText, string>>;
      };

/** Splits text into lines without treating a Windows line end as part of the value. */
function lines(text: string): string[] {
    return text.split(/\r?\n/);
}

/**
 * Reads one argument per line, so arguments may contain spaces without any quoting rules.
 * Blank lines are dropped; at least the program name is required.
 */
function parseCommand(
    text: string,
): { value: string[]; error?: undefined } | { error: string } {
    const command = lines(text)
        .map((line) => line.trim())
        .filter((line) => line !== "");

    if (command.length === 0) {
        return { error: "Command is required" };
    }

    return { value: command };
}

/** Reads `ext=languageId` lines; leading dots on extensions are stripped and lowercased. */
function parseLanguages(
    text: string,
): { value: Record<string, string>; error?: undefined } | { error: string } {
    const languages = new Map<string, string>();

    for (const line of lines(text)) {
        const trimmed = line.trim();

        if (trimmed === "") {
            continue;
        }

        const separator = trimmed.indexOf("=");

        if (separator <= 0) {
            return {
                error: `"${trimmed}" must be in the form extension=languageId (e.g. go=go)`,
            };
        }

        const ext = trimmed
            .slice(0, separator)
            .trim()
            .replace(/^\.+/, "")
            .toLowerCase();

        const languageId = trimmed.slice(separator + 1).trim();

        if (ext === "" || /[\s/]/.test(ext) || languageId === "") {
            return {
                error: `"${trimmed}" must be in the form extension=languageId (e.g. go=go)`,
            };
        }

        if (languages.has(ext)) {
            return { error: `Extension "${ext}" is listed more than once` };
        }

        languages.set(ext, languageId);
    }

    if (languages.size === 0) {
        return {
            error: "At least one extension=languageId mapping is required",
        };
    }

    return { value: Object.fromEntries(languages) };
}

/** Reads one root marker path per line; empty means run at the scope directory. */
function parseRootMarkers(text: string): string[] {
    return [
        ...new Set(
            lines(text)
                .map((line) => line.trim())
                .filter((line) => line !== ""),
        ),
    ];
}

/** Reads comma- or newline-separated settings section names. */
function parseSettingsSections(text: string): string[] {
    return [
        ...new Set(
            text
                .split(/[\r\n,]+/)
                .map((part) => part.trim())
                .filter((part) => part !== ""),
        ),
    ];
}

/** Reads `NAME=value` lines; values keep their spaces and further equals signs. */
function parseEnv(
    text: string,
): { value: Record<string, string>; error?: undefined } | { error: string } {
    const env = new Map<string, string>();

    for (const line of lines(text)) {
        if (line.trim() === "") {
            continue;
        }

        const separator = line.indexOf("=");
        const name = line.slice(0, Math.max(separator, 0)).trim();

        if (!/^[^\s=]+$/.test(name)) {
            return { error: `"${line.trim()}" is not in the form NAME=value` };
        }

        if (env.has(name)) {
            return { error: `${name} is set more than once` };
        }

        env.set(name, line.slice(separator + 1));
    }

    return { value: Object.fromEntries(env) };
}

/** Reads the settings JSON; an empty field means the server's defaults. */
function parseSettings(
    text: string,
):
    | { value: LanguageServerConfig["settings"]; error?: undefined }
    | { error: string } {
    if (text.trim() === "") {
        return { value: null };
    }

    let value: unknown;

    try {
        value = JSON.parse(text);
    } catch (error) {
        return {
            error: `Not valid JSON: ${error instanceof Error ? error.message : "unreadable"}`,
        };
    }

    const settings = languageServerSettingsSchema.safeParse(value);

    return settings.success
        ? { value: settings.data }
        : { error: 'Settings must be a JSON object, such as { "key": true }' };
}

/** Validates the dialog's text fields together, so every mistake is shown at once. */
export function parseLanguageServerConfig(
    text: LanguageServerConfigText,
): ParsedLanguageServerConfig {
    const name = text.name.trim();
    const nameError = name === "" ? "Name is required" : undefined;
    const command = parseCommand(text.command);
    const languages = parseLanguages(text.languages);
    const env = parseEnv(text.env);
    const settings = parseSettings(text.settings);

    if (
        nameError !== undefined ||
        command.error !== undefined ||
        languages.error !== undefined ||
        env.error !== undefined ||
        settings.error !== undefined
    ) {
        return {
            ok: false,
            errors: {
                name: nameError,
                command: command.error,
                languages: languages.error,
                env: env.error,
                settings: settings.error,
            },
        };
    }

    return {
        ok: true,
        value: {
            name,
            group: text.group.trim() || null,
            command: command.value,
            languages: languages.value,
            rootMarkers: parseRootMarkers(text.rootMarkers),
            settingsSections: parseSettingsSections(text.settingsSections),
            env: env.value,
            settings: settings.value,
        },
    };
}

/** Shows a configuration the way the dialog's text fields read it back. */
export function languageServerConfigText(
    config: Pick<
        LanguageServerConfig,
        | "name"
        | "group"
        | "command"
        | "languages"
        | "rootMarkers"
        | "settingsSections"
        | "env"
        | "settings"
    >,
): LanguageServerConfigText {
    return {
        name: config.name,
        group: config.group ?? "",
        command: config.command.join(`
`),
        languages: Object.entries(config.languages).map(
            ([ext, id]) => `${ext}=${id}`,
        ).join(`
`),
        rootMarkers: config.rootMarkers.join(`
`),
        settingsSections: config.settingsSections.join(", "),
        env: Object.entries(config.env).map(
            ([name, value]) => `${name}=${value}`,
        ).join(`
`),
        settings:
            config.settings === null
                ? ""
                : JSON.stringify(config.settings, null, 2),
    };
}

/** Derives a stable slug id for a newly created custom language server. */
export function slugifyServerId(
    name: string,
    existingIds: ReadonlySet<string>,
): string {
    const base =
        name
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "_")
            .replace(/^_+|_+$/g, "") || "custom";

    if (!existingIds.has(base)) {
        return base;
    }

    for (let suffix = 2; ; suffix += 1) {
        const candidate = `${base}_${String(suffix)}`;

        if (!existingIds.has(candidate)) {
            return candidate;
        }
    }
}

/**
 * Returns the parent directories of an absolute path, nearest first (excluding `"/"`), so the
 * scope picker can offer one-click widening to e.g. `/home/code/redoor-worktrees`.
 */
export function parentDirectories(path: string): string[] {
    const parts = path.replace(/\/+$/, "").split("/").filter(Boolean);
    const parents: string[] = [];

    for (let length = parts.length - 1; length >= 1; length -= 1) {
        parents.push(`/${parts.slice(0, length).join("/")}`);
    }

    return parents;
}

/** Returns the parent directory of a file path, or `"/"` for top-level files. */
export function directoryOfFile(filePath: string): string {
    const index = filePath.lastIndexOf("/");

    return index <= 0 ? "/" : filePath.slice(0, index);
}

/** Builds a discovery spec sent to the agent for one effective config. */
export function discoverySpec(
    config: LanguageServerConfig,
): LanguageServerDiscoverySpec {
    return {
        id: config.id,
        name: config.name,
        group: config.group ?? null,
        command: config.command,
        root_markers: config.rootMarkers,
        scope_path: config.path,
        path: config.env.PATH ?? null,
    };
}

/** The user's limits in the form the agent takes them. */
export function languageServerTimeouts(
    userState: Pick<
        UserState,
        "languageServerIdleMinutes" | "languageServerDetachedMinutes"
    >,
): LanguageServerTimeouts {
    return {
        idle_minutes: userState.languageServerIdleMinutes,
        detached_minutes: userState.languageServerDetachedMinutes,
    };
}

/** Builds the start request; the configuration travels with it, since the agent has none. */
export function startRequest(
    config: LanguageServerConfig,
    projectRoot: string,
    timeouts: LanguageServerTimeouts,
): StartLanguageServerRequest {
    const watchExtensions = config.watchFiles
        ? [
              ...new Set([
                  ...Object.keys(config.languages),
                  ...(config.id === "typescript" ? ["json"] : []),
              ]),
          ]
        : [];

    return {
        config_id: config.id,
        name: config.name,
        config_path: config.path,
        project_root: projectRoot,
        command: config.command,
        env: config.env,
        settings: config.settings,
        settings_sections: config.settingsSections,
        watch_files: config.watchFiles,
        watch_extensions: watchExtensions,
        timeouts,
        stops: [],
    };
}
