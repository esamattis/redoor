import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";

import type { Agent } from "#ui/api/api-client.ts";
import { browserRoute } from "#ui/state/browser-route.ts";
import { Button } from "#ui/components/button.tsx";
import { Checkbox } from "#ui/components/checkbox.tsx";
import { Dialog } from "#ui/components/dialog.tsx";
import { DialogActions } from "#ui/components/dialog-actions.tsx";
import { InputControl } from "#ui/components/input-control.tsx";
import { Select } from "#ui/components/select.tsx";
import { TextareaControl } from "#ui/components/textarea-control.tsx";
import {
    languageServerConfigText,
    parentDirectories,
    parseLanguageServerConfig,
    slugifyServerId,
} from "./config.ts";
import type { LanguageServerConfigText } from "./config.ts";
import { serverInfoQueryOptions } from "#ui/features/server/server-queries.ts";
import { useAgents } from "#ui/features/agents/use-agents.ts";
import {
    deleteLanguageServerConfig,
    isSameLanguageServerDefinition,
    isScopeTaken,
    setLanguageServerConfig,
} from "./config-scopes.ts";
import {
    normalizeScopePath,
    PREMADE_LANGUAGE_SERVERS,
    premadeLanguageServer,
} from "#ui/state/language-server-schema.ts";
import { useUserState } from "#ui/state/user-state.ts";
import type { LanguageServerConfig } from "#ui/state/language-server-schema.ts";
import type { LanguageServerConfigKey } from "./config-scopes.ts";

const rootRouteApi = getRouteApi("__root__");

type ScopeKind = "directory" | "device" | "account";

/** Narrows a select option value to a valid `ScopeKind`. */
function parseScopeKind(value: string): ScopeKind {
    if (value === "directory" || value === "device") {
        return value;
    }

    return "account";
}

/**
 * Names the file on the redoor server that holds these settings. It links to the file when a
 * connected device runs on the server's own machine, which only a managed local one is known
 * to do; otherwise the path is all that can be shown, since no device can open it.
 */
function SettingsFile(props: { onOpen: () => void }) {
    const { api } = rootRouteApi.useRouteContext();
    const path = useQuery(serverInfoQueryOptions(api)).data?.user_state_path;

    const serverDevice = useAgents().find(
        (agent) =>
            agent.managed &&
            agent.sshTarget === null &&
            agent.status === "connected",
    );

    if (path === undefined) {
        return null;
    }

    return (
        <p className="text-xs wrap-anywhere text-slate-500">
            Stored on the redoor server in{" "}
            {serverDevice === undefined ? (
                <span className="font-mono">{path}</span>
            ) : (
                <Link
                    {...browserRoute(serverDevice, path)}
                    className="font-mono text-blue-400 hover:underline"
                    onClick={(event) => {
                        // A new tab leaves this one, and what was typed here, as it is.
                        if (
                            !event.metaKey &&
                            !event.ctrlKey &&
                            !event.shiftKey
                        ) {
                            props.onOpen();
                        }
                    }}
                >
                    {path}
                </Link>
            )}
        </p>
    );
}

/** One labelled multiline text field of the dialog, with its explanation and validation error. */
function ConfigField(props: {
    label: string;
    description: string;
    placeholder: string;
    rows: number;
    value: string;
    error: string | undefined;
    onChange: (value: string) => void;
}) {
    const id = React.useId();

    return (
        <div>
            <label htmlFor={id} className="text-sm font-medium text-slate-300">
                {props.label}
            </label>
            <TextareaControl
                id={id}
                value={props.value}
                rows={props.rows}
                placeholder={props.placeholder}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                autoComplete="off"
                aria-describedby={`${id}-help`}
                aria-invalid={props.error !== undefined}
                onChange={(event) => props.onChange(event.target.value)}
                className="mt-1.5 w-full font-mono text-sm placeholder:text-slate-600"
            />
            <p id={`${id}-help`} className="mt-1 text-xs text-slate-500">
                {props.description}
            </p>
            {props.error === undefined ? null : (
                <p role="alert" className="mt-1 text-sm text-red-300">
                    {props.error}
                </p>
            )}
        </div>
    );
}

/** One labelled single-line input field of the dialog. */
function ConfigInputField(props: {
    label: string;
    description: string;
    placeholder: string;
    value: string;
    error?: string | undefined;
    mono?: boolean;
    onChange: (value: string) => void;
}) {
    const id = React.useId();

    return (
        <div>
            <label htmlFor={id} className="text-sm font-medium text-slate-300">
                {props.label}
            </label>
            <InputControl
                id={id}
                value={props.value}
                placeholder={props.placeholder}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                autoComplete="off"
                aria-describedby={`${id}-help`}
                aria-invalid={props.error !== undefined}
                onChange={(event) => props.onChange(event.target.value)}
                className={
                    props.mono
                        ? "mt-1.5 w-full font-mono text-sm placeholder:text-slate-600"
                        : "mt-1.5 w-full text-sm placeholder:text-slate-600"
                }
            />
            <p id={`${id}-help`} className="mt-1 text-xs text-slate-500">
                {props.description}
            </p>
            {props.error === undefined ? null : (
                <p role="alert" className="mt-1 text-sm text-red-300">
                    {props.error}
                </p>
            )}
        </div>
    );
}

/** Scope picker: directory prefix (with parent widening chips), device-wide, or account-wide. */
function ScopeFieldset(props: {
    agents: readonly Agent[];
    scopeKind: ScopeKind;
    scopeAgentId: string;
    scopePath: string;
    error: string | undefined;
    onScopeKindChange: (kind: ScopeKind) => void;
    onScopeAgentIdChange: (agentId: string) => void;
    onScopePathChange: (path: string) => void;
}) {
    const scopeKindId = React.useId();
    const scopeDeviceId = React.useId();
    const scopePathId = React.useId();

    const parents = React.useMemo(
        () =>
            props.scopePath.startsWith("/")
                ? parentDirectories(props.scopePath)
                : [],
        [props.scopePath],
    );

    const selectedAgentName =
        props.agents.find((agent) => agent.id === props.scopeAgentId)?.name ??
        props.scopeAgentId;

    return (
        <fieldset className="flex flex-col gap-2 rounded-lg border border-slate-800 bg-slate-900/40 p-3">
            <legend className="px-1 text-xs font-semibold uppercase tracking-wide text-slate-400">
                Scope
            </legend>
            <div className="flex flex-col gap-2 @xl:flex-row @xl:items-center">
                <label
                    htmlFor={scopeKindId}
                    className="text-sm text-slate-300 @xl:w-28"
                >
                    Applies to
                </label>
                <Select
                    id={scopeKindId}
                    value={props.scopeKind}
                    containerClassName="flex-1"
                    onChange={(event) =>
                        props.onScopeKindChange(
                            parseScopeKind(event.target.value),
                        )
                    }
                >
                    {props.agents.length > 0 || props.scopeAgentId !== "" ? (
                        <>
                            <option value="directory">Directory prefix</option>
                            <option value="device">Entire device</option>
                        </>
                    ) : null}
                    <option value="account">Account-wide (all devices)</option>
                </Select>
            </div>
            {props.scopeKind !== "account" && props.agents.length > 1 ? (
                <div className="flex flex-col gap-2 @xl:flex-row @xl:items-center">
                    <label
                        htmlFor={scopeDeviceId}
                        className="text-sm text-slate-300 @xl:w-28"
                    >
                        Device
                    </label>
                    <Select
                        id={scopeDeviceId}
                        value={props.scopeAgentId}
                        containerClassName="flex-1"
                        onChange={(event) =>
                            props.onScopeAgentIdChange(event.target.value)
                        }
                    >
                        {props.agents.map((agent) => (
                            <option key={agent.id} value={agent.id}>
                                {agent.name}
                            </option>
                        ))}
                    </Select>
                </div>
            ) : props.scopeKind !== "account" && selectedAgentName !== "" ? (
                <p className="text-xs text-slate-500">
                    Device:{" "}
                    <span className="text-slate-300">{selectedAgentName}</span>
                </p>
            ) : null}
            {props.scopeKind === "directory" ? (
                <div className="flex flex-col gap-1.5">
                    <label
                        htmlFor={scopePathId}
                        className="text-xs text-slate-400"
                    >
                        Path prefix
                    </label>
                    <InputControl
                        id={scopePathId}
                        value={props.scopePath}
                        placeholder="/home/code/redoor-worktrees"
                        spellCheck={false}
                        autoCapitalize="off"
                        autoCorrect="off"
                        autoComplete="off"
                        aria-invalid={props.error !== undefined}
                        className="w-full font-mono text-sm placeholder:text-slate-600"
                        onChange={(event) =>
                            props.onScopePathChange(event.target.value)
                        }
                    />
                    {parents.length > 0 ? (
                        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                            <span className="text-xs text-slate-500">
                                Widen to:
                            </span>
                            {parents.slice(0, 3).map((parent) => (
                                <Button
                                    key={parent}
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    className="h-auto px-2 py-0.5 font-mono text-xs"
                                    onClick={() =>
                                        props.onScopePathChange(parent)
                                    }
                                >
                                    {parent}
                                </Button>
                            ))}
                        </div>
                    ) : null}
                </div>
            ) : null}
            {props.error === undefined ? null : (
                <p role="alert" className="text-sm text-red-300">
                    {props.error}
                </p>
            )}
        </fieldset>
    );
}

/** What a server is called and which servers it takes turns with. */
function ServerIdentityFields(props: {
    text: LanguageServerConfigText;
    nameError: string | undefined;
    onFieldChange: (
        field: keyof LanguageServerConfigText,
        value: string,
    ) => void;
}) {
    return (
        <>
            <ConfigInputField
                label="Name"
                description="Display name shown in the editor toolbar and server list."
                placeholder="gopls"
                value={props.text.name}
                error={props.nameError}
                onChange={(value) => props.onFieldChange("name", value)}
            />
            <ConfigInputField
                label="Group"
                description="A file uses one server of a group, so starting one stops the others (e.g. python for two type checkers). Leave empty to run this server beside any other."
                placeholder="python"
                value={props.text.group}
                onChange={(value) => props.onFieldChange("group", value)}
            />
        </>
    );
}

/** Server command, language mappings, root markers, env, and settings form fields. */
function ServerDefinitionFields(props: {
    text: LanguageServerConfigText;
    errors: Partial<Record<keyof LanguageServerConfigText, string>>;
    suggest: boolean;
    watchFiles: boolean;
    onFieldChange: (
        field: keyof LanguageServerConfigText,
        value: string,
    ) => void;
    onSuggestChange: (suggest: boolean) => void;
    onWatchFilesChange: (watchFiles: boolean) => void;
}) {
    return (
        <>
            <Checkbox
                role="checkbox"
                checked={props.suggest}
                title={false}
                className="self-start py-1"
                onCheckedChange={props.onSuggestChange}
            >
                Suggest starting it in the editor
            </Checkbox>
            <ConfigField
                label="Command"
                description="One argument per line, the program first. Use a bare name (resolved via PATH) or a relative path like ./node_modules/.bin/tsc (resolved against the project root)."
                placeholder="gopls"
                rows={3}
                value={props.text.command}
                error={props.errors.command}
                onChange={(value) => props.onFieldChange("command", value)}
            />
            <ConfigField
                label="Languages"
                description="One extension=languageId per line (e.g. go=go, py=python, ts=typescript)."
                placeholder="go=go"
                rows={3}
                value={props.text.languages}
                error={props.errors.languages}
                onChange={(value) => props.onFieldChange("languages", value)}
            />
            <ConfigField
                label="Root markers"
                description="One file or relative path per line that marks each project's root (e.g. go.mod, Cargo.toml). Leave empty to run at the scope directory."
                placeholder={`go.mod
go.work`}
                rows={2}
                value={props.text.rootMarkers}
                error={props.errors.rootMarkers}
                onChange={(value) => props.onFieldChange("rootMarkers", value)}
            />
            <ConfigField
                label="Environment variables"
                description="One NAME=value per line, added to the device's environment."
                placeholder="NAME=value"
                rows={2}
                value={props.text.env}
                error={props.errors.env}
                onChange={(value) => props.onFieldChange("env", value)}
            />
            <ConfigField
                label="Settings"
                description="The server's own settings as a JSON object."
                placeholder='{ "check": { "command": "clippy" } }'
                rows={5}
                value={props.text.settings}
                error={props.errors.settings}
                onChange={(value) => props.onFieldChange("settings", value)}
            />
            <ConfigInputField
                label="Settings sections"
                description="Optional comma-separated section names for workspace/configuration (e.g. rust-analyzer or gopls)."
                placeholder="gopls"
                mono
                value={props.text.settingsSections}
                onChange={(value) =>
                    props.onFieldChange("settingsSections", value)
                }
            />
            <Checkbox
                role="checkbox"
                checked={props.watchFiles}
                title={false}
                className="self-start py-1"
                onCheckedChange={props.onWatchFilesChange}
            >
                Watch files for external changes
            </Checkbox>
        </>
    );
}

/** Determines the initial scope kind from agentId and path. */
function scopeKindOf(agentId: string | null, path: string | null): ScopeKind {
    if (agentId === null) {
        return "account";
    }

    return normalizeScopePath(path) === null ? "device" : "directory";
}

/** Validates scope and form text and builds the config to save, or returns field errors. */
function buildValidatedConfig(input: {
    mode: "add" | "edit";
    initialId: string;
    existingConfigs: readonly LanguageServerConfig[];
    /** The saved entry that is edited, if any. */
    savedKey: LanguageServerConfigKey | null;
    text: LanguageServerConfigText;
    scopeKind: ScopeKind;
    scopeAgentId: string;
    scopePath: string;
    suggest: boolean;
    watchFiles: boolean;
}):
    | { ok: true; config: LanguageServerConfig }
    | {
          ok: false;
          errors: Partial<Record<keyof LanguageServerConfigText, string>>;
          scopeError: string | undefined;
      } {
    const parsed = parseLanguageServerConfig(input.text);
    let scopeError: string | undefined;

    if (input.scopeKind !== "account" && input.scopeAgentId === "") {
        scopeError = "Select a device for this scope";
    } else if (
        input.scopeKind === "directory" &&
        normalizeScopePath(input.scopePath) === null
    ) {
        scopeError =
            "Directory path must be an absolute path (for example /home/code/worktrees)";
    }

    if (!parsed.ok || scopeError !== undefined) {
        return {
            ok: false,
            errors: parsed.ok ? {} : parsed.errors,
            scopeError,
        };
    }

    const existingIds = new Set([
        ...PREMADE_LANGUAGE_SERVERS.map((entry) => entry.id),
        ...input.existingConfigs.map((entry) => entry.id),
    ]);

    const config: LanguageServerConfig = {
        id:
            input.mode === "add"
                ? slugifyServerId(parsed.value.name, existingIds)
                : input.initialId,
        name: parsed.value.name,
        group: parsed.value.group,
        agentId: input.scopeKind === "account" ? null : input.scopeAgentId,
        path:
            input.scopeKind === "directory"
                ? normalizeScopePath(input.scopePath)
                : null,
        command: parsed.value.command,
        languages: parsed.value.languages,
        rootMarkers: parsed.value.rootMarkers,
        settingsSections: parsed.value.settingsSections,
        watchFiles: input.watchFiles,
        suggest: input.suggest,
        env: parsed.value.env,
        settings: parsed.value.settings,
    };

    return isScopeTaken(input.existingConfigs, config, input.savedKey)
        ? {
              ok: false,
              errors: {},
              scopeError: `${config.name} already has a saved configuration for this scope. Edit that one instead.`,
          }
        : { ok: true, config };
}

/**
 * Adds or edits a scoped language server configuration. It is saved as a full snapshot in the
 * user's settings (`state.json`) and never read from the repository, so opening a stranger's
 * code cannot choose what runs. The form reads its initial values when it mounts, so the caller
 * renders it only while it is open.
 */
export function LanguageServerConfigDialog(props: {
    mode: "add" | "edit";
    initialConfig: LanguageServerConfig;
    savedKey: LanguageServerConfigKey | null;
    defaultScope: { agentId: string | null; path: string | null };
    onRestart: ((config: LanguageServerConfig) => void) | null;
    onClose: () => void;
}) {
    const [userState, setUserState] = useUserState();
    const agents = useAgents();

    const initialScope =
        props.savedKey === null
            ? props.defaultScope
            : { agentId: props.savedKey.agentId, path: props.savedKey.path };

    const [scopeKind, setScopeKind] = React.useState<ScopeKind>(() =>
        scopeKindOf(initialScope.agentId, initialScope.path),
    );

    const [scopeAgentId, setScopeAgentId] = React.useState<string>(
        () =>
            initialScope.agentId ??
            // An account-wide config has no device; the one it was opened from is meant.
            props.defaultScope.agentId ??
            agents[0]?.id ??
            "",
    );

    const [scopePath, setScopePath] = React.useState<string>(
        () => initialScope.path ?? props.defaultScope.path ?? "",
    );

    const [scopeError, setScopeError] = React.useState<string | undefined>(
        undefined,
    );

    const [text, setText] = React.useState<LanguageServerConfigText>(() =>
        languageServerConfigText(props.initialConfig),
    );

    const [suggest, setSuggest] = React.useState(props.initialConfig.suggest);

    const [watchFiles, setWatchFiles] = React.useState(
        props.initialConfig.watchFiles,
    );

    const [errors, setErrors] = React.useState<
        Partial<Record<keyof LanguageServerConfigText, string>>
    >({});

    const update = (field: keyof LanguageServerConfigText, value: string) => {
        setErrors((current) => ({ ...current, [field]: undefined }));
        setText((current) => ({ ...current, [field]: value }));
    };

    /** Saves valid input and closes; returns the configuration, or null with errors shown. */
    const save = (): LanguageServerConfig | null => {
        const result = buildValidatedConfig({
            mode: props.mode,
            initialId: props.initialConfig.id,
            existingConfigs: userState.languageServers,
            savedKey: props.savedKey,
            text,
            scopeKind,
            scopeAgentId,
            scopePath,
            suggest,
            watchFiles,
        });

        if (!result.ok) {
            setErrors(result.errors);
            setScopeError(result.scopeError);

            return null;
        }

        const { config } = result;
        // If the user opened an unsaved premade config and changed nothing, write no entry.
        const premade = premadeLanguageServer(config.id);

        if (
            props.mode === "edit" &&
            props.savedKey === null &&
            premade !== null &&
            isSameLanguageServerDefinition(config, premade)
        ) {
            props.onClose();

            return config;
        }

        setUserState((current) => ({
            ...current,
            languageServers: setLanguageServerConfig(
                current.languageServers,
                config,
                props.savedKey ?? undefined,
            ),
        }));
        props.onClose();

        return config;
    };

    const handleDelete = () => {
        if (props.savedKey === null) {
            return;
        }

        const key = props.savedKey;
        setUserState((current) => ({
            ...current,
            languageServers: deleteLanguageServerConfig(
                current.languageServers,
                key,
            ),
        }));
        props.onClose();
    };

    const { onRestart } = props;
    const isPremadeOverride =
        props.savedKey !== null &&
        premadeLanguageServer(props.initialConfig.id) !== null;

    return (
        <Dialog
            isOpen
            title={
                props.mode === "add"
                    ? "Add language server"
                    : `${props.initialConfig.name} language server`
            }
            description="Saved in your redoor account. Matching is by path prefix: deeper paths override broader scopes."
            closeAriaLabel="Close language server configuration"
            size="medium"
            onClose={props.onClose}
        >
            <form
                className="mt-4 flex flex-col gap-4"
                onSubmit={(event) => {
                    event.preventDefault();
                    save();
                }}
            >
                <ServerIdentityFields
                    text={text}
                    nameError={errors.name}
                    onFieldChange={update}
                />
                <ScopeFieldset
                    agents={agents}
                    scopeKind={scopeKind}
                    scopeAgentId={scopeAgentId}
                    scopePath={scopePath}
                    error={scopeError}
                    onScopeKindChange={(next) => {
                        setScopeKind(next);
                        setScopeError(undefined);
                    }}
                    onScopeAgentIdChange={(next) => {
                        setScopeAgentId(next);
                        setScopeError(undefined);
                    }}
                    onScopePathChange={(next) => {
                        setScopePath(next);
                        setScopeError(undefined);
                    }}
                />
                <ServerDefinitionFields
                    text={text}
                    errors={errors}
                    suggest={suggest}
                    watchFiles={watchFiles}
                    onFieldChange={update}
                    onSuggestChange={setSuggest}
                    onWatchFilesChange={setWatchFiles}
                />
                <p className="text-xs text-slate-500">
                    Changes apply when the server starts the next time.
                </p>
                <SettingsFile onOpen={props.onClose} />
                <DialogActions stackOnMobile>
                    {props.savedKey === null ? null : (
                        <Button
                            type="button"
                            variant="danger"
                            tooltip={
                                isPremadeOverride
                                    ? "Remove this saved override and fall back to the parent scope or built-in default"
                                    : "Remove this saved language server configuration"
                            }
                            onClick={handleDelete}
                        >
                            {isPremadeOverride ? "Reset to default" : "Delete"}
                        </Button>
                    )}
                    <Button
                        type="button"
                        variant="secondary"
                        onClick={props.onClose}
                    >
                        Cancel
                    </Button>
                    {onRestart === null ? null : (
                        <Button
                            type="button"
                            variant="secondary"
                            tooltip="Save and restart the running server with these settings"
                            onClick={() => {
                                const config = save();

                                if (config !== null) {
                                    onRestart(config);
                                }
                            }}
                        >
                            Save and restart
                        </Button>
                    )}
                    <Button type="submit">Save</Button>
                </DialogActions>
            </form>
        </Dialog>
    );
}
