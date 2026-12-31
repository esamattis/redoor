import * as React from "react";
import { Outlet, getRouteApi } from "@tanstack/react-router";

import { useRememberAgentTabLocation } from "#ui/features/agents/agent-tab-locations.ts";
import { AgentNavigation } from "./agent-navigation.tsx";
import { ApplicationNavigation } from "./application-navigation.tsx";
import { useOpenFileShortcuts } from "#ui/features/editor/open-files/open-file-actions.tsx";
import { useOpenFilesAutoClose } from "./open-files-auto-close.tsx";
import { ContextualTopBar } from "./contextual-top-bar.tsx";
import { GlobalFileImportHandler } from "#ui/features/transfers/global-file-import-handler.tsx";
import { OverlayChromeLayout } from "./overlay-chrome-layout.tsx";
import { ApplicationBottomDrawer } from "./bottom-drawer.tsx";
import { DocumentTitle } from "./document-title.tsx";
import { useOpenPathRequests } from "./open-path-requests.tsx";
import { RouteLoadingIndicator } from "./route-loading-indicator.tsx";
import { SessionActivity } from "./session-activity.tsx";
import { ThemeManager } from "./theme-toggle.tsx";
import { UserStatePersistToast } from "./user-state-persist-toast.tsx";
import { VaultDialog } from "#ui/features/vault/vault-dialog.tsx";
import { useRefreshListener } from "./refresh-listener.ts";
import { useReloadOnServerBuildChange } from "#ui/features/server/use-reload-on-server-build-change.ts";
import { AgentApprovalFrame } from "#ui/features/agents/approvals/agent-approval-frame.tsx";
import { useAgents } from "#ui/features/agents/use-agents.ts";
import { useBrowserLocation } from "#ui/features/files/use-browser-location.ts";
import { useTerminalSessionSync } from "#ui/features/terminal/use-terminals.ts";
import { useEscapeBlursTextControls } from "#ui/utils/use-escape-blur.ts";

const rootRouteApi = getRouteApi("__root__");

/**
 * Frames every authenticated page with the menus, the top bar and the shared tools drawer.
 * It only exists below the `_app` layout route, so everything that needs a valid session,
 * such as the server event connection, starts and stops with it.
 */
export function AppShell() {
    const { api, vault } = rootRouteApi.useRouteContext();

    const [isTerminalFullWindow, setIsTerminalFullWindow] =
        React.useState(false);

    // A full-window terminal would cover the path it just asked to open.
    const openPathRequests = useOpenPathRequests(() =>
        setIsTerminalFullWindow(false),
    );

    useRefreshListener(api, vault, openPathRequests.onOpenPath);
    useReloadOnServerBuildChange();
    useTerminalSessionSync();
    useRememberAgentTabLocation();
    useEscapeBlursTextControls();
    // Here rather than in the sidebar, which mounts twice while the phone drawer is open.
    const openFileShortcutDialog = useOpenFileShortcuts();
    useOpenFilesAutoClose();

    return (
        <ShellFileImportHandler>
            {/* Clipped rather than hidden: an overflow-hidden box can still be scrolled by
                scrollIntoView and focus, which shifts both side menus off the top of the
                window whenever anything inside sticks out past the bottom. */}
            <div className="flex h-dvh flex-col overflow-clip bg-canvas">
                <ThemeManager />
                <DocumentTitle />
                <RouteLoadingIndicator />
                <AgentApprovalFrame>
                    <UserStatePersistToast />
                    {openPathRequests.toast}
                    <SessionActivity />
                    <VaultDialog />
                    {openFileShortcutDialog}
                    <ApplicationNavigation />
                    <OverlayChromeLayout
                        isBottomChromeFullWindow={isTerminalFullWindow}
                        topChrome={<ContextualTopBar />}
                        bottomChrome={
                            <ApplicationBottomDrawer
                                isTerminalFullWindow={isTerminalFullWindow}
                                onTerminalFullWindowChange={
                                    setIsTerminalFullWindow
                                }
                            />
                        }
                    >
                        <Outlet />
                    </OverlayChromeLayout>
                    <AgentNavigation />
                </AgentApprovalFrame>
            </div>
        </ShellFileImportHandler>
    );
}

/**
 * Accepts dropped and pasted files into the directory on screen, but only while its agent
 * is connected and able to write there. It also provides the Paste button's import.
 */
function ShellFileImportHandler(props: { children: React.ReactNode }) {
    const agents = useAgents();
    const browser = useBrowserLocation();

    const agent =
        browser?.entry === "directory"
            ? agents.find((entry) => entry.id === browser.agentId)
            : undefined;

    const destination =
        browser && agent?.status === "connected" && agent.cwd !== null
            ? { agent, path: browser.path }
            : null;

    return (
        <GlobalFileImportHandler destination={destination}>
            {props.children}
        </GlobalFileImportHandler>
    );
}
