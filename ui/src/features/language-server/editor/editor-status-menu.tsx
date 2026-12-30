import * as React from "react";
import { Link } from "@tanstack/react-router";
import {
    Braces,
    LoaderCircle,
    MonitorUp,
    ArrowLeftRight,
    Play,
    Plus,
    RotateCcw,
    ServerCog,
    Settings,
    Square,
} from "lucide-react";

import type { Agent } from "#ui/api/api-client.ts";
import { deviceRoute } from "#ui/state/browser-route.ts";
import { ActionMenu, ActionMenuButton } from "#ui/components/action-menu.tsx";
import { LanguageServerConfigDialog } from "#ui/features/language-server/config/config-dialog.tsx";
import { shortActivityText } from "#ui/features/language-server/activity.ts";
import { directoryOfFile } from "#ui/features/language-server/config/config.ts";
import {
    fileExtension,
    guessLanguageId,
} from "#ui/features/language-server/client/files.ts";
import {
    isWarmingUp,
    statusText,
} from "#ui/features/language-server/status.ts";
import type { EditorLanguageServerStatus } from "#ui/features/language-server/status.ts";
import type { EditorLanguageServerProject } from "./use-editor-language-servers.ts";
import type { LanguageServerConfig } from "#ui/state/language-server-schema.ts";
import { cn } from "#ui/utils/cn.ts";

/** Colours the indicator's dot; the tooltip and the menu name the status in words. */
const statusTones = {
    off: "bg-slate-600",
    starting: "bg-blue-400",
    connecting: "bg-blue-400",
    reconnecting: "bg-amber-400",
    running: "bg-emerald-400",
    in_use: "bg-amber-400",
    stopped: "bg-slate-500",
    lost: "bg-red-400",
} satisfies Record<EditorLanguageServerStatus["type"], string>;

/**
 * The toolbar's icon of settled states: a dot per server tells the states apart at a glance.
 * More servers than fit beside each other are left to the tooltip and the menu.
 */
function SettledStatusIcon(props: {
    statuses: readonly EditorLanguageServerStatus[];
}) {
    return (
        <span className="relative" aria-hidden="true">
            <Braces className="h-4 w-4" />
            <span className="absolute -right-1 -bottom-1 flex gap-0.5">
                {props.statuses.slice(0, 3).map((status, index) => (
                    <span
                        // The dots have no identity beyond their place.
                        key={index}
                        className={cn(
                            "h-2 w-2 rounded-full ring-2 ring-surface",
                            status.type === "stopped" &&
                                status.reason === "failed"
                                ? "bg-red-400"
                                : statusTones[status.type],
                        )}
                    />
                ))}
            </span>
        </span>
    );
}

/**
 * Says in the toolbar itself that the server is not ready, since results are missing or
 * incomplete until then and an icon alone would not explain it. A narrow column keeps the
 * spinner with a few words; the tooltip and the menu always have the full text.
 */
function WarmingUpStatus(props: {
    name: string;
    status: EditorLanguageServerStatus;
}) {
    const { status } = props;
    const activity = status.type === "running" ? status.activity : null;
    const text = statusText(status);

    return (
        <>
            <LoaderCircle
                className="h-4 w-4 shrink-0 animate-spin text-blue-400"
                aria-hidden="true"
            />
            <span className="hidden max-w-60 truncate text-xs @3xl/main:inline">
                {props.name}: {text}
            </span>
            <span className="max-w-32 truncate text-xs tabular-nums @3xl/main:hidden">
                {activity === null ? text : shortActivityText(activity)}
            </span>
        </>
    );
}

/**
 * Tells screen readers when a server starts working and when it is ready. Every progress
 * report in between would be read out too if the visible text were the announcement.
 */
function ReadinessAnnouncement(props: {
    name: string;
    status: EditorLanguageServerStatus;
}) {
    const isBusy = isWarmingUp(props.status);
    const [wasBusy, setWasBusy] = React.useState(isBusy);

    if (isBusy && !wasBusy) {
        setWasBusy(true);
    }

    return (
        <span
            role="status"
            aria-label="Language server readiness"
            className="sr-only"
        >
            {isBusy
                ? `${props.name} is getting ready`
                : wasBusy && props.status.type === "running"
                  ? `${props.name} is ready`
                  : ""}
        </span>
    );
}

/** Builds a starter draft for adding a new custom server for `filePath`. */
function draftConfigForFile(
    agentId: string,
    filePath: string,
): LanguageServerConfig {
    const ext = fileExtension(filePath);
    const languages = ext === null ? {} : { [ext]: guessLanguageId(ext) };

    return {
        id: "",
        name: "",
        group: null,
        agentId,
        path: directoryOfFile(filePath),
        command: [],
        languages,
        rootMarkers: [],
        settingsSections: [],
        watchFiles: false,
        suggest: true,
        env: {},
        settings: null,
    };
}

/** Explains why no language server is offered for the open file. */
function unconfiguredText(
    filePath: string,
    matchingConfigs: readonly LanguageServerConfig[],
): string {
    const ext = fileExtension(filePath);

    return matchingConfigs.length > 0
        ? `No project root found for ${matchingConfigs.map((config) => config.name).join(", ")}.`
        : ext === null
          ? "No language server configured for this file."
          : `No language server configured for .${ext} files.`;
}

/** One server of the menu: its state and everything that can be done with it. */
function ServerSection(props: {
    project: EditorLanguageServerProject;
    /** Names the server above its state, which the menu's title does for a single one. */
    showName: boolean;
    close: () => void;
    onConfigure: () => void;
}) {
    const { project, close } = props;
    const { status, liveServerId } = project;
    const name = project.target.name;
    const isStarting = status.type === "starting" && liveServerId === null;

    return (
        <div
            role="group"
            aria-label={name}
            className="grid grid-cols-1 gap-1 not-first:border-t not-first:border-slate-800 not-first:pt-2"
        >
            <div className="px-3 pb-2 text-xs text-slate-400">
                {props.showName ? (
                    <p className="text-sm font-medium text-slate-200">{name}</p>
                ) : null}
                <p className="wrap-break-word">{statusText(status)}</p>
                <p className="mt-1 break-all text-slate-500">
                    {project.target.projectRoot}
                </p>
                {liveServerId === null && !project.canStart ? (
                    <p className="mt-1 text-amber-300">
                        {project.candidate?.problem ??
                            "No server was found. Set a command in the configuration."}
                    </p>
                ) : null}
            </div>
            {status.type === "in_use" ? (
                <ActionMenuButton
                    onClick={() => {
                        close();
                        project.takeOver();
                    }}
                >
                    <MonitorUp className="h-4 w-4 text-slate-400" />
                    Take over
                </ActionMenuButton>
            ) : null}
            {status.type === "lost" ? (
                <ActionMenuButton
                    onClick={() => {
                        close();
                        project.reconnect();
                    }}
                >
                    <RotateCcw className="h-4 w-4 text-slate-400" />
                    Reconnect
                </ActionMenuButton>
            ) : null}
            {liveServerId === null ? (
                <ActionMenuButton
                    disabled={!project.canStart || isStarting}
                    onClick={() => {
                        close();
                        project.start(null);
                    }}
                >
                    <Play className="h-4 w-4 text-slate-400" />
                    Start
                </ActionMenuButton>
            ) : (
                <>
                    <ActionMenuButton
                        onClick={() => {
                            close();
                            project.start(liveServerId);
                        }}
                    >
                        <RotateCcw className="h-4 w-4 text-slate-400" />
                        Restart
                    </ActionMenuButton>
                    <ActionMenuButton
                        onClick={() => {
                            close();
                            project.stop(liveServerId);
                        }}
                    >
                        <Square className="h-4 w-4 text-slate-400" />
                        Stop
                    </ActionMenuButton>
                </>
            )}
            {project.replacements.map((replacement) => (
                <ActionMenuButton
                    key={replacement.id}
                    onClick={() => {
                        close();
                        replacement.start();
                    }}
                >
                    <ArrowLeftRight className="h-4 w-4 shrink-0 text-slate-400" />
                    <span className="min-w-0 wrap-break-word">
                        Use {replacement.name} instead
                    </span>
                </ActionMenuButton>
            ))}
            <ActionMenuButton
                onClick={() => {
                    close();
                    props.onConfigure();
                }}
            >
                <Settings className="h-4 w-4 text-slate-400" />
                Configure
            </ActionMenuButton>
        </div>
    );
}

/**
 * Shows the state of the file's language servers in the editor toolbar and offers everything
 * that can be done with them, including adding a custom language server for any file type.
 */
export function EditorLanguageServerMenu(props: {
    agent: Agent;
    filePath: string;
    projects: readonly EditorLanguageServerProject[];
    matchingConfigs: readonly LanguageServerConfig[];
}) {
    const { projects } = props;

    /** The key of the project whose configuration is edited, or "add" for a new one. */
    const [dialog, setDialog] = React.useState<
        { mode: "add" } | { mode: "edit"; key: string } | null
    >(null);

    const [first] = projects;
    const isSingle = projects.length === 1;

    const edited =
        dialog?.mode === "edit"
            ? projects.find((project) => project.key === dialog.key)
            : undefined;

    const statuses = projects.map(
        (project) => `${project.target.name}: ${statusText(project.status)}`,
    );

    const label =
        first === undefined
            ? "Language server"
            : isSingle
              ? `${first.target.name} language server`
              : "Language servers";

    const text =
        first === undefined
            ? "Not configured"
            : isSingle
              ? statusText(first.status)
              : statuses.join(", ");

    // One that is not ready says so in words; the others' states are in the tooltip meanwhile.
    const warming = projects.find((project) => isWarmingUp(project.status));

    // The device's page shows the log of the server that is most likely meant.
    const logged = projects.find((project) => project.server !== null);

    return (
        <>
            {projects.map((project) => (
                <ReadinessAnnouncement
                    key={project.key}
                    name={project.target.name}
                    status={project.status}
                />
            ))}
            <ActionMenu
                label={label}
                triggerAriaLabel={`${label}: ${text}`}
                closeAriaLabel="Close language server menu"
                tooltip={`${label}: ${text}`}
                icon={
                    warming === undefined ? (
                        <SettledStatusIcon
                            statuses={projects.map((project) => project.status)}
                        />
                    ) : (
                        <WarmingUpStatus
                            name={warming.target.name}
                            status={warming.status}
                        />
                    )
                }
                variant="icon"
                className={warming === undefined ? "" : "w-auto gap-1.5 px-2"}
                hideTitle={false}
                panelClassName="w-72 max-w-[calc(100vw-1rem)]"
            >
                {(close) => (
                    <>
                        {first === undefined ? (
                            <p className="px-3 pb-2 text-xs wrap-break-word text-slate-400">
                                {unconfiguredText(
                                    props.filePath,
                                    props.matchingConfigs,
                                )}
                            </p>
                        ) : null}
                        {projects.map((project) => (
                            <ServerSection
                                key={project.key}
                                project={project}
                                showName={!isSingle}
                                close={close}
                                onConfigure={() =>
                                    setDialog({
                                        mode: "edit",
                                        key: project.key,
                                    })
                                }
                            />
                        ))}
                        <div className="my-1 border-t border-slate-800" />
                        <ActionMenuButton
                            onClick={() => {
                                close();
                                setDialog({ mode: "add" });
                            }}
                        >
                            <Plus className="h-4 w-4 text-slate-400" />
                            Add language server
                        </ActionMenuButton>
                        <ActionMenuButton asChild>
                            <Link
                                {...deviceRoute(
                                    props.agent,
                                    "/agents/$deviceName/language-servers",
                                )}
                                search={{
                                    server: logged?.server?.id ?? undefined,
                                }}
                                onClick={close}
                            >
                                <ServerCog className="h-4 w-4 text-slate-400" />
                                Logs and all servers
                            </Link>
                        </ActionMenuButton>
                    </>
                )}
            </ActionMenu>
            {edited === undefined ? null : (
                <LanguageServerConfigDialog
                    mode="edit"
                    initialConfig={edited.config}
                    savedKey={
                        edited.savedConfig === null
                            ? null
                            : {
                                  id: edited.savedConfig.id,
                                  agentId: edited.savedConfig.agentId,
                                  path: edited.savedConfig.path,
                              }
                    }
                    defaultScope={{
                        agentId: props.agent.id,
                        path: edited.target.projectRoot,
                    }}
                    onRestart={
                        edited.liveServerId === null
                            ? null
                            : (config) =>
                                  edited.start(edited.liveServerId, config)
                    }
                    onClose={() => setDialog(null)}
                />
            )}
            {dialog?.mode === "add" ? (
                <LanguageServerConfigDialog
                    mode="add"
                    initialConfig={draftConfigForFile(
                        props.agent.id,
                        props.filePath,
                    )}
                    savedKey={null}
                    defaultScope={{
                        agentId: props.agent.id,
                        path:
                            first?.target.projectRoot ??
                            directoryOfFile(props.filePath),
                    }}
                    onRestart={null}
                    onClose={() => setDialog(null)}
                />
            ) : null}
        </>
    );
}
