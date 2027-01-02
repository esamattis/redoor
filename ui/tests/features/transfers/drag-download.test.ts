import { describe, expect, test } from "vitest";
import type { AgentInfoResponse } from "#bindings";
import { Agent } from "#ui/api/api-client.ts";
import { getDragDownload } from "#ui/features/transfers/drag-download.ts";
import type { DraggedEntry } from "#ui/features/transfers/drag-download.ts";

const info: AgentInfoResponse = {
    id: "device-1",
    name: "Agent One",
    cwd: "/home/agent",
    managed: false,
    built_in: false,
    configuration_editable: false,
    ssh_target: null,
    status: "connected",
    connected_at: 1,
    connection_id: "socket-1",
    last_seen_at: 1,
    connection_issue: null,
    provisioning_status: [],
    last_failed_attempt: null,
    binary: null,
    supports_native_open: false,
    supports_move_to_trash: false,
    supports_trash: false,
    supports_upload_preconditions: false,
    uid: null,
    is_root: false,
    systemd: null,
    duplicate_id: null,
};

const agent = new Agent("http://redoor.test", info);

/** Builds the download of a drag in `/data/photos`. */
function dragDownload(entries: DraggedEntry[], commitId?: string) {
    return getDragDownload({
        agent,
        directoryPath: "/data/photos",
        entries,
        commitId,
    });
}

describe("drag download", () => {
    test("names a lone directory as the archive it downloads as", () => {
        // The raw endpoint sends directories as tar.gz, so the dropped file must say so.
        expect(dragDownload([{ name: "trip", isDirectory: true }])).toEqual({
            url: "http://redoor.test/api/v1/agents/device-1/raw/data/photos/trip?download=1",
            fileName: "trip.tar.gz",
        });
    });

    test("keeps reserved characters of names inside one query value", () => {
        // An unescaped `&` or `+` would change which entries the server archives.
        expect(
            dragDownload([
                { name: "a&b.txt", isDirectory: false },
                { name: "c+d", isDirectory: true },
            ]),
        ).toEqual({
            url: "http://redoor.test/api/v1/agents/device-1/selection/data/photos?names=a%26b.txt/c%2Bd",
            fileName: "photos-selection.tar.gz",
        });
    });

    test("reads a revision listing at its commit", () => {
        // Without the commit the drag would deliver the working files instead.
        expect(
            dragDownload(
                [
                    { name: "a", isDirectory: false },
                    { name: "b", isDirectory: false },
                ],
                "abc123",
            )?.url,
        ).toContain("?names=a/b&rev=abc123");
    });

    test("refuses a selection whose URL proxies would reject", () => {
        const entries = Array.from({ length: 500 }, (_, index) => ({
            name: `a-rather-long-file-name-${index}.txt`,
            isDirectory: false,
        }));

        // Null lets the list explain the limit instead of starting a drag that cannot finish.
        expect(dragDownload(entries)).toBeNull();
    });
});
