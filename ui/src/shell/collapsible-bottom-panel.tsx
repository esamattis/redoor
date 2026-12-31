import * as React from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import type { BottomDrawerTabId } from "#ui/state/bottom-drawer-state.ts";
import { Tab, TabList } from "#ui/components/tabs.tsx";
import { IconButton } from "#ui/components/icon-button.tsx";
import { cn } from "#ui/utils/cn.ts";
import { useIsContentBelow } from "#ui/utils/use-breakpoint.ts";

/** Describes one mounted pane and its compact representation in the drawer tab strip. */
export type BottomDrawerTab = {
    id: BottomDrawerTabId;
    label: string;
    icon?: React.ReactNode;
    /** A node rather than text so a fast-changing badge can live in its own leaf component. */
    badge?: React.ReactNode;
    content: React.ReactNode;
};

/** Matches the compact slot so an explicit closed height does not jump on first paint. */
const COLLAPSED_DRAWER_HEIGHT = 49;

/** Keeps persistent tools in one resizable drawer without unmounting inactive panes. */
export function TabbedBottomDrawer(props: {
    tabs: BottomDrawerTab[];
    activeTab: BottomDrawerTabId;
    isCollapsed: boolean;
    isFullWindow: boolean;
    /** Owned by the caller so it can outlive the component, e.g. across reloads. */
    expandedHeight: number;
    onActiveTabChange: (tab: BottomDrawerTabId) => void;
    onCollapsedChange: (isCollapsed: boolean) => void;
    onExpandedHeightChange: (height: number) => void;
}) {
    const resize = useBottomPanelResize({
        isCollapsed: props.isCollapsed,
        expandedHeight: props.expandedHeight,
        onExpandedHeightChange: props.onExpandedHeightChange,
    });

    const { panelRef, headerRef } = resize;

    const isContentVisible = useDrawerSlideContentVisibility({
        isCollapsed: props.isCollapsed,
        panelRef,
    });

    const toggleLabel = props.isCollapsed
        ? "Expand bottom drawer"
        : "Minimize bottom drawer";

    const panelHeight = props.isCollapsed
        ? COLLAPSED_DRAWER_HEIGHT
        : props.expandedHeight;

    /** Activates a primary pane and reveals the drawer after a direct tab click. */
    const activateTab = (tab: BottomDrawerTabId) => {
        props.onActiveTabChange(tab);
        props.onCollapsedChange(false);
    };

    // The terminal pane paints an opaque surface on every keystroke and cursor blink;
    // keeping backdrop-blur on the enclosing drawer would re-blur the underlying page on
    // every frame even though nothing shows through it.
    const useOpaqueSurface =
        props.isFullWindow ||
        (!props.isCollapsed && props.activeTab === "terminal");

    return (
        <div
            data-collapsed={props.isCollapsed}
            className={
                props.isFullWindow
                    ? "fixed inset-0 z-[60]"
                    : "relative z-10 h-[49px] shrink-0"
            }
        >
            <section
                ref={panelRef}
                style={
                    props.isFullWindow
                        ? { height: "100%" }
                        : // The cap keeps a height restored from a taller window on screen, and
                          // the shell lowers it while a notification takes space above.
                          {
                              height: panelHeight,
                              maxHeight: "var(--drawer-max-height, 85dvh)",
                          }
                }
                aria-label="Application tools"
                data-overlay-bottom-panel=""
                className={cn(
                    "absolute inset-x-0 bottom-0 flex min-h-0 flex-col overflow-hidden shadow-[0_-10px_30px_-12px_rgba(0,0,0,0.6)] motion-reduce:transition-none",
                    useOpaqueSurface
                        ? "bg-surface"
                        : "bg-surface/95 backdrop-blur supports-backdrop-filter:bg-surface/80",
                    !props.isFullWindow && "border-t border-slate-800",
                    !resize.isResizing &&
                        !props.isFullWindow &&
                        "transition-[height] duration-150 ease-out",
                )}
            >
                {isContentVisible && !props.isFullWindow ? (
                    <div
                        role="separator"
                        aria-label="Resize bottom drawer"
                        aria-orientation="horizontal"
                        aria-valuenow={Math.round(props.expandedHeight)}
                        tabIndex={0}
                        title="Resize bottom drawer"
                        onPointerDown={resize.handleResizeStart}
                        onPointerMove={resize.handleResizeMove}
                        onPointerUp={resize.handleResizeEnd}
                        onPointerCancel={resize.handleResizeEnd}
                        onLostPointerCapture={resize.handleResizeEnd}
                        onKeyDown={resize.handleResizeKeyDown}
                        className={`absolute inset-x-0 top-0 z-20 h-2 touch-none cursor-row-resize transition-colors focus:outline-none focus-visible:bg-blue-400/40 ${
                            resize.isResizing
                                ? "bg-blue-400/40"
                                : "hover:bg-blue-400/25"
                        }`}
                    />
                ) : null}
                <div
                    className={`flex min-h-0 max-w-full flex-col ${props.isFullWindow ? "h-full" : "px-2 @xl:px-4"} ${isContentVisible ? (props.isFullWindow ? "flex-1" : "flex-1 py-2") : "py-1.5"}`}
                >
                    <div
                        ref={headerRef}
                        hidden={props.isFullWindow}
                        className="flex min-w-0 shrink-0 items-center gap-1"
                    >
                        <TabList
                            aria-label="Application tools"
                            className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto overscroll-x-contain"
                        >
                            {props.tabs.map((tab) => (
                                <BottomDrawerTabButton
                                    key={tab.id}
                                    tab={tab}
                                    isActive={tab.id === props.activeTab}
                                    onActivate={() => activateTab(tab.id)}
                                />
                            ))}
                        </TabList>
                        <div className="flex shrink-0 items-center gap-1">
                            <div className="mx-1 h-5 w-px bg-slate-800" />
                            <IconButton
                                type="button"
                                label={toggleLabel}
                                aria-expanded={!props.isCollapsed}
                                onClick={() =>
                                    props.onCollapsedChange(!props.isCollapsed)
                                }
                                variant="ghost"
                                size="lg"
                            >
                                {props.isCollapsed ? (
                                    <ChevronUp className="h-4 w-4" />
                                ) : (
                                    <ChevronDown className="h-4 w-4" />
                                )}
                            </IconButton>
                        </div>
                    </div>

                    <div
                        hidden={!isContentVisible}
                        aria-hidden={!isContentVisible}
                        className={`min-h-0 flex-1 overflow-hidden ${props.isFullWindow ? "" : "mt-2 border-t border-slate-800 pt-2"}`}
                    >
                        {props.tabs.map((tab) => {
                            const isActive = tab.id === props.activeTab;

                            return (
                                <div
                                    key={tab.id}
                                    id={`bottom-drawer-panel-${tab.id}`}
                                    role="tabpanel"
                                    aria-labelledby={`bottom-drawer-tab-${tab.id}`}
                                    hidden={!isActive}
                                    aria-hidden={!isActive}
                                    className="h-full min-h-0"
                                >
                                    {tab.content}
                                </div>
                            );
                        })}
                    </div>
                </div>
            </section>
        </div>
    );
}

/** Leaves panes painted until the close slide finishes so content rides with the drawer. */
function useDrawerSlideContentVisibility(props: {
    isCollapsed: boolean;
    panelRef: React.RefObject<HTMLElement | null>;
}) {
    const [prevCollapsed, setPrevCollapsed] = React.useState(props.isCollapsed);
    const [isContentVisible, setIsContentVisible] = React.useState(
        !props.isCollapsed,
    );

    if (prevCollapsed !== props.isCollapsed) {
        setPrevCollapsed(props.isCollapsed);

        if (!props.isCollapsed) {
            setIsContentVisible(true);
        }
    }

    const wasCollapsedRef = React.useRef(props.isCollapsed);

    React.useEffect(() => {
        const wasCollapsed = wasCollapsedRef.current;
        wasCollapsedRef.current = props.isCollapsed;

        if (!props.isCollapsed) {
            return;
        }

        /** Drops the panes only after height interpolation ends, or if the event never arrives. */
        const hideContent = () => {
            setIsContentVisible(false);
        };

        const panel = props.panelRef.current;

        if (
            wasCollapsed ||
            !panel ||
            window.matchMedia("(prefers-reduced-motion: reduce)").matches
        ) {
            const frame = window.requestAnimationFrame(hideContent);

            return () => window.cancelAnimationFrame(frame);
        }

        const handleTransitionEnd = (event: TransitionEvent) => {
            if (event.target !== panel || event.propertyName !== "height") {
                return;
            }

            hideContent();
        };

        panel.addEventListener("transitionend", handleTransitionEnd);
        const fallback = window.setTimeout(hideContent, 200);

        return () => {
            panel.removeEventListener("transitionend", handleTransitionEnd);
            window.clearTimeout(fallback);
        };
    }, [props.isCollapsed, props.panelRef]);

    // Reveal during the opening render so child focus effects never target hidden controls.
    return !props.isCollapsed || isContentVisible;
}

/** Builds the compact tooltip from the same label and badge the wide tabs already show. */
function tabDetails(tab: BottomDrawerTab): React.ReactNode {
    return tab.badge ? (
        <>
            {tab.label} {tab.badge}
        </>
    ) : (
        tab.label
    );
}

/**
 * Hides label text in a narrow content column while keeping the tab name available to
 * assistive tech.
 */
function BottomDrawerTabButton(props: {
    tab: BottomDrawerTab;
    isActive: boolean;
    onActivate: () => void;
}) {
    const isNarrow = useIsContentBelow("xl");

    return (
        <Tab
            id={`bottom-drawer-tab-${props.tab.id}`}
            selected={props.isActive}
            aria-controls={`bottom-drawer-panel-${props.tab.id}`}
            tooltip={isNarrow ? <>Show {tabDetails(props.tab)}</> : undefined}
            tooltipClassName="shrink-0"
            onClick={props.onActivate}
            className={`inline-flex h-9 shrink-0 items-center gap-2 rounded-md px-2.5 text-xs font-medium transition-colors @xl:px-3 ${
                props.isActive
                    ? "bg-slate-800 text-slate-100"
                    : "text-slate-400 hover:bg-tint hover:text-slate-200"
            }`}
        >
            {props.tab.icon}
            <span className="sr-only @xl:not-sr-only">{props.tab.label}</span>
            {props.tab.badge ? (
                <span className="sr-only @xl:not-sr-only @xl:max-w-32 @xl:truncate @xl:rounded @xl:bg-slate-950/60 @xl:px-1.5 @xl:py-0.5 @xl:text-[10px] @xl:tabular-nums @xl:text-slate-400 @xl:max-w-48">
                    {props.tab.badge}
                </span>
            ) : null}
        </Tab>
    );
}

/**
 * Manages pointer and keyboard resizing without coupling layout mechanics to panel content.
 * The height itself is the caller's, so where it is remembered stays out of the layout.
 */
function useBottomPanelResize(props: {
    isCollapsed: boolean;
    expandedHeight: number;
    onExpandedHeightChange: (height: number) => void;
}) {
    const [isResizing, setIsResizing] = React.useState(false);
    const panelRef = React.useRef<HTMLElement | null>(null);
    const headerRef = React.useRef<HTMLDivElement | null>(null);

    /**
     * The height being dragged lives here and on the DOM until release, because reporting
     * it on every pointer move rerenders the drawer and every pane in it. It stays null until
     * the pointer moves, so a click does not save a capped height over the preferred one.
     */
    const resizeRef = React.useRef<{
        pointerId: number;
        startY: number;
        startHeight: number;
        minHeight: number;
        maxHeight: number;
        height: number | null;
    } | null>(null);

    /** Bounds resizing to the header and the space above the panel's fixed bottom edge. */
    const getHeightBounds = () => {
        const panel = panelRef.current;
        const header = headerRef.current;

        if (!panel || !header) {
            return null;
        }

        const panelRect = panel.getBoundingClientRect();

        return {
            currentHeight: panelRect.height,
            minHeight: header.getBoundingClientRect().height + 48,
            maxHeight: Math.max(panelRect.height, window.innerHeight * 0.85),
        };
    };

    /** Starts top-edge dragging so upward movement gives the panel more room. */
    const handleResizeStart = (event: React.PointerEvent<HTMLDivElement>) => {
        if (props.isCollapsed || event.button !== 0) {
            return;
        }

        const bounds = getHeightBounds();

        if (!bounds) {
            return;
        }

        resizeRef.current = {
            pointerId: event.pointerId,
            startY: event.clientY,
            startHeight: bounds.currentHeight,
            minHeight: bounds.minHeight,
            maxHeight: bounds.maxHeight,
            height: null,
        };
        event.currentTarget.setPointerCapture(event.pointerId);
        setIsResizing(true);
        event.preventDefault();
    };

    /**
     * Applies a drag while keeping the panel within its measured layout bounds. The panel is
     * resized directly on the DOM so the drag does not rerender the panes.
     */
    const handleResizeMove = (event: React.PointerEvent<HTMLDivElement>) => {
        const activeResize = resizeRef.current;
        const panel = panelRef.current;

        if (
            !activeResize ||
            activeResize.pointerId !== event.pointerId ||
            !panel
        ) {
            return;
        }

        const height = Math.min(
            activeResize.maxHeight,
            Math.max(
                activeResize.minHeight,
                activeResize.startHeight + activeResize.startY - event.clientY,
            ),
        );

        activeResize.height = height;
        panel.style.height = `${String(height)}px`;
        event.currentTarget.setAttribute(
            "aria-valuenow",
            String(Math.round(height)),
        );
    };

    /** Reports the dragged height once and ends pointer capture. */
    const handleResizeEnd = (event: React.PointerEvent<HTMLDivElement>) => {
        const activeResize = resizeRef.current;

        if (activeResize?.pointerId !== event.pointerId) {
            return;
        }

        resizeRef.current = null;
        setIsResizing(false);

        if (activeResize.height !== null) {
            props.onExpandedHeightChange(activeResize.height);
        }

        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
            event.currentTarget.releasePointerCapture(event.pointerId);
        }
    };

    /** Gives keyboard users the same directional resizing as top-edge dragging. */
    const handleResizeKeyDown = (
        event: React.KeyboardEvent<HTMLDivElement>,
    ) => {
        if (
            props.isCollapsed ||
            (event.key !== "ArrowUp" && event.key !== "ArrowDown")
        ) {
            return;
        }

        const bounds = getHeightBounds();

        if (!bounds) {
            return;
        }

        // A restored height above the cap renders capped, so step from what is on screen.
        const currentHeight = Math.min(props.expandedHeight, bounds.maxHeight);
        const delta = event.key === "ArrowUp" ? 24 : -24;
        props.onExpandedHeightChange(
            Math.min(
                bounds.maxHeight,
                Math.max(bounds.minHeight, currentHeight + delta),
            ),
        );
        event.preventDefault();
    };

    return {
        isResizing,
        panelRef,
        headerRef,
        handleResizeStart,
        handleResizeMove,
        handleResizeEnd,
        handleResizeKeyDown,
    };
}
