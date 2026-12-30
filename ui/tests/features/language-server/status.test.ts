import { expect, test } from "vitest";

import {
    activityText,
    incompleteResultText,
    shortActivityText,
} from "#ui/features/language-server/activity.ts";
import {
    editorLanguageServerStatus,
    stopText,
} from "#ui/features/language-server/status.ts";

test("work is described in full and in short", () => {
    const indexing = { title: "Indexing", message: "12/340", percentage: 3 };
    expect(activityText(indexing)).toBe("Indexing 12/340 (3%)");
    expect(shortActivityText(indexing)).toBe("Indexing 3%");

    const check = { title: "cargo check", message: null, percentage: null };
    expect(activityText(check)).toBe("cargo check");
    // A title that does not read as an activity must still give a sentence.
    expect(incompleteResultText("rust-analyzer", check)).toBe(
        "rust-analyzer is still working (cargo check), results may be incomplete",
    );
});

test("a stop is always explained", () => {
    expect(stopText({ reason: "failed", message: "Exited with 1" })).toBe(
        "Stopped: Exited with 1",
    );
    // The agent's own wording must not be repeated.
    expect(
        stopText({ reason: "requested", message: "Stopped on request" }),
    ).toBe("Stopped on request");
    // An agent without details must not leave the row empty.
    expect(stopText({ reason: "idle", message: "" })).toMatch(/unused/);
});

test("a server that vanished with its agent is not waited for", () => {
    // The list answered without the run, so reconnecting to it cannot succeed.
    expect(
        editorLanguageServerStatus({
            connection: { serverId: "1", type: "reconnecting" },
            server: null,
            servers: [],
        }),
    ).toEqual({ type: "off" });
    // Right after a start the list may not name the run yet.
    expect(
        editorLanguageServerStatus({
            connection: { serverId: "1", type: "connecting" },
            server: null,
            servers: [],
        }),
    ).toEqual({ type: "starting" });
});
