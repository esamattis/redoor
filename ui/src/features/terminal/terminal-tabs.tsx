import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import {
    CircleCheck,
    CircleDashed,
    CircleX,
    HardDrive,
    MonitorUp,
    LoaderCircle,
    MoreHorizontal,
    Plus,
    RotateCcw,
    X,
} from "lucide-react";
import type { TerminalActivity } from "#bindings/TerminalActivity";
import type { Agent } from "#ui/api/api-client.ts";
import type { TerminalState, TerminalTabSnapshot } from "./terminal-session.ts";
import type {
    ActiveTerminalTarget,
    TerminalCreationTarget,
} from "./terminal-sessions.ts";
import { ActionMenu, ActionMenuButton } from "#ui/components/action-menu.tsx";
import { IconButton } from "#ui/components/icon-button.tsx";
import { SortableItem, SortableList } from "#ui/components/sortable-list.tsx";
import { Tab, TabList } from "#ui/components/tabs.tsx";
import { terminalSessionsQueryOptions } from "./terminal-queries.ts";
import { useCommandHints, withHints } from "#ui/state/keybindings.ts";
import type { ItemMove } from "#ui/utils/reorder.ts";

const rootRouteApi = getRouteApi("__root__");

/** Gives each terminal tab its own concise lifecycle label and color. */
function getTerminalStatus(state: TerminalState) {
    if (state.type === "connected") {
        return { label: "Connected", color: "text-emerald-400" };
    }

    if (state.type === "disconnected") {
        return { label: "Disconnected", color: "text-amber-400" };
    }

    if (state.type === "taken_over") {
        return { label: "Open in another window", color: "text-slate-400" };
    }

    if (state.type === "reconnecting") {
        return { label: "Reconnecting", color: "text-amber-400" };
    }

    // A restored tab attaches only once it is shown, so it is waiting, not connecting.
    if (state.type === "not_started") {
        return { label: "Not attached", color: "text-slate-500" };
    }

    return { label: "Connecting", color: "text-slate-400" };
}

/** Renders terminal-tab controls while keeping panel lifecycle state local to the parent. */
export function TerminalTabActions(props: {
    agents: Agent[];
    activeTarget: ActiveTerminalTarget | null;
    isPickerOpen: boolean;
    tabs: readonly TerminalTabSnapshot[];
    activeTabId: number | null;
    onCreate: (target: TerminalCreationTarget) => void;
    onPickerOpenChange: (isOpen: boolean) => void;
    onClose: (tabId: number) => void;
    onMove: (move: ItemMove) => void;
    onRestart: (tabId: number) => void;
    /** `focusShell` is set for pointer clicks, which move the keyboard into the shell. */
    onSelect: (tabId: number, focusShell: boolean) => void;
}) {
    const openHints = useCommandHints("terminal.open");
    const focusHints = useCommandHints("terminal.focus");
    const listRef = React.useRef<HTMLDivElement>(null);
    const { api } = rootRouteApi.useRouteContext();
    // The same list the tabs are restored from; the server refreshes it when activity changes.
    const sessions = useQuery(terminalSessionsQueryOptions(api)).data?.sessions;

    const availableAgents = props.agents.filter(
        (agent) => agent.status === "connected" && agent.cwd !== null,
    );

    return (
        <div className="flex min-w-max max-w-none items-center gap-1">
            <SortableList
                itemIds={props.tabs.map((tab) => String(tab.id))}
                orientation="horizontal"
                label="Terminal tabs"
                listRef={listRef}
                getItemLabel={(itemId) =>
                    props.tabs.find((tab) => String(tab.id) === itemId)
                        ?.title ?? itemId
                }
                onMove={props.onMove}
            >
                <TabList
                    ref={listRef}
                    aria-label="Terminal tabs"
                    className="flex min-h-8 min-w-px items-center gap-1"
                >
                    {props.tabs.map((tab) => (
                        <TerminalTabControl
                            key={tab.id}
                            tab={tab}
                            activity={
                                sessions?.find(
                                    (session) => session.id === tab.sessionId,
                                )?.activity ?? null
                            }
                            isActive={tab.id === props.activeTabId}
                            onClose={props.onClose}
                            onRestart={props.onRestart}
                            onSelect={props.onSelect}
                        />
                    ))}
                </TabList>
            </SortableList>
            {props.activeTarget ? (
                <IconButton
                    type="button"
                    label="New terminal"
                    tooltip={withHints(
                        `New terminal in ${props.activeTarget.agent.name}`,
                        [...openHints, ...focusHints],
                    )}
                    variant="ghost"
                    size="lg"
                    className="shrink-0"
                    onClick={() => {
                        if (props.activeTarget) {
                            props.onCreate(props.activeTarget);
                        }
                    }}
                >
                    <Plus className="h-4 w-4" aria-hidden="true" />
                </IconButton>
            ) : null}
            <ActionMenu
                label="Choose device for new terminal"
                title="New terminal"
                closeAriaLabel="Close device picker"
                hideTitle={false}
                tooltip={
                    props.activeTarget
                        ? "New terminal on another device"
                        : withHints("Choose device for new terminal", openHints)
                }
                icon={<MoreHorizontal className="h-4 w-4" />}
                variant="icon"
                isOpen={props.isPickerOpen}
                onOpenChange={props.onPickerOpenChange}
            >
                {(close) => (
                    <>
                        {availableAgents.map((agent) => (
                            <ActionMenuButton
                                key={agent.id}
                                onClick={() => {
                                    if (agent.cwd === null) {
                                        return;
                                    }

                                    props.onCreate({ agent, cwd: agent.cwd });
                                    close();
                                }}
                            >
                                <HardDrive className="h-4 w-4 shrink-0 text-slate-500" />
                                <span className="truncate">{agent.name}</span>
                            </ActionMenuButton>
                        ))}
                        {availableAgents.length === 0 ? (
                            <p className="px-3 py-2 text-sm text-slate-500">
                                No connected devices
                            </p>
                        ) : null}
                    </>
                )}
            </ActionMenu>
        </div>
    );
}

/** Keeps sorting, activation, and lifecycle controls together for one terminal tab. */
function TerminalTabControl(props: {
    tab: TerminalTabSnapshot;
    /** What the shell does now, `null` until the server listed the session. */
    activity: TerminalActivity | null;
    isActive: boolean;
    onClose: (tabId: number) => void;
    onRestart: (tabId: number) => void;
    /** `focusShell` is set for pointer clicks, which move the keyboard into the shell. */
    onSelect: (tabId: number, focusShell: boolean) => void;
}) {
    const status = getTerminalStatus(props.tab.state);

    return (
        <SortableItem id={String(props.tab.id)}>
            {(item) => (
                <div
                    {...item.dragProps}
                    ref={item.setNodeRef}
                    style={item.style}
                    aria-label={`Terminal tab ${props.tab.title}`}
                    className={`flex shrink-0 items-center overflow-hidden rounded-md border transition-colors ${
                        item.isDragging ? "opacity-70" : ""
                    } ${
                        item.isOver && !item.isDragging
                            ? "ring-1 ring-blue-400/60"
                            : ""
                    } ${
                        props.isActive
                            ? "border-blue-500/50 bg-slate-700 shadow-[0_0_0_1px_rgba(59,130,246,0.12)]"
                            : "border-slate-700 bg-slate-900"
                    }`}
                >
                    <Tab
                        id={`terminal-tab-${props.tab.id}`}
                        aria-label={props.tab.title}
                        tooltip={
                            <TerminalTabDetails
                                title={props.tab.title}
                                startDir={props.tab.cwd}
                                activity={props.activity}
                            />
                        }
                        selected={props.isActive}
                        aria-controls={`terminal-panel-${props.tab.id}`}
                        // A pointer click has a click count, while the tab list's arrow keys
                        // and Enter or Space click with none: those keep focus in the tab
                        // list so the keyboard can go on moving through the tabs.
                        onClick={(event) =>
                            props.onSelect(props.tab.id, event.detail > 0)
                        }
                        className={`flex h-8 items-center gap-2 px-2.5 text-xs font-medium transition-colors ${props.isActive ? "text-slate-100" : "text-slate-400 hover:bg-tint hover:text-slate-200"}`}
                    >
                        <span className="max-w-36 truncate whitespace-nowrap">
                            {props.tab.agent.name}
                        </span>
                        <span className="inline-flex min-w-5 items-center justify-center rounded-full bg-slate-950/70 px-1.5 py-0.5 text-[10px] leading-none tabular-nums text-slate-300">
                            {props.tab.agentTerminalNumber}
                        </span>
                        <span
                            role="status"
                            aria-label={`${props.tab.title}: ${status.label}`}
                            title={status.label}
                            className={status.color}
                        >
                            {props.tab.state.type === "connected" ? (
                                <CircleCheck className="h-3.5 w-3.5" />
                            ) : props.tab.state.type === "disconnected" ? (
                                <CircleX className="h-3.5 w-3.5" />
                            ) : props.tab.state.type === "taken_over" ? (
                                <MonitorUp className="h-3.5 w-3.5" />
                            ) : props.tab.state.type === "not_started" ? (
                                <CircleDashed className="h-3.5 w-3.5" />
                            ) : (
                                <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                            )}
                        </span>
                    </Tab>
                    {props.tab.state.type === "disconnected" ? (
                        <IconButton
                            type="button"
                            label={`Restart ${props.tab.title}`}
                            onClick={() => props.onRestart(props.tab.id)}
                            className="h-8 w-7 border-l border-slate-700 text-blue-400 transition-colors hover:bg-blue-500/10 hover:text-blue-300"
                        >
                            <RotateCcw className="h-3.5 w-3.5" />
                        </IconButton>
                    ) : null}
                    <IconButton
                        type="button"
                        label={`Close ${props.tab.title}`}
                        onClick={() => props.onClose(props.tab.id)}
                        className="h-8 w-7 border-l border-slate-700 text-slate-500 transition-colors hover:bg-tint hover:text-slate-200"
                    >
                        <X className="h-3.5 w-3.5" />
                    </IconButton>
                </div>
            )}
        </SortableItem>
    );
}

/**
 * The tab's tooltip: what runs in the shell and where, so a user can find the right tab
 * among several shells of one device without switching to each. The directory falls back to
 * the start directory until the agent reported a live one.
 */
function TerminalTabDetails(props: {
    title: string;
    startDir: string;
    activity: TerminalActivity | null;
}) {
    const shellTitle = props.activity?.title ?? null;

    const switchHints = [
        ...useCommandHints("terminal.previousTab"),
        ...useCommandHints("terminal.nextTab"),
    ];

    return (
        <span className="flex max-w-[min(20rem,calc(100vw-2.5rem))] flex-col gap-1 text-left">
            <span className="font-semibold">{props.title}</span>
            <TerminalTabDetail label="Running">
                {props.activity?.command ?? "Shell prompt"}
            </TerminalTabDetail>
            <TerminalTabDetail label="Directory">
                {props.activity?.current_dir ?? props.startDir}
            </TerminalTabDetail>
            {shellTitle !== null && shellTitle !== props.title ? (
                <TerminalTabDetail label="Title">
                    {shellTitle}
                </TerminalTabDetail>
            ) : null}
            {/* The tabs are where switching is learned, and the keys work from the shell. */}
            {switchHints.length === 0 ? null : (
                <span className="opacity-70">
                    Switch tabs: {switchHints.join(" / ")}
                </span>
            )}
        </span>
    );
}

/** One labelled line of the tab tooltip; long paths and commands wrap anywhere. */
function TerminalTabDetail(props: {
    label: string;
    children: React.ReactNode;
}) {
    return (
        <span className="block break-all">
            <span className="opacity-70">{props.label}: </span>
            <span className="font-mono">{props.children}</span>
        </span>
    );
}
