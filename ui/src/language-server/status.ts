import type { LanguageServerActivity } from "#bindings/LanguageServerActivity";
import type { LanguageServerInfo } from "#bindings/LanguageServerInfo";
import type { LanguageServerStopReason } from "#bindings/LanguageServerStopReason";
import { activityText } from "#ui/language-server/activity";
import type { LanguageServerConnection } from "#ui/language-server/language-servers";
import { isLiveServer } from "#ui/language-server/selection";

/** What the editor shows about a file's language server. */
export type EditorLanguageServerStatus =
    | { type: "off" }
    | { type: "starting" }
    | { type: "connecting" }
    | { type: "reconnecting" }
    /** `activity` is set while results may be incomplete, such as during indexing. */
    | { type: "running"; activity: LanguageServerActivity | null }
    | { type: "in_use"; takenOver: boolean }
    | {
          type: "stopped";
          reason: LanguageServerStopReason | null;
          message: string;
      }
    | { type: "lost"; message: string };

/** Says why a server stopped when the agent has no details of its own. */
const stopReasonTexts = {
    requested: "Stopped on request",
    idle: "Stopped after being unused for too long",
    detached: "Stopped because no window used it",
    failed: "Stopped unexpectedly",
} satisfies Record<LanguageServerStopReason, string>;

/**
 * Describes a stop for people: the agent's own words when it has any,
 * which do not always say that the server stopped.
 */
export function stopText(stop: {
    reason: LanguageServerStopReason | null;
    message: string;
}): string {
    if (stop.message !== "") {
        return /^stopped/i.test(stop.message)
            ? stop.message
            : `Stopped: ${stop.message}`;
    }

    return stop.reason === null ? "Stopped" : stopReasonTexts[stop.reason];
}

/** Names each status in the toolbar and the menu. */
export function statusText(status: EditorLanguageServerStatus): string {
    switch (status.type) {
        case "off":
            return "Not running";
        case "starting":
            return "Starting...";
        case "connecting":
            return "Connecting...";
        case "reconnecting":
            return "Reconnecting...";
        case "running":
            return status.activity === null
                ? "Running"
                : activityText(status.activity);
        case "in_use":
            return status.takenOver
                ? "Taken over by another window"
                : "In use in another window";
        case "stopped":
            return stopText(status);
        case "lost":
            return status.message;
    }
}

/** Whether the server is on its way, so results are missing or incomplete until it is done. */
export function isWarmingUp(status: EditorLanguageServerStatus): boolean {
    return (
        status.type === "starting" ||
        status.type === "connecting" ||
        (status.type === "running" && status.activity !== null)
    );
}

/** Reads the status from the device's list, for a project this window is not attached to. */
function listedStatus(
    server: LanguageServerInfo | null,
): EditorLanguageServerStatus {
    if (server === null) {
        return { type: "off" };
    }

    return server.status.type === "stopped"
        ? {
              type: "stopped",
              reason: server.status.reason,
              message: server.status.message,
          }
        : {
              type:
                  server.status.type === "starting" ? "starting" : "connecting",
          };
}

/**
 * Combines the device's list with this window's connection. The connection hears of changes
 * first, but the list knows about runs of other windows and about a server that disappeared
 * with its agent, which the connection only sees as an outage.
 */
export function editorLanguageServerStatus(input: {
    connection: LanguageServerConnection | null;
    server: LanguageServerInfo | null;
    servers: readonly LanguageServerInfo[];
}): EditorLanguageServerStatus {
    const { connection, server } = input;

    if (connection === null) {
        return listedStatus(server);
    }

    const listed = input.servers.find(
        (entry) => entry.id === connection.serverId,
    );

    const isGone =
        listed === undefined
            ? connection.type === "reconnecting" || connection.type === "lost"
            : !isLiveServer(listed);

    const isSuperseded =
        server !== null &&
        isLiveServer(server) &&
        connection.type === "stopped" &&
        server.id !== connection.serverId;

    if (isGone || isSuperseded) {
        return listedStatus(server);
    }

    switch (connection.type) {
        case "connected":
            return { type: "running", activity: connection.activity };
        case "connecting":
            return {
                type:
                    listed?.status.type === "running"
                        ? "connecting"
                        : "starting",
            };
        case "reconnecting":
            return { type: "reconnecting" };
        case "in_use":
            return { type: "in_use", takenOver: connection.takenOver };
        case "stopped":
            return {
                type: "stopped",
                reason: connection.reason,
                message: connection.message,
            };
        case "lost":
            return { type: "lost", message: connection.message };
    }
}
