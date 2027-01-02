import type { QueryClient } from "@tanstack/react-query";

import type {
    TerminalSessionList,
    TransferProgressListResponse,
} from "#bindings";
import { queryKeys } from "#ui/api/query-cache.ts";
import type { EditorWorkspace } from "#ui/features/editor/open-files/editor-workspace.ts";
import { getOpenFileKey } from "#ui/features/editor/open-files/open-file-list.ts";
import type { UploadQueue } from "#ui/features/transfers/uploads/upload-queue.ts";
import type { UserState } from "#ui/state/user-state.ts";

/** What quitting the desktop app would end, as counts for its question to the user. */
export type QuitBlockers = {
    /** Files with edits that were not saved to their device. */
    unsavedFiles: number;
    /** Uploads of this page and the user's copies, moves and saves, wherever they started. */
    transfers: number;
    /** Terminals that run something besides a shell waiting at its prompt. */
    terminals: number;
};

declare global {
    interface Window {
        /** Called by the desktop app before it quits; its name is a contract with the app. */
        __redoorQuitBlockers?: () => QuitBlockers;
    }
}

/** The long-lived owners of the work that quitting would interrupt. */
type QuitBlockerSources = {
    editor: Pick<EditorWorkspace, "getSnapshot">;
    uploads: Pick<UploadQueue, "getSnapshot">;
    queryClient: QueryClient;
};

/** Counts unsaved files: loaded buffers know it at once, other files from the last write. */
function countUnsavedFiles(sources: QuitBlockerSources): number {
    const buffers = sources.editor.getSnapshot();

    const unsaved = new Set(
        [...buffers].flatMap(([key, status]) => (status.isDirty ? [key] : [])),
    );

    const openFiles =
        sources.queryClient.getQueryData<UserState>(queryKeys.userState())
            ?.openFiles ?? [];

    for (const file of openFiles) {
        const key = getOpenFileKey(file);

        if (file.dirty === true && !buffers.has(key)) {
            unsaved.add(key);
        }
    }

    return unsaved.size;
}

/**
 * Counts running transfers. Downloads are left to the app, which saves them itself. An upload
 * of this page is listed by the server too while it runs, so those are counted once.
 */
function countTransfers(sources: QuitBlockerSources): number {
    const { items } = sources.uploads.getSnapshot();
    const pending = items.filter((item) => item.status !== "done").length;
    const sending = items.filter((item) => item.status === "uploading").length;

    const active =
        sources.queryClient
            .getQueryData<TransferProgressListResponse>(queryKeys.transfers())
            ?.transfers.filter(
                (transfer) =>
                    transfer.state === "active" &&
                    transfer.direction !== "download",
            ) ?? [];

    const uploads = active.filter(
        (transfer) => transfer.direction === "upload",
    ).length;

    return active.length - Math.min(uploads, sending) + pending;
}

/** Counts terminals whose shell runs a command, as the tabs' tooltips show it. */
function countBusyTerminals(queryClient: QueryClient): number {
    const list = queryClient.getQueryData<TerminalSessionList>(
        queryKeys.terminalSessions(),
    );

    return (list?.sessions ?? []).filter(
        (session) =>
            session.status.type === "running" &&
            session.activity.command !== null,
    ).length;
}

/**
 * Lets the desktop app ask what quitting would end. It can only run a script in the page, so
 * the answer hangs on the window. Installed in every browser, where nothing calls it, because
 * the page does not know where it runs before the user is signed in.
 */
export function installQuitBlockers(
    target: Pick<Window, "__redoorQuitBlockers">,
    sources: QuitBlockerSources,
): void {
    target.__redoorQuitBlockers = () => ({
        unsavedFiles: countUnsavedFiles(sources),
        transfers: countTransfers(sources),
        terminals: countBusyTerminals(sources.queryClient),
    });
}
