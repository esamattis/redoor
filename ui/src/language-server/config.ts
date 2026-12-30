import type { StartLanguageServerRequest } from "#bindings/StartLanguageServerRequest";
import { languageServerSettingsSchema } from "#ui/user-state";
import type { LanguageServerConfig } from "#ui/user-state";

/** The parts of a configuration that are typed as text. */
export type LanguageServerConfigText = {
    command: string;
    env: string;
    settings: string;
};

/** What each text field turned into, or why it cannot be saved. */
export type ParsedLanguageServerConfig =
    | {
          ok: true;
          value: Pick<LanguageServerConfig, "command" | "env" | "settings">;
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
 * Blank lines are dropped, and a command without any line means the one redoor finds.
 */
function parseCommand(text: string): string[] | null {
    const command = lines(text)
        .map((line) => line.trim())
        .filter((line) => line !== "");

    return command.length === 0 ? null : command;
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
    const env = parseEnv(text.env);
    const settings = parseSettings(text.settings);

    if (env.error !== undefined || settings.error !== undefined) {
        return {
            ok: false,
            errors: { env: env.error, settings: settings.error },
        };
    }

    return {
        ok: true,
        value: {
            command: parseCommand(text.command),
            env: env.value,
            settings: settings.value,
        },
    };
}

/** Shows a saved configuration the way the dialog's text fields read it back. */
export function languageServerConfigText(
    config: Pick<LanguageServerConfig, "command" | "env" | "settings">,
): LanguageServerConfigText {
    return {
        command: (config.command ?? []).join(`
`),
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

/** Builds the start request; the configuration travels with it, since the agent has none. */
export function startRequest(
    config: LanguageServerConfig,
    projectRoot: string,
): StartLanguageServerRequest {
    return {
        kind: config.kind,
        project_root: projectRoot,
        command: config.command,
        env: config.env,
        settings: config.settings,
    };
}
