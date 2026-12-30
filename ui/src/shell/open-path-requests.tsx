import * as React from "react";
import { getRouteApi, useRouter } from "@tanstack/react-router";
import { FilePlus, FileText, Folder } from "lucide-react";
import type { LucideIcon } from "lucide-react";

import { browserRoute } from "#ui/state/browser-route.ts";
import { Button } from "#ui/components/button.tsx";
import { Toast } from "#ui/components/toast.tsx";
import type { OpenPathEvent } from "./refresh-listener.ts";
import { useAgents } from "#ui/features/agents/use-agents.ts";
import { getOpenFileKey } from "#ui/features/editor/open-files/open-file-list.ts";

const rootRouteApi = getRouteApi("__root__");

/**
 * Carries out `rd-open` requests from terminals. Every window receives them, so the one the
 * person is using (the focused one, where the terminal usually is) opens the path at once,
 * and every other window only offers to, which also covers a command that ran while no
 * window had focus, such as `sleep 5; rd-open notes.md`. Returns the handler for the event
 * listener and the offer toast for the shell to render. `onBeforeOpen` lets the shell move
 * whatever covers the page, such as a full-window terminal, out of the way of the path.
 */
export function useOpenPathRequests(onBeforeOpen: () => void) {
    const router = useRouter();
    const { editor } = rootRouteApi.useRouteContext();
    const agents = useAgents();

    const [offer, setOffer] = React.useState<{
        id: number;
        event: OpenPathEvent;
    } | null>(null);

    // A new request restarts the toast and its dismiss timer, even for the same path.
    const nextOfferId = React.useRef(0);

    /** Shows the path in the file browser, which opens files in their viewer or editor. */
    const open = (event: OpenPathEvent) => {
        // The window may not list a device that connected moments ago, and the URL only
        // needs its name.
        const device = agents.find((agent) => agent.id === event.agent_id) ?? {
            id: event.agent_id,
            name: event.device_name,
        };

        onBeforeOpen();

        // Typing goes on in the file, also when it is the one already shown, unless it
        // opens in its preview.
        if (event.kind === "file") {
            editor.requestFocus(
                getOpenFileKey({ agentId: event.agent_id, path: event.path }),
            );
        }

        void router.navigate({
            ...browserRoute(device, event.path),
            // The path on disk, not the Git revision this window may be browsing.
            search: { rev: undefined },
        });
    };

    const onOpenPath = (event: OpenPathEvent) => {
        if (document.hasFocus()) {
            setOffer(null);
            open(event);

            return;
        }

        nextOfferId.current += 1;
        setOffer({ id: nextOfferId.current, event });
    };

    const toast =
        offer === null ? null : (
            <OpenPathToast
                key={offer.id}
                event={offer.event}
                onOpen={() => {
                    setOffer(null);
                    open(offer.event);
                }}
                onDismiss={() => setOffer(null)}
            />
        );

    return { onOpenPath, toast };
}

/** Shows at a glance whether the offered path is a file, a directory or not created yet. */
const openPathIcons = {
    file: FileText,
    directory: Folder,
    missing: FilePlus,
} satisfies Record<OpenPathEvent["kind"], LucideIcon>;

/** Says what opening does, which for a missing path is offering to create it. */
const openPathTooltips = {
    file: "Show this file in this window",
    directory: "Show this directory in this window",
    missing: "Show this path in this window to create it",
} satisfies Record<OpenPathEvent["kind"], string>;

/** Offers to open a path that a terminal asked for while this window had no focus. */
function OpenPathToast(props: {
    event: OpenPathEvent;
    onOpen: () => void;
    onDismiss: () => void;
}) {
    const Icon = openPathIcons[props.event.kind];

    return (
        <Toast
            tone="info"
            icon={<Icon className="h-4 w-4" />}
            action={
                <Button
                    size="sm"
                    onClick={props.onOpen}
                    tooltip={openPathTooltips[props.event.kind]}
                >
                    Open
                </Button>
            }
            dismissAriaLabel="Dismiss open request"
            onDismiss={props.onDismiss}
        >
            {/* Paths have no spaces to wrap at, so they break anywhere on a phone. */}
            Open <span className="break-all font-mono">{props.event.path}</span>{" "}
            on {props.event.device_name}?
        </Toast>
    );
}
