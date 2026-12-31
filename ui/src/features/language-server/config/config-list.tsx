import * as React from "react";
import { Plus, RotateCcw, Settings, Trash2 } from "lucide-react";

import type { Agent } from "#ui/api/api-client.ts";
import { Button } from "#ui/components/button.tsx";
import { LanguageServerConfigDialog } from "./config-dialog.tsx";
import { useAgents } from "#ui/features/agents/use-agents.ts";
import {
    deleteLanguageServerConfig,
    isSameLanguageServerConfigKey,
} from "./config-scopes.ts";
import {
    PREMADE_LANGUAGE_SERVERS,
    premadeLanguageServer,
} from "#ui/state/language-server-schema.ts";
import { useUserState } from "#ui/state/user-state.ts";
import type { LanguageServerConfig } from "#ui/state/language-server-schema.ts";
import type { LanguageServerConfigKey } from "./config-scopes.ts";

type DialogState =
    | { mode: "add" }
    | {
          mode: "edit";
          config: LanguageServerConfig;
          savedKey: LanguageServerConfigKey | null;
      };

/** Blank starting point when adding a brand-new language server from a management view. */
const EMPTY_NEW_CONFIG: LanguageServerConfig = {
    id: "",
    name: "",
    group: null,
    agentId: null,
    path: null,
    command: [],
    languages: {},
    rootMarkers: [],
    settingsSections: [],
    watchFiles: false,
    suggest: true,
    env: {},
    settings: null,
};

/** Human-readable label for a config's scope. */
function scopeLabel(
    config: LanguageServerConfig,
    agentNames: ReadonlyMap<string, string>,
): string {
    if (config.agentId === null) {
        return "Account-wide";
    }

    const device = agentNames.get(config.agentId) ?? config.agentId;

    return config.path === null
        ? `Device: ${device}`
        : `${device}: ${config.path}`;
}

/** One saved language server configuration row with Edit and Reset/Delete actions. */
function SavedConfigCard(props: {
    config: LanguageServerConfig;
    scopeText: string;
    onEdit: () => void;
    onDelete: () => void;
}) {
    const { config } = props;
    const isPremade = premadeLanguageServer(config.id) !== null;
    const extensions = Object.keys(config.languages)
        .map((ext) => `.${ext}`)
        .join(", ");

    return (
        <article
            aria-label={`${config.name} (${props.scopeText})`}
            className="flex flex-col gap-2 rounded-lg border border-slate-800 bg-slate-900/40 p-3 @xl:flex-row @xl:items-center @xl:justify-between"
        >
            <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-slate-100">
                        {config.name}
                    </span>
                    <span className="rounded bg-blue-500/15 px-1.5 py-0.5 font-mono text-xs wrap-anywhere text-blue-300">
                        {props.scopeText}
                    </span>
                    {config.suggest ? null : (
                        <span className="rounded bg-slate-800 px-1.5 py-0.5 text-xs text-slate-400">
                            Suggestions off
                        </span>
                    )}
                </div>
                <p className="mt-1 font-mono text-xs break-all text-slate-400">
                    {config.command.join(" ")}
                </p>
                {extensions === "" ? null : (
                    <p className="mt-0.5 text-xs text-slate-500">
                        {extensions}
                    </p>
                )}
            </div>
            <div className="flex shrink-0 flex-wrap gap-2">
                <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={props.onEdit}
                >
                    <Settings className="h-3.5 w-3.5" aria-hidden="true" />
                    Edit
                </Button>
                <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    tooltip={
                        isPremade
                            ? "Remove this override and restore the default"
                            : "Delete this configuration"
                    }
                    onClick={props.onDelete}
                >
                    {isPremade ? (
                        <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                    ) : (
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    {isPremade ? "Reset" : "Delete"}
                </Button>
            </div>
        </article>
    );
}

/** One premade built-in default row that can be customized via the config dialog. */
function BuiltinConfigCard(props: {
    config: LanguageServerConfig;
    onConfigure: () => void;
}) {
    const { config } = props;
    const extensions = Object.keys(config.languages)
        .map((ext) => `.${ext}`)
        .join(", ");

    return (
        <article
            aria-label={`${config.name} (Built-in default)`}
            className="flex flex-col gap-2 rounded-lg border border-slate-800/70 bg-slate-900/20 p-3 @xl:flex-row @xl:items-center @xl:justify-between"
        >
            <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-slate-200">
                        {config.name}
                    </span>
                    <span className="rounded bg-slate-800 px-1.5 py-0.5 text-xs text-slate-400">
                        Built-in default
                    </span>
                </div>
                <p className="mt-1 font-mono text-xs break-all text-slate-500">
                    {config.command.join(" ")}
                </p>
                <p className="mt-0.5 text-xs text-slate-500">{extensions}</p>
            </div>
            <div className="flex shrink-0 gap-2">
                <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={props.onConfigure}
                >
                    <Settings className="h-3.5 w-3.5" aria-hidden="true" />
                    Configure
                </Button>
            </div>
        </article>
    );
}

/**
 * Lists and manages saved (account-wide and scoped) language server configs alongside premade
 * built-in defaults. Shared between Preferences (all scopes) and a device's Language Servers
 * page (filtered to account-wide + that device).
 */
export function LanguageServerConfigList(props: {
    /** When set, shows only account-wide configs and configs scoped to this device. */
    agent?: Agent;
}) {
    const [userState, setUserState] = useUserState();
    const agents = useAgents();
    const [dialog, setDialog] = React.useState<DialogState | null>(null);

    const agentNames = React.useMemo(
        () => new Map(agents.map((agent) => [agent.id, agent.name])),
        [agents],
    );

    const filterAgentId = props.agent?.id ?? null;

    const savedConfigs = React.useMemo(
        () =>
            userState.languageServers.filter(
                (config) =>
                    filterAgentId === null ||
                    config.agentId === null ||
                    config.agentId === filterAgentId,
            ),
        [filterAgentId, userState.languageServers],
    );

    // Built-ins without an override for the account, or for the device this list is about, are
    // shown so they can be inspected or customized. An override has a card of its own.
    const unoverriddenBuiltins = React.useMemo(
        () =>
            PREMADE_LANGUAGE_SERVERS.filter(
                (premade) =>
                    !userState.languageServers.some(
                        (saved) =>
                            isSameLanguageServerConfigKey(saved, premade) ||
                            isSameLanguageServerConfigKey(saved, {
                                ...premade,
                                agentId: filterAgentId,
                            }),
                    ),
            ),
        [filterAgentId, userState.languageServers],
    );

    const defaultScope =
        props.agent === undefined
            ? { agentId: null, path: null }
            : { agentId: props.agent.id, path: null };

    return (
        <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs text-slate-400">
                    {filterAgentId === null
                        ? "Account-wide and device/directory-scoped language server configurations."
                        : "Configurations applying to this device (account-wide, device-wide, and directory-scoped)."}
                </p>
                <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => setDialog({ mode: "add" })}
                >
                    <Plus className="h-4 w-4" aria-hidden="true" />
                    Add language server
                </Button>
            </div>
            <div className="flex flex-col gap-2">
                {savedConfigs.map((config) => {
                    const key = `${config.id}:${config.agentId ?? ""}:${config.path ?? ""}`;

                    return (
                        <SavedConfigCard
                            key={key}
                            config={config}
                            scopeText={scopeLabel(config, agentNames)}
                            onEdit={() =>
                                setDialog({
                                    mode: "edit",
                                    config,
                                    savedKey: {
                                        id: config.id,
                                        agentId: config.agentId,
                                        path: config.path,
                                    },
                                })
                            }
                            onDelete={() =>
                                setUserState((current) => ({
                                    ...current,
                                    languageServers: deleteLanguageServerConfig(
                                        current.languageServers,
                                        {
                                            id: config.id,
                                            agentId: config.agentId,
                                            path: config.path,
                                        },
                                    ),
                                }))
                            }
                        />
                    );
                })}
                {unoverriddenBuiltins.map((premade) => (
                    <BuiltinConfigCard
                        key={`builtin:${premade.id}`}
                        config={premade}
                        onConfigure={() =>
                            setDialog({
                                mode: "edit",
                                config: premade,
                                savedKey: null,
                            })
                        }
                    />
                ))}
            </div>
            {dialog === null ? null : (
                <LanguageServerConfigDialog
                    mode={dialog.mode}
                    initialConfig={
                        dialog.mode === "add" ? EMPTY_NEW_CONFIG : dialog.config
                    }
                    savedKey={dialog.mode === "add" ? null : dialog.savedKey}
                    defaultScope={defaultScope}
                    onRestart={null}
                    onClose={() => setDialog(null)}
                />
            )}
        </div>
    );
}
