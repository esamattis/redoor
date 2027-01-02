import * as React from "react";
import { useVaultSession } from "#ui/features/vault/vault-dialog.tsx";
import { useMutation } from "@tanstack/react-query";
import { getRouteApi, Link, useRouter } from "@tanstack/react-router";
import { useAtomValue } from "jotai";
import {
    ArrowLeftRight,
    Ellipsis,
    Home,
    KeyRound,
    LockKeyhole,
    LockOpen,
    LoaderCircle,
    LogOut,
    MonitorSmartphone,
    FileText,
    RefreshCw,
    ScrollText,
    SlidersHorizontal,
    UserRound,
    Users,
    X,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";

import type { Agent } from "#ui/api/api-client.ts";
import { browserRoute } from "#ui/state/browser-route.ts";
import { ActionMenu, ActionMenuButton } from "#ui/components/action-menu.tsx";
import { ChangePasswordFlow } from "#ui/features/account/change-password-dialog.tsx";
import {
    SignedInUser,
    useCurrentUser,
} from "#ui/features/account/signed-in-user.tsx";
import { AgentStatusDot } from "#ui/features/agents/agent-status-dot.tsx";
import { Button } from "#ui/components/button.tsx";
import { IconButton, IconLinkButton } from "#ui/components/icon-button.tsx";
import { RestartDialog } from "#ui/components/restart-button.tsx";
import { SidebarModeToggle } from "./sidebar-mode-toggle.tsx";
import { SideMenu, SideMenuCloseButton } from "./side-menu.tsx";
import { SortableItem, SortableList } from "#ui/components/sortable-list.tsx";
import { Tooltip } from "#ui/components/tooltip.tsx";
import { useCloseSideMenu } from "#ui/state/side-menu-state.ts";
import {
    SidebarFilesSplitHandle,
    useSidebarFilesSplit,
} from "./sidebar-files-split.tsx";
import { useAgents } from "#ui/features/agents/use-agents.ts";
import { useBrowserLocation } from "#ui/features/files/use-browser-location.ts";
import { useBeginServerRestart } from "#ui/features/server/use-server-restart.ts";
import { useIsDesktopApp } from "#ui/features/server/use-desktop-app.ts";
import { cn } from "#ui/utils/cn.ts";
import { useIsBelowBreakpoint } from "#ui/utils/use-breakpoint.ts";
import {
    isOpenFileShown,
    useCloseOpenFiles,
} from "#ui/features/editor/open-files/open-file-actions.tsx";
import { useCommandHints } from "#ui/state/keybindings.ts";
import { changedFilesOutlineAtom } from "#ui/features/git/changes/changed-files-outline.tsx";
import { ChangedFiles } from "#ui/features/git/changes/changed-files-list.tsx";
import {
    getOpenFileParentLabels,
    isPreviewOpenFile,
    openFile,
} from "#ui/features/editor/open-files/open-files-state.ts";
import {
    getOpenFileKey,
    reorderOpenFiles,
} from "#ui/features/editor/open-files/open-file-list.ts";
import { useUserState } from "#ui/state/user-state.ts";
import type { OpenFile } from "#ui/state/user-state.ts";

const rootRouteApi = getRouteApi("__root__");

/**
 * Describes one application destination once, so the desktop rail and the phone bar cannot
 * disagree about where the menu leads or what each icon is called.
 */
type NavigationItem = {
    to:
        | "/"
        | "/agents"
        | "/logs"
        | "/transfers"
        | "/settings/tokens"
        | "/settings/sessions"
        | "/settings/vault"
        | "/settings/preferences";
    /** Short visible name, shown as the tooltip because the icon has no text beside it. */
    label: string;
    /** Accessible name; the existing names stay so tests and screen readers keep working. */
    ariaLabel: string;
    icon: LucideIcon;
    /** Whether only the destination itself, and not its children, marks the link current. */
    exact: boolean;
    /**
     * Whether the phone bar shows the destination as a button. A phone-width row fits only a
     * few icons at a comfortable tap size, so the less visited destinations go in More.
     */
    inPhoneBar: boolean;
};

const navigationItems: ReadonlyArray<NavigationItem> = [
    {
        to: "/",
        label: "Home",
        ariaLabel: "Server home",
        icon: Home,
        exact: true,
        inPhoneBar: true,
    },
    {
        to: "/agents",
        label: "Devices",
        ariaLabel: "Manage devices",
        icon: Users,
        exact: true,
        inPhoneBar: true,
    },
    {
        to: "/logs",
        label: "Server logs",
        ariaLabel: "Server logs",
        icon: ScrollText,
        exact: true,
        inPhoneBar: false,
    },
    // The history page has no children today, but keeps highlighting if one is added.
    {
        to: "/transfers",
        label: "Transfers",
        ariaLabel: "Transfers",
        icon: ArrowLeftRight,
        exact: false,
        inPhoneBar: true,
    },
    {
        to: "/settings/tokens",
        label: "Access tokens",
        ariaLabel: "Manage access tokens",
        icon: KeyRound,
        // Stays highlighted on a token's edit page.
        exact: false,
        inPhoneBar: false,
    },
    {
        to: "/settings/sessions",
        label: "Sessions",
        ariaLabel: "Manage browser sessions",
        icon: MonitorSmartphone,
        exact: true,
        inPhoneBar: false,
    },
    {
        to: "/settings/vault",
        label: "Vault",
        ariaLabel: "Manage vault",
        icon: LockKeyhole,
        exact: true,
        inPhoneBar: true,
    },
    {
        to: "/settings/preferences",
        label: "Preferences",
        ariaLabel: "Preferences",
        icon: SlidersHorizontal,
        exact: true,
        inPhoneBar: false,
    },
];

/** The destinations of this server; the desktop app has no sessions for the user to manage. */
function useNavigationItems(): ReadonlyArray<NavigationItem> {
    const isDesktopApp = useIsDesktopApp();

    return isDesktopApp
        ? navigationItems.filter((item) => item.to !== "/settings/sessions")
        : navigationItems;
}

/** Places application-level destinations in the shared left-side presentation. */
export function ApplicationNavigation() {
    return (
        <SideMenu
            menu="application"
            placement="left"
            label="Application menu"
            flush
            closeButtonInContent
        >
            <ApplicationMenu />
        </SideMenu>
    );
}

/**
 * Gives open files the menu's space and compresses the destinations into icons. Wide
 * windows put them in a rail beside the open files; phones put them in a bar along the
 * bottom,
 * within thumb reach, with restart and logout behind a menu so a stray tap cannot hit them.
 * One tree switches between the two, so both share the destinations and the open files list.
 */
function ApplicationMenu() {
    const isCompact = useIsBelowBreakpoint("lg");
    const [isRestartOpen, setIsRestartOpen] = React.useState(false);
    const openRestart = () => setIsRestartOpen(true);
    const [isPasswordOpen, setIsPasswordOpen] = React.useState(false);
    const openPassword = () => setIsPasswordOpen(true);

    return (
        <nav
            aria-label="Application"
            className={cn(
                "flex min-h-0 flex-1",
                isCompact ? "flex-col" : "flex-row",
            )}
        >
            {isCompact ? (
                <>
                    {/* The wordmark gives way in a phone-width persistent sidebar, where
                        the logo and toggle alone fill the header. */}
                    <div className="@container flex items-center gap-1.5 px-3 pt-3.5 pb-2">
                        <span className="mr-auto flex min-w-0 items-center gap-2 text-slate-100">
                            <Logo className="h-8 w-8" />
                            <span className="hidden truncate text-lg font-semibold tracking-tight @[15rem]:block">
                                Redoor
                            </span>
                        </span>
                        <SidebarModeToggle />
                        <SideMenuCloseButton />
                    </div>
                    <SidebarFiles isCompact className="px-3" />
                    <NavigationBar
                        onRestart={openRestart}
                        onChangePassword={openPassword}
                    />
                </>
            ) : (
                <>
                    <NavigationRail
                        onRestart={openRestart}
                        onChangePassword={openPassword}
                    />
                    <div className="flex min-w-0 flex-1 flex-col pt-3.5 pr-2 pb-2.5 pl-2.5">
                        {/* The wordmark gives way when a narrowed sidebar has room only
                            for the toggle, rather than shrinking to an ellipsis. */}
                        <div className="@container flex items-center justify-end gap-1.5 pb-2.5">
                            <span className="mr-auto hidden pl-1 text-sm font-semibold tracking-tight text-slate-100 @[9rem]:block">
                                Redoor
                            </span>
                            <SidebarModeToggle />
                            <SideMenuCloseButton />
                        </div>
                        <SidebarFiles isCompact={false} />
                    </div>
                </>
            )}
            <ServerRestartDialog
                isOpen={isRestartOpen}
                onClose={() => setIsRestartOpen(false)}
            />
            <ChangePasswordFlow
                isOpen={isPasswordOpen}
                onClose={() => setIsPasswordOpen(false)}
            />
        </nav>
    );
}

/** Keeps every destination one click away on wide windows while taking only an icon's width. */
function NavigationRail(props: {
    onRestart: () => void;
    onChangePassword: () => void;
}) {
    const items = useNavigationItems();
    const isDesktopApp = useIsDesktopApp();

    return (
        <div className="flex w-[52px] shrink-0 flex-col items-center gap-1 border-r border-slate-800 bg-canvas/40 pt-3.5 pb-2.5">
            <Logo className="mb-2 h-8 w-8" />
            {items.map((item) => (
                <NavigationLink key={item.to} item={item} className="h-9 w-9" />
            ))}
            <div className="flex-1" />
            {isDesktopApp ? null : (
                <AccountMenu onChangePassword={props.onChangePassword} />
            )}
            <IconButton
                type="button"
                label="Restart server"
                variant="ghost"
                size="xl"
                onClick={props.onRestart}
            >
                <RefreshCw className="h-4 w-4" aria-hidden="true" />
            </IconButton>
            {isDesktopApp ? null : <LogoutButton />}
        </div>
    );
}

/** The rail's way out, left out of the desktop app, which could only sign in again. */
function LogoutButton() {
    const logout = useLogout();

    return (
        <IconButton
            type="button"
            label={logout.isPending ? "Logging out…" : "Log out"}
            variant="ghost"
            size="xl"
            onClick={() => logout.mutate()}
            disabled={logout.isPending}
            className="disabled:cursor-wait"
        >
            {logout.isPending ? (
                <LoaderCircle
                    className="h-4 w-4 animate-spin"
                    aria-hidden="true"
                />
            ) : (
                <LogOut className="h-4 w-4" aria-hidden="true" />
            )}
        </IconButton>
    );
}

/**
 * Lines up the most used destinations along the bottom of the phone drawer, with the rest in
 * the More menu so the icons keep a comfortable tap size. Restart and logout sit behind More
 * too, because unlike the destinations, a mistaken tap on them costs the user their session
 * or interrupts every device's transfers.
 */
function NavigationBar(props: {
    onRestart: () => void;
    onChangePassword: () => void;
}) {
    const items = useNavigationItems();
    const isDesktopApp = useIsDesktopApp();
    const closeMenu = useCloseSideMenu();
    const barItems = items.filter((item) => item.inPhoneBar);
    const moreItems = items.filter((item) => !item.inPhoneBar);

    // One column per bar destination plus More, so every button stays on the one bottom row.
    return (
        <div className="grid grid-cols-5 gap-0.5 border-t border-slate-800 p-2">
            {barItems.map((item) => (
                <NavigationLink
                    key={item.to}
                    item={item}
                    className="h-10 w-full"
                    tooltipClassName="min-w-0"
                />
            ))}
            <ActionMenu
                label="More"
                title="More actions"
                closeAriaLabel="Close more actions"
                variant="icon"
                icon={<Ellipsis className="h-4 w-4" aria-hidden="true" />}
                className="h-10 w-full"
            >
                {(close) => (
                    <>
                        {moreItems.map((item) => (
                            <ActionMenuButton key={item.to} asChild>
                                <Link
                                    to={item.to}
                                    aria-label={item.ariaLabel}
                                    activeOptions={{ exact: item.exact }}
                                    className="aria-[current=page]:bg-tint-strong"
                                    onClick={() => {
                                        // The drawer covers the page on phones, so both go.
                                        close();
                                        closeMenu();
                                    }}
                                >
                                    <item.icon
                                        className="h-4 w-4"
                                        aria-hidden="true"
                                    />
                                    {item.label}
                                </Link>
                            </ActionMenuButton>
                        ))}
                        <div className="my-1 border-t border-slate-800" />
                        {isDesktopApp ? null : (
                            <AccountMenuEntries
                                close={close}
                                onChangePassword={props.onChangePassword}
                            />
                        )}
                        <ActionMenuButton
                            onClick={() => {
                                // The confirmation lives outside the menu, so closing it first
                                // does not take the dialog down with it.
                                close();
                                props.onRestart();
                            }}
                        >
                            <RefreshCw className="h-4 w-4" aria-hidden="true" />
                            Restart server
                        </ActionMenuButton>
                        {isDesktopApp ? null : <LogoutMenuEntry />}
                    </>
                )}
            </ActionMenu>
        </div>
    );
}

/** Log out in the phone's More menu; see `LogoutButton`. */
function LogoutMenuEntry() {
    const logout = useLogout();

    return (
        <ActionMenuButton
            onClick={() => logout.mutate()}
            disabled={logout.isPending}
        >
            {logout.isPending ? (
                <LoaderCircle
                    className="h-4 w-4 animate-spin"
                    aria-hidden="true"
                />
            ) : (
                <LogOut className="h-4 w-4" aria-hidden="true" />
            )}
            {logout.isPending ? "Logging out…" : "Log out"}
        </ActionMenuButton>
    );
}

/** Who is signed in and, for a config file password, the password change. */
function AccountMenuEntries(props: {
    close: () => void;
    onChangePassword: () => void;
}) {
    const user = useCurrentUser();

    return (
        <>
            {user ? <SignedInUser user={user} className="px-3 py-2" /> : null}
            {user?.method === "password" ? (
                <ActionMenuButton
                    onClick={() => {
                        // The dialog lives outside the menu, so closing the menu first does
                        // not take the dialog down with it.
                        props.close();
                        props.onChangePassword();
                    }}
                >
                    <KeyRound className="h-4 w-4" aria-hidden="true" />
                    Change password
                </ActionMenuButton>
            ) : null}
        </>
    );
}

/**
 * The rail's account button: who is signed in and, for a config file password, the
 * password change. Several people can sign in to the same account, so the menu says which
 * one this browser is.
 */
function AccountMenu(props: { onChangePassword: () => void }) {
    const user = useCurrentUser();

    return (
        <ActionMenu
            label="Account"
            title="Account"
            closeAriaLabel="Close account menu"
            variant="icon"
            tooltip={user ? `Signed in as ${user.name}` : "Account"}
            icon={<UserRound className="h-4 w-4" aria-hidden="true" />}
            className="h-9 w-9"
        >
            {(close) => (
                <AccountMenuEntries
                    close={close}
                    onChangePassword={props.onChangePassword}
                />
            )}
        </ActionMenu>
    );
}

/**
 * The vault destination's look while the vault is unlocked in this browser: an open lock in
 * the warning color, so an unlocked vault on a shared or unattended screen is noticed.
 */
function useVaultIndicator(item: NavigationItem) {
    const { state } = useVaultSession();

    const unlocked =
        item.to === "/settings/vault" && state.status === "unlocked";

    return unlocked
        ? {
              icon: LockOpen,
              label: `${item.ariaLabel} (unlocked)`,
              tooltip: `${item.label}: unlocked`,
              className: "text-amber-300",
          }
        : {
              icon: item.icon,
              label: item.ariaLabel,
              tooltip: item.label,
              className: null,
          };
}

/** Renders one destination as an icon whose tooltip names it, marking the current page. */
function NavigationLink(props: {
    item: NavigationItem;
    className: string;
    tooltipClassName?: string;
}) {
    const closeMenu = useCloseSideMenu();
    const shown = useVaultIndicator(props.item);
    const Icon = shown.icon;

    return (
        <IconLinkButton
            to={props.item.to}
            label={shown.label}
            tooltip={shown.tooltip}
            tooltipClassName={props.tooltipClassName}
            activeOptions={{ exact: props.item.exact }}
            variant="ghost"
            onClick={closeMenu}
            className={cn(
                "aria-[current=page]:bg-tint-strong aria-[current=page]:text-slate-100",
                props.className,
                shown.className,
            )}
        >
            <Icon className="h-4 w-4" aria-hidden="true" />
        </IconLinkButton>
    );
}

/** Shows the product mark in both themes; it is decorative because Home is a link beside it. */
function Logo(props: { className: string }) {
    return (
        <span
            className={cn("relative shrink-0", props.className)}
            aria-hidden="true"
        >
            <img
                src="/logo-dark-transparent.svg"
                alt=""
                className="theme-logo-dark absolute inset-0 h-full w-full"
            />
            <img
                src="/logo-light-transparent.svg"
                alt=""
                className="theme-logo-light absolute inset-0 h-full w-full"
            />
        </span>
    );
}

/**
 * Restarts the server process and waits for the replacement before closing. It is shared by
 * the rail button and the phone's More menu, and is kept outside that menu so the
 * confirmation survives the menu closing.
 */
function ServerRestartDialog(props: { isOpen: boolean; onClose: () => void }) {
    const { api } = rootRouteApi.useRouteContext();
    const isDesktopApp = useIsDesktopApp();
    const beginServerRestart = useBeginServerRestart();
    const waitForReplacement = React.useRef<() => Promise<void>>(null);

    return (
        <RestartDialog
            isOpen={props.isOpen}
            onClose={props.onClose}
            target="server"
            description={
                isDesktopApp
                    ? "The server inside the app restarts and this window reconnects by itself. Terminals keep running; transfers in progress are interrupted."
                    : "The server will restart and re-read its configuration. Connected agents reconnect automatically. In-flight transfers and terminals are interrupted."
            }
            restart={() => {
                waitForReplacement.current = beginServerRestart();

                return api.restartServer();
            }}
            waitUntilReady={async () => {
                await waitForReplacement.current?.();
            }}
        />
    );
}

/**
 * Ends the session and reloads into the login page, so no cached server state or open
 * socket outlives the user's credentials. The vault is locked first, in every tab and
 * including the key kept in this browser and its server secret, because logging out is how
 * a user leaves a shared browser and the next person to sign in must not find the vault
 * already open. The server deletes the session's secrets on logout too, in case this lock
 * fails.
 */
function useLogout() {
    const { api, queryClient, vault } = rootRouteApi.useRouteContext();
    const router = useRouter();

    return useMutation({
        mutationFn: async () => {
            await vault.lock();

            return api.logout();
        },
        onSuccess: () => {
            queryClient.clear();
            window.location.replace(
                router.buildLocation({ to: "/login" }).href,
            );
        },
    });
}

/**
 * Stacks the open files and the changed files of the diff on screen. Each list scrolls on its
 * own and they share the column's height, so a long list of either never pushes the other
 * out of reach. The open files first take only the room their rows need, up to half the
 * column, and a draggable split lets the user give either list more.
 */
function SidebarFiles(props: { isCompact: boolean; className?: string }) {
    const outline = useAtomValue(changedFilesOutlineAtom);
    const split = useSidebarFilesSplit();
    const { containerRef, openFilesRef } = split;

    return (
        <div
            ref={containerRef}
            className={cn("flex min-h-0 flex-1 flex-col pb-2", props.className)}
        >
            <OpenFiles
                isCompact={props.isCompact}
                rootRef={openFilesRef}
                // Without changed files below, the open files may use the whole column. A
                // dragged split keeps room for the header, a row and the shortcut tip, since a
                // small share of a short column would hide every row.
                className={
                    outline === null
                        ? undefined
                        : split.percent === null
                          ? "max-h-1/2"
                          : "min-h-32"
                }
                style={
                    outline === null || split.percent === null
                        ? undefined
                        : { flex: `0 1 ${String(split.percent)}%` }
                }
            />
            {outline === null ? null : (
                <>
                    <SidebarFilesSplitHandle
                        split={split}
                        isCompact={props.isCompact}
                    />
                    <ChangedFiles
                        outline={outline}
                        isCompact={props.isCompact}
                    />
                </>
            )}
        </div>
    );
}

/**
 * Lists open files so they stay available from every route. The section stays visible
 * while empty because open files are the column's main content, and a blank column would
 * not tell the user how to fill it. Closing a file with unsaved edits asks first.
 */
function OpenFiles(props: {
    isCompact: boolean;
    /** Lets the split measure the section when a drag starts from its automatic size. */
    rootRef: React.Ref<HTMLDivElement>;
    className?: string;
    style?: React.CSSProperties;
}) {
    const { rootRef } = props;
    const [userState, setUserState] = useUserState();
    const agents = useAgents();
    const listRef = React.useRef<HTMLUListElement>(null);
    const openFiles = userState.openFiles;
    const agentsById = new Map(agents.map((agent) => [agent.id, agent]));
    const closer = useCloseOpenFiles();
    const browser = useBrowserLocation();
    const parentLabels = getOpenFileParentLabels(openFiles);
    const { editor } = rootRouteApi.useRouteContext();

    // Buffers loaded in this page know their unsaved state at once; the others are known
    // from their last write, recorded in the open files list.
    const bufferStatuses = React.useSyncExternalStore(
        editor.subscribe,
        editor.getSnapshot,
    );

    // Clear keeps the file on screen, since the user is still working on it.
    const clearable = openFiles.filter(
        (file) => !isOpenFileShown(browser, file),
    );

    const move = (itemMove: { activeId: string; overId: string }) => {
        setUserState((current) => {
            const reordered = reorderOpenFiles(current.openFiles, itemMove);

            if (reordered === current.openFiles) {
                return current;
            }

            return { ...current, openFiles: reordered };
        });
    };

    const promote = (promoted: OpenFile) => {
        setUserState((current) => {
            const next = openFile(current.openFiles, promoted);

            if (next === current.openFiles) {
                return current;
            }

            return { ...current, openFiles: next };
        });
    };

    return (
        <div
            ref={rootRef}
            className={cn("flex min-h-0 shrink flex-col", props.className)}
            style={props.style}
        >
            <div className="flex min-h-7 shrink-0 items-center justify-between gap-2 py-1 pl-1">
                <span className="flex items-center gap-1.5 text-xs font-medium tracking-wide text-slate-500 uppercase">
                    Open files
                    {openFiles.length > 0 ? (
                        <span
                            className="rounded-full bg-tint-strong px-1.5 text-[10px] leading-4 tracking-normal text-slate-300"
                            aria-label={`${openFiles.length} open`}
                        >
                            {openFiles.length}
                        </span>
                    ) : null}
                </span>
                {clearable.length > 0 ? (
                    <Button
                        type="button"
                        variant="subtle"
                        aria-label="Close other open files"
                        tooltip="Close all open files except the one on screen"
                        onClick={() => closer.requestClose(clearable)}
                        className="px-1 py-0.5 text-xs font-normal text-slate-500 hover:text-slate-200"
                    >
                        Clear
                    </Button>
                ) : null}
            </div>
            {openFiles.length === 0 ? (
                <p className="mt-1 flex flex-col items-center gap-2 rounded-lg border border-dashed border-slate-700 px-3 py-4 text-center text-xs text-slate-500">
                    <FileText
                        className="h-4 w-4 text-slate-400"
                        aria-hidden="true"
                    />
                    No open files — open a file in the editor to list it here
                </p>
            ) : (
                <SortableList
                    itemIds={openFiles.map((file) => getOpenFileKey(file))}
                    orientation="vertical"
                    label="Open files"
                    listRef={listRef}
                    getItemLabel={(itemId) =>
                        openFiles.find(
                            (file) => getOpenFileKey(file) === itemId,
                        )?.name ?? itemId
                    }
                    onMove={move}
                >
                    {/* Positioned so absolutely placed screen reader labels in the rows are
                        clipped by the list instead of making the whole shell scrollable. */}
                    <ul
                        ref={listRef}
                        aria-label="Open files"
                        className="relative mt-1 flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto"
                    >
                        {openFiles.map((file) => (
                            <OpenFileRow
                                key={getOpenFileKey(file)}
                                file={file}
                                parentLabel={
                                    parentLabels.get(getOpenFileKey(file)) ??
                                    null
                                }
                                agent={agentsById.get(file.agentId)}
                                isDirty={
                                    bufferStatuses.get(getOpenFileKey(file))
                                        ?.isDirty ?? file.dirty === true
                                }
                                isCompact={props.isCompact}
                                onClose={(closed) =>
                                    closer.requestClose([closed])
                                }
                                onPromote={promote}
                            />
                        ))}
                    </ul>
                </SortableList>
            )}
            {/* Switching needs a keyboard, so phones, which seldom have one, skip the tip. */}
            {openFiles.length > 1 && !props.isCompact ? (
                <OpenFileShortcutTip />
            ) : null}
            {closer.dialog}
        </div>
    );
}

/** One key chord drawn as a small keycap, so the tip reads at a glance. */
function KeyCap(props: { children: React.ReactNode }) {
    return (
        <kbd className="rounded border border-slate-700 bg-tint px-1 font-sans text-[10px] leading-4 text-slate-400">
            {props.children}
        </kbd>
    );
}

/**
 * Shows the open-files keys under the list, where they are learned. Only the first key of each
 * command is shown, since listing the arrow alternatives too made a cluttered line.
 */
function OpenFileShortcutTip() {
    const next = useCommandHints("openFiles.next").slice(0, 1);
    const previous = useCommandHints("openFiles.previous").slice(0, 1);
    const close = useCommandHints("openFiles.close").slice(0, 1);

    const tips = [
        { label: "switch", keys: [...next, ...previous] },
        { label: "close", keys: close },
    ].filter((tip) => tip.keys.length > 0);

    return tips.length === 0 ? null : (
        <p className="mt-2 flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 px-1 text-[11px] text-slate-500">
            {tips.map((tip) => (
                <span key={tip.label} className="flex items-center gap-1">
                    {tip.keys.map((key) => (
                        <KeyCap key={key}>{key}</KeyCap>
                    ))}
                    <span>{tip.label}</span>
                </span>
            ))}
        </p>
    );
}

/** Lets the row sort after a deliberate drag while a normal click still opens the file. */
function OpenFileRow(props: {
    file: OpenFile;
    /**
     * The parent directories that tell this file apart from open files of the same name, or
     * null when its name is unique. Shown large before a small name, since it is the part
     * that differs between otherwise identical rows.
     */
    parentLabel: string | null;
    /** The open file's device, or undefined while it is absent from the inventory. */
    agent: Agent | undefined;
    /** Whether the file has unsaved edits, marked so they are not forgotten in another file. */
    isDirty: boolean;
    /** Phones get taller rows, because a finger needs a bigger target than a pointer. */
    isCompact: boolean;
    onClose: (file: OpenFile) => void;
    onPromote: (file: OpenFile) => void;
}) {
    const closeMenu = useCloseSideMenu();
    const browser = useBrowserLocation();
    // The stored name is only a label for a device the inventory no longer lists.
    const deviceName = props.agent?.name ?? props.file.agentName;
    // Dimming tells the user before clicking that the file cannot be read right now.
    const isOffline = props.agent?.status !== "connected";
    const isPreview = isPreviewOpenFile(props.file);

    const isActive = isOpenFileShown(browser, props.file);

    const itemId = getOpenFileKey(props.file);

    const primaryTextClass = isPreview
        ? isActive
            ? "text-slate-300"
            : "text-slate-400"
        : isActive
          ? "text-slate-100"
          : "text-slate-200";

    const label = (
        <span className={cn("block min-w-0", isOffline && "opacity-60")}>
            <span className="flex min-w-0 items-baseline text-sm">
                {props.parentLabel === null ? (
                    <span className={cn("truncate", primaryTextClass)}>
                        {props.file.name}
                    </span>
                ) : (
                    <>
                        {/* The parents are what tells the rows apart, so they stay whole
                            and the repeated name is the part that gets cut short. */}
                        <span
                            className={cn(
                                "max-w-[75%] shrink-0 truncate",
                                primaryTextClass,
                            )}
                        >
                            {props.parentLabel}
                        </span>
                        <span
                            className={cn(
                                "min-w-0 truncate text-[11px]",
                                isPreview ? "text-slate-500" : "text-slate-400",
                            )}
                        >
                            /{props.file.name}
                        </span>
                    </>
                )}
                {/* Shows where the caret is, so a line picked in a diff or search result is
                    confirmed in the list before the file is visited. It never truncates,
                    since the name says which file and the line is the new information. */}
                {props.file.line === undefined ? null : (
                    <span
                        aria-label={`Caret line ${String(props.file.line)}`}
                        className={cn(
                            "shrink-0",
                            isPreview ? "text-slate-500/75" : "text-slate-500",
                        )}
                    >
                        :{props.file.line}
                    </span>
                )}
                {props.isDirty ? (
                    <span
                        role="img"
                        aria-label="Unsaved changes"
                        className="ml-1.5 h-2 w-2 shrink-0 self-center rounded-full bg-amber-400"
                    />
                ) : null}
            </span>
            <span
                className={cn(
                    "flex min-w-0 items-center gap-1.5 text-[11px] leading-tight",
                    isPreview ? "text-slate-500/75" : "text-slate-500",
                )}
            >
                {props.agent ? (
                    <AgentStatusDot agent={props.agent} />
                ) : (
                    <span
                        className="h-1.5 w-1.5 shrink-0 rounded-full bg-slate-600"
                        aria-hidden="true"
                    />
                )}
                <span className="truncate">{deviceName}</span>
            </span>
        </span>
    );

    const linkClassName = cn(
        "block w-full min-w-0 px-2.5",
        props.isCompact ? "py-2" : "py-1.5",
    );

    return (
        <SortableItem id={itemId}>
            {(item) => (
                <li
                    {...item.dragProps}
                    aria-label={`Open file ${props.file.name} on ${deviceName}`}
                    data-preview={isPreview ? "true" : undefined}
                    onDoubleClick={
                        isPreview
                            ? () => props.onPromote(props.file)
                            : undefined
                    }
                    ref={item.setNodeRef}
                    style={item.style}
                    className={cn(
                        "group relative flex w-full min-w-0 items-center rounded-md",
                        item.isDragging && "opacity-70",
                        item.isOver &&
                            !item.isDragging &&
                            "ring-1 ring-blue-400/60",
                        isActive
                            ? "bg-tint-strong before:absolute before:inset-y-2 before:left-0 before:w-[3px] before:rounded-r before:bg-blue-400"
                            : "text-slate-300 hover:bg-tint",
                    )}
                >
                    <Tooltip
                        className="min-w-0 flex-1"
                        content={
                            props.agent
                                ? isPreview
                                    ? `${props.file.path} (preview — double-click or edit to keep open)`
                                    : props.file.path
                                : `${deviceName} is not available`
                        }
                    >
                        {/* Links follow the device id, never the stored name, which another
                            device may have taken since the file was opened. */}
                        {props.agent ? (
                            <Link
                                {...browserRoute(props.agent, props.file.path)}
                                // The route keeps `rev` across navigations, which would open the
                                // file read-only at the revision being browsed, where its buffer
                                // and line request do not apply.
                                search={{ rev: undefined }}
                                aria-label={props.file.name}
                                aria-current={isActive ? "page" : undefined}
                                onClick={closeMenu}
                                className={linkClassName}
                            >
                                {label}
                            </Link>
                        ) : (
                            <span
                                aria-label={props.file.name}
                                aria-disabled="true"
                                tabIndex={0}
                                className={linkClassName}
                            >
                                {label}
                            </span>
                        )}
                    </Tooltip>
                    <IconButton
                        type="button"
                        label={`Close open file ${props.file.name}`}
                        tooltip={`Close ${props.file.name}`}
                        onClick={() => props.onClose(props.file)}
                        variant="quiet"
                        size="xs"
                        className="mr-1 shrink-0"
                    >
                        <X className="h-3 w-3" aria-hidden="true" />
                    </IconButton>
                </li>
            )}
        </SortableItem>
    );
}
