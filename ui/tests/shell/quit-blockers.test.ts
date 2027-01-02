import { QueryClient } from "@tanstack/react-query";
import { expect, test } from "vitest";

import type {
    TerminalSessionInfo,
    TerminalSessionList,
    TransferDirection,
    TransferProgressEntry,
    TransferProgressListResponse,
    TransferProgressState,
} from "#bindings";
import { queryKeys } from "#ui/api/query-cache.ts";
import type { BufferStatus } from "#ui/features/editor/open-files/editor-workspace.ts";
import type {
    UploadQueueItem,
    UploadQueueSnapshot,
} from "#ui/features/transfers/uploads/upload-queue.ts";
import { installQuitBlockers } from "#ui/shell/quit-blockers.ts";
import type { QuitBlockers } from "#ui/shell/quit-blockers.ts";
import { userStateSchema } from "#ui/state/user-state.ts";

/** Work in progress, as the page's owners would report it. */
type Work = {
    buffers?: Record<string, boolean>;
    openFiles?: { agentId: string; path: string; dirty?: boolean }[];
    uploads?: UploadQueueItem["status"][];
    transfers?: [TransferDirection, TransferProgressState][];
    terminals?: {
        status: TerminalSessionInfo["status"];
        command: string | null;
    }[];
};

/** Calls the installed function the way the desktop app does. */
function quitBlockers(work: Work): QuitBlockers | undefined {
    const queryClient = new QueryClient();

    if (work.openFiles) {
        queryClient.setQueryData(
            queryKeys.userState(),
            userStateSchema.parse({
                openFiles: work.openFiles.map((file) => ({
                    name: "file",
                    agentName: "device",
                    ...file,
                })),
            }),
        );
    }

    if (work.transfers) {
        queryClient.setQueryData<TransferProgressListResponse>(
            queryKeys.transfers(),
            {
                transfers: work.transfers.map(
                    ([direction, state], index): TransferProgressEntry => ({
                        request_id: index,
                        agent_id: "dev",
                        path: "/file",
                        source: null,
                        dest: null,
                        direction,
                        total_bytes: 2,
                        transferred_bytes: 1,
                        started_at: 1,
                        ended_at: null,
                        state,
                        cancelable: true,
                        error: null,
                        atomic: false,
                        pausable: false,
                        verifying: false,
                        resumed_bytes: 0,
                    }),
                ),
            },
        );
    }

    if (work.terminals) {
        queryClient.setQueryData<TerminalSessionList>(
            queryKeys.terminalSessions(),
            {
                sessions: work.terminals.map((terminal, index) => ({
                    id: `terminal-${index}`,
                    agent_id: "dev",
                    cwd: "/",
                    title: "shell",
                    number: index,
                    created_at: 1,
                    status: terminal.status,
                    activity: {
                        command: terminal.command,
                        current_dir: null,
                        title: null,
                    },
                    attached: false,
                })),
            },
        );
    }

    const buffers = new Map<string, BufferStatus>(
        Object.entries(work.buffers ?? {}).map(([key, isDirty]) => [
            key,
            { isDirty, conflict: null },
        ]),
    );

    const uploads: UploadQueueSnapshot = {
        items: (work.uploads ?? []).map((status, id) => ({
            id,
            agentId: "dev",
            destinationPath: "/",
            relativePath: `file-${id}`,
            file: new File([], `file-${id}`),
            onExisting: "error",
            encrypt: false,
            status,
            error: null,
        })),
        directories: [],
    };

    const target: Pick<Window, "__redoorQuitBlockers"> = {};
    installQuitBlockers(target, {
        editor: { getSnapshot: () => buffers },
        uploads: { getSnapshot: () => uploads },
        queryClient,
    });

    return target.__redoorQuitBlockers?.();
}

test("nothing blocks quitting before anything is loaded or started", () => {
    // The app would otherwise ask for no reason at every quit.
    expect(quitBlockers({})).toEqual({
        unsavedFiles: 0,
        transfers: 0,
        terminals: 0,
    });
});

test("counts every unsaved file once, also those not loaded in this page", () => {
    const blockers = quitBlockers({
        buffers: { "dev:/edited": true, "dev:/saved": false },
        openFiles: [
            // Loaded: the buffer is newer than what the list recorded.
            { agentId: "dev", path: "/edited", dirty: true },
            { agentId: "dev", path: "/saved", dirty: true },
            // Edited in an earlier page load.
            { agentId: "dev", path: "/earlier", dirty: true },
            { agentId: "dev", path: "/clean" },
        ],
    });

    expect(blockers?.unsavedFiles).toBe(2);
});

test("counts an upload once although the server lists it too", () => {
    const blockers = quitBlockers({
        uploads: ["done", "uploading", "waiting"],
        transfers: [
            // This page's running upload and another window's.
            ["upload", "active"],
            ["upload", "active"],
            ["copy", "active"],
            ["move", "completed"],
            // The app counts the downloads it saves itself.
            ["download", "active"],
        ],
    });

    // The running and the waiting upload, the other window's upload and the copy.
    expect(blockers?.transfers).toBe(4);
});

test("counts only terminals that run a command", () => {
    const blockers = quitBlockers({
        terminals: [
            { status: { type: "running" }, command: "make" },
            // A shell waiting at its prompt loses nothing.
            { status: { type: "running" }, command: null },
            { status: { type: "exited", message: "gone" }, command: "make" },
        ],
    });

    expect(blockers?.terminals).toBe(1);
});
