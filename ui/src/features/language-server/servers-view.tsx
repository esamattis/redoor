import * as React from "react";
import { useSuspenseQuery } from "@tanstack/react-query";
import {
    Braces,
    LoaderCircle,
    Play,
    RotateCcw,
    ScrollText,
    Settings,
    Square,
    X,
} from "lucide-react";

import type { LanguageServerInfo } from "#bindings/LanguageServerInfo";
import type { Agent } from "#ui/api/api-client.ts";
import { Button } from "#ui/components/button.tsx";
import { LanguageServerConfigDialog } from "#ui/features/language-server/config/config-dialog.tsx";
import { LanguageServerConfigList } from "#ui/features/language-server/config/config-list.tsx";
import { LanguageServerLog } from "./server-log.tsx";
import { Toast } from "#ui/components/toast.tsx";
import { Tooltip } from "#ui/components/tooltip.tsx";
import { activityText } from "./activity.ts";
import { languageServerTimeouts } from "#ui/features/language-server/config/config.ts";
import { polledLanguageServerListQueryOptions } from "./queries.ts";
import { isLiveServer } from "./selection.ts";
import { stopText } from "./status.ts";
import { useLanguageServerActions } from "./use-language-server-actions.ts";
import { resolveServerConfig } from "#ui/features/language-server/config/config-scopes.ts";
import { useUserState } from "#ui/state/user-state.ts";
import type { LanguageServerConfig } from "#ui/state/language-server-schema.ts";
import {
    formatElapsed,
    formatMinutes,
    useNow,
} from "#ui/features/agents/agent-time.ts";
import { cn } from "#ui/utils/cn.ts";
import { getErrorMessage } from "#ui/utils/error.ts";
import { formatSize } from "#ui/utils/path.ts";

/** One measured value of a server, with an explanation where the number alone misleads. */
function Fact(props: { label: string; tooltip?: string; children: string }) {
    const value = (
        <span className="tabular-nums text-slate-200">{props.children}</span>
    );

    return (
        <div>
            <dt className="text-xs text-slate-500">{props.label}</dt>
            <dd className="text-sm">
                {props.tooltip === undefined ? (
                    value
                ) : (
                    <Tooltip content={props.tooltip}>{value}</Tooltip>
                )}
            </dd>
        </div>
    );
}

/** What a running server uses right now, and since when. */
function ServerFacts(props: { server: LanguageServerInfo }) {
    const now = useNow();
    const { server } = props;
    const usage = server.usage;
    const cpu = usage?.cpu_percent ?? null;
    const { idle_minutes: idle, detached_minutes: detached } = server.timeouts;

    return (
        <dl
            aria-label="Usage"
            className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 @xl:grid-cols-3 @4xl:grid-cols-6"
        >
            <Fact
                label="Memory"
                tooltip="Resident memory of the server and every process it started"
            >
                {usage === null ? "Unknown" : formatSize(usage.memory_bytes)}
            </Fact>
            <Fact
                label="CPU"
                tooltip="Share of one CPU core since the previous refresh. A server that uses several cores goes above 100%."
            >
                {cpu === null ? "Measuring..." : `${cpu.toFixed(0)}% of a core`}
            </Fact>
            <Fact label="Processes">
                {usage === null ? "Unknown" : String(usage.process_count)}
            </Fact>
            <Fact label="Uptime">
                {formatElapsed((now - server.started_at) / 1000)}
            </Fact>
            <Fact
                label="Last used"
                tooltip={`When an editor last opened or edited a file or asked something. ${
                    idle === null
                        ? "This server is not stopped for being unused."
                        : `This server is stopped after ${formatMinutes(idle)} without use.`
                }`}
            >
                {`${formatElapsed((now - server.last_used_at) / 1000)} ago`}
            </Fact>
            <Fact
                label="Editor"
                tooltip={`Whether an editor window uses the server. ${
                    detached === null
                        ? "It is not stopped for having none."
                        : `Without one it is stopped after ${formatMinutes(detached)}.`
                }`}
            >
                {server.attached ? "Attached" : "Not attached"}
            </Fact>
        </dl>
    );
}

/** One server run with its state, usage and everything that can be done with it. */
function ServerCard(props: {
    server: LanguageServerInfo;
    isSelected: boolean;
    isBusy: boolean;
    /** False when its configuration is gone, so a new run would lack its settings. */
    isConfigured: boolean;
    onSelect: () => void;
    onConfigure: () => void;
    onStart: () => void;
    onRemove: () => void;
}) {
    const { server } = props;
    const status = server.status;
    const isLive = isLiveServer(server);

    return (
        <article
            aria-label={`${server.name} in ${server.project_root}`}
            className={cn(
                "rounded-lg border bg-surface p-4",
                props.isSelected ? "border-blue-500/50" : "border-slate-800",
            )}
        >
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <h2 className="font-medium text-slate-100">
                    {server.name}
                    {server.version === null ? null : (
                        <span className="ml-2 text-sm font-normal text-slate-500">
                            {server.version}
                        </span>
                    )}
                </h2>
                <span
                    role="status"
                    className={cn(
                        "min-w-0 text-sm wrap-break-word",
                        status.type === "running"
                            ? "text-emerald-300"
                            : status.type === "starting"
                              ? "text-blue-300"
                              : status.reason === "failed"
                                ? "text-red-300"
                                : "text-slate-400",
                    )}
                >
                    {status.type === "running"
                        ? "Running"
                        : status.type === "starting"
                          ? "Starting..."
                          : stopText(status)}
                </span>
            </div>
            <p className="mt-1 font-mono text-xs break-all text-slate-400">
                {server.project_root}
            </p>
            <p className="mt-1 font-mono text-xs break-all text-slate-600">
                {server.command.join(" ")}
            </p>
            {server.activity === null ? null : (
                <p
                    aria-label="Activity"
                    className="mt-2 flex items-start gap-2 text-sm text-blue-300"
                >
                    <LoaderCircle
                        className="mt-0.5 h-4 w-4 shrink-0 animate-spin"
                        aria-hidden="true"
                    />
                    <span className="min-w-0 wrap-break-word">
                        {activityText(server.activity)}
                    </span>
                </p>
            )}
            {isLive ? <ServerFacts server={server} /> : null}
            <div className="mt-3 flex flex-wrap gap-2">
                <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    aria-pressed={props.isSelected}
                    tooltip="Show this server's log below"
                    onClick={props.onSelect}
                >
                    <ScrollText className="h-4 w-4" aria-hidden="true" />
                    Log
                </Button>
                <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={props.isBusy || !props.isConfigured}
                    tooltip={
                        !props.isConfigured
                            ? "Its configuration no longer exists. Configure it to start it again."
                            : isLive
                              ? "Stop it and start it again with the saved configuration"
                              : "Start it again with the saved configuration"
                    }
                    onClick={props.onStart}
                >
                    {isLive ? (
                        <RotateCcw className="h-4 w-4" aria-hidden="true" />
                    ) : (
                        <Play className="h-4 w-4" aria-hidden="true" />
                    )}
                    {isLive ? "Restart" : "Start again"}
                </Button>
                <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={props.isBusy}
                    tooltip={
                        isLive
                            ? "Stop the server and everything it started"
                            : "Remove this stopped server and its log from the list"
                    }
                    onClick={props.onRemove}
                >
                    {isLive ? (
                        <Square className="h-4 w-4" aria-hidden="true" />
                    ) : (
                        <X className="h-4 w-4" aria-hidden="true" />
                    )}
                    {isLive ? "Stop" : "Remove"}
                </Button>
                <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    tooltip="Change the project's command, environment and settings"
                    onClick={props.onConfigure}
                >
                    <Settings className="h-4 w-4" aria-hidden="true" />
                    Configure
                </Button>
            </div>
        </article>
    );
}

/** Explains where servers come from, since this page cannot start the first one. */
function NoServers() {
    return (
        <section className="rounded-lg border border-dashed border-slate-700 bg-slate-900/25 px-6 py-16 text-center">
            <Braces
                className="mx-auto h-10 w-10 text-slate-600"
                aria-hidden="true"
            />
            <h2 className="mt-4 font-medium text-slate-200">
                No language servers
            </h2>
            <p className="mt-1 text-sm text-slate-500">
                Open a file in the editor or configure a language server below
                to start one for its project.
            </p>
        </section>
    );
}

/**
 * Lists a device's language servers, because they keep using its memory and CPU after the
 * editor that started them is out of sight. Live servers come first, the newest on top.
 */
export function LanguageServersView(props: {
    agent: Agent;
    selectedId: string | null;
    onSelect: (serverId: string) => void;
}) {
    const list = useSuspenseQuery(
        polledLanguageServerListQueryOptions(props.agent),
    );

    const [userState] = useUserState();
    const actions = useLanguageServerActions(
        props.agent,
        languageServerTimeouts(userState),
    );

    const [configured, setConfigured] =
        React.useState<LanguageServerInfo | null>(null);

    const servers = [...list.data.servers].reverse();

    const ordered = [
        ...servers.filter(isLiveServer),
        ...servers.filter((server) => !isLiveServer(server)),
    ];

    const selected =
        ordered.find((server) => server.id === props.selectedId) ?? ordered[0];

    const configOf = (server: LanguageServerInfo) => {
        const resolved = resolveServerConfig(
            userState.languageServers,
            props.agent.id,
            server,
        );

        const effective: LanguageServerConfig = resolved.effective ?? {
            id: server.config_id,
            name: server.name,
            agentId: props.agent.id,
            path: server.project_root,
            command: server.command,
            languages: {},
            rootMarkers: [],
            settingsSections: [],
            watchFiles: false,
            suggest: true,
            env: {},
            settings: null,
        };

        return {
            effective,
            saved: resolved.saved,
            isConfigured: resolved.effective !== null,
        };
    };

    /**
     * Live runs that do the same job in the same project as a server that is to start. Their
     * configurations tell, since the device does not know about groups.
     */
    const liveRivals = (
        server: LanguageServerInfo,
        config: LanguageServerConfig,
    ) =>
        servers
            .filter(
                (other) =>
                    isLiveServer(other) &&
                    other.config_id !== server.config_id &&
                    other.project_root === server.project_root &&
                    Boolean(config.group) &&
                    configOf(other).effective.group === config.group,
            )
            .map((other) => other.id);

    /** Replaces a run, stopped or not, and follows the new one's log. */
    const start = (
        server: LanguageServerInfo,
        config: LanguageServerConfig,
    ) => {
        actions.start.mutate(
            {
                config,
                projectRoot: server.project_root,
                replaces: server.id,
                stops: liveRivals(server, config),
            },
            { onSuccess: (started) => props.onSelect(started.id) },
        );
    };

    const failed = [actions.start, actions.remove].find(
        (mutation) => mutation.isError,
    );

    // The dialog may stay open while the server it was opened for stops.
    const configuredServer = ordered.find(
        (server) => server.id === configured?.id,
    );

    return (
        <main className="h-full overflow-y-auto p-3 @xl:p-5 @4xl:p-7">
            <div className="mx-auto w-full max-w-6xl">
                <p className="text-xs font-semibold uppercase tracking-[0.18em] text-slate-500">
                    {props.agent.name}
                </p>
                <h1 className="mt-1 text-2xl font-semibold text-slate-100">
                    Language servers
                </h1>
                <p className="mt-1 mb-5 text-sm text-slate-400">
                    Running and recently stopped servers of the code editor.
                </p>
                {ordered.length === 0 ? (
                    <NoServers />
                ) : (
                    <div className="flex flex-col gap-3">
                        {ordered.map((server) => (
                            <ServerCard
                                key={server.id}
                                server={server}
                                isSelected={server.id === selected?.id}
                                isBusy={
                                    actions.start.isPending ||
                                    actions.remove.isPending
                                }
                                isConfigured={configOf(server).isConfigured}
                                onSelect={() => props.onSelect(server.id)}
                                onConfigure={() => setConfigured(server)}
                                onStart={() =>
                                    start(server, configOf(server).effective)
                                }
                                onRemove={() =>
                                    actions.remove.mutate(server.id)
                                }
                            />
                        ))}
                    </div>
                )}
                {selected === undefined ? null : (
                    <LanguageServerLog
                        key={selected.id}
                        agent={props.agent}
                        server={selected}
                    />
                )}
                <section
                    aria-label="Configured language servers"
                    className="mt-8 rounded-xl border border-slate-800 bg-surface p-4 @xl:p-6"
                >
                    <h2 className="mb-3 text-base font-semibold text-slate-100">
                        Configured language servers
                    </h2>
                    <LanguageServerConfigList agent={props.agent} />
                </section>
            </div>
            {configured === null
                ? null
                : (() => {
                      const { effective, saved } = configOf(configured);

                      return (
                          <LanguageServerConfigDialog
                              mode="edit"
                              initialConfig={effective}
                              savedKey={
                                  saved === null
                                      ? null
                                      : {
                                            id: saved.id,
                                            agentId: saved.agentId,
                                            path: saved.path,
                                        }
                              }
                              defaultScope={{
                                  agentId: props.agent.id,
                                  path: configured.project_root,
                              }}
                              onRestart={
                                  configuredServer !== undefined &&
                                  isLiveServer(configuredServer)
                                      ? (config) =>
                                            start(configuredServer, config)
                                      : null
                              }
                              onClose={() => setConfigured(null)}
                          />
                      );
                  })()}
            {failed === undefined ? null : (
                <Toast
                    tone="error"
                    dismissAriaLabel="Dismiss language server error"
                    onDismiss={() => failed.reset()}
                >
                    {getErrorMessage(
                        failed.error,
                        "The language server request failed",
                    )}
                </Toast>
            )}
        </main>
    );
}
