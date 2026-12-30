import * as React from "react";
import { Link } from "@tanstack/react-router";
import {
    Braces,
    LoaderCircle,
    MonitorUp,
    Play,
    Plus,
    RotateCcw,
    ServerCog,
    Settings,
    Square,
} from "lucide-react";

import type { Agent } from "#ui/api-client";
import { deviceRoute } from "#ui/browser-route";
import { ActionMenu, ActionMenuButton } from "#ui/components/action-menu";
import { LanguageServerConfigDialog } from "#ui/components/language-server/config-dialog";
import { shortActivityText } from "#ui/language-server/activity";
import { directoryOfFile } from "#ui/language-server/config";
import { fileExtension, guessLanguageId } from "#ui/language-server/files";
import { isWarmingUp, statusText } from "#ui/language-server/status";
import type { EditorLanguageServerStatus } from "#ui/language-server/status";
import type { EditorLanguageServerProject } from "#ui/language-server/use-editor-language-server";
import type { LanguageServerConfig } from "#ui/user-state";
import { cn } from "#ui/utils/cn";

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

/** The toolbar's icon of a settled state: a dot tells the states apart at a glance. */
function SettledStatusIcon(props: {
    status: EditorLanguageServerStatus | null;
}) {
    return (
        <span className="relative" aria-hidden="true">
            <Braces className="h-4 w-4" />
            {props.status === null ? null : (
                <span
                    className={cn(
                        "absolute -right-1 -bottom-1 h-2 w-2 rounded-full ring-2 ring-surface",
                        props.status.type === "stopped" &&
                            props.status.reason === "failed"
                            ? "bg-red-400"
                            : statusTones[props.status.type],
                    )}
                />
            )}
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

/** Menu shown when no language server matched the currently open file. */
function UnconfiguredLanguageServerMenu(props: {
    agent: Agent;
    filePath: string;
    matchingConfigs: readonly LanguageServerConfig[];
}) {
    const [isAdding, setIsAdding] = React.useState(false);
    const ext = fileExtension(props.filePath);

    const description =
        props.matchingConfigs.length > 0
            ? `No project root found for ${props.matchingConfigs.map((c) => c.name).join(", ")}.`
            : ext === null
              ? "No language server configured for this file."
              : `No language server configured for .${ext} files.`;

    return (
        <>
            <ActionMenu
                label="Language server"
                triggerAriaLabel="Language server: Not configured"
                closeAriaLabel="Close language server menu"
                tooltip="Language server: Not configured"
                icon={<SettledStatusIcon status={null} />}
                variant="icon"
                hideTitle={false}
                panelClassName="w-72 max-w-[calc(100vw-1rem)]"
            >
                {(close) => (
                    <>
                        <div className="px-3 pb-2 text-xs text-slate-400">
                            <p className="wrap-break-word">{description}</p>
                        </div>
                        <ActionMenuButton
                            onClick={() => {
                                close();
                                setIsAdding(true);
                            }}
                        >
                            <Plus className="h-4 w-4 text-slate-400" />
                            Add language server
                        </ActionMenuButton>
                        <div className="my-1 border-t border-slate-800" />
                        <ActionMenuButton asChild>
                            <Link
                                {...deviceRoute(
                                    props.agent,
                                    "/agents/$deviceName/language-servers",
                                )}
                                onClick={close}
                            >
                                <ServerCog className="h-4 w-4 text-slate-400" />
                                Logs and all servers
                            </Link>
                        </ActionMenuButton>
                    </>
                )}
            </ActionMenu>
            {isAdding ? (
                <LanguageServerConfigDialog
                    mode="add"
                    initialConfig={draftConfigForFile(
                        props.agent.id,
                        props.filePath,
                    )}
                    savedKey={null}
                    defaultScope={{
                        agentId: props.agent.id,
                        path: directoryOfFile(props.filePath),
                    }}
                    onRestart={null}
                    onClose={() => setIsAdding(false)}
                />
            ) : null}
        </>
    );
}

/**
 * Shows the state of the file's language server in the editor toolbar and offers everything
 * that can be done with it, including adding a custom language server for any file type.
 */
export function EditorLanguageServerMenu(props: {
    agent: Agent;
    filePath: string;
    project: EditorLanguageServerProject | null;
    matchingConfigs: readonly LanguageServerConfig[];
}) {
    const { project } = props;
    const [dialogMode, setDialogMode] = React.useState<"edit" | "add" | null>(
        null,
    );

    if (project === null) {
        return (
            <UnconfiguredLanguageServerMenu
                agent={props.agent}
                filePath={props.filePath}
                matchingConfigs={props.matchingConfigs}
            />
        );
    }

    const name = project.target.name;
    const status = project.status;
    const liveServerId = project.liveServerId;
    const text = statusText(status);
    const problem = project.candidate?.problem ?? null;
    const isStarting = status.type === "starting" && liveServerId === null;

    return (
        <>
            <ReadinessAnnouncement name={name} status={status} />
            <ActionMenu
                label={`${name} language server`}
                triggerAriaLabel={`${name} language server: ${text}`}
                closeAriaLabel="Close language server menu"
                tooltip={`${name} language server: ${text}`}
                icon={
                    isWarmingUp(status) ? (
                        <WarmingUpStatus name={name} status={status} />
                    ) : (
                        <SettledStatusIcon status={status} />
                    )
                }
                variant="icon"
                className={isWarmingUp(status) ? "w-auto gap-1.5 px-2" : ""}
                hideTitle={false}
                panelClassName="w-72 max-w-[calc(100vw-1rem)]"
            >
                {(close) => (
                    <>
                        <div className="px-3 pb-2 text-xs text-slate-400">
                            <p className="wrap-break-word">{text}</p>
                            <p className="mt-1 break-all text-slate-500">
                                {project.target.projectRoot}
                            </p>
                            {liveServerId === null && !project.canStart ? (
                                <p className="mt-1 text-amber-300">
                                    {problem ??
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
                        <div className="my-1 border-t border-slate-800" />
                        <ActionMenuButton
                            onClick={() => {
                                close();
                                setDialogMode("edit");
                            }}
                        >
                            <Settings className="h-4 w-4 text-slate-400" />
                            Configure
                        </ActionMenuButton>
                        <ActionMenuButton
                            onClick={() => {
                                close();
                                setDialogMode("add");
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
                                    server: project.server?.id ?? undefined,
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
            {dialogMode === "edit" ? (
                <LanguageServerConfigDialog
                    mode="edit"
                    initialConfig={project.config}
                    savedKey={
                        project.savedConfig === null
                            ? null
                            : {
                                  id: project.savedConfig.id,
                                  agentId: project.savedConfig.agentId,
                                  path: project.savedConfig.path,
                              }
                    }
                    defaultScope={{
                        agentId: props.agent.id,
                        path: project.target.projectRoot,
                    }}
                    onRestart={
                        liveServerId === null
                            ? null
                            : (config) => project.start(liveServerId, config)
                    }
                    onClose={() => setDialogMode(null)}
                />
            ) : dialogMode === "add" ? (
                <LanguageServerConfigDialog
                    mode="add"
                    initialConfig={draftConfigForFile(
                        props.agent.id,
                        props.filePath,
                    )}
                    savedKey={null}
                    defaultScope={{
                        agentId: props.agent.id,
                        path: project.target.projectRoot,
                    }}
                    onRestart={null}
                    onClose={() => setDialogMode(null)}
                />
            ) : null}
        </>
    );
}
