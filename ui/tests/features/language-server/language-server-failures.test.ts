// @vitest-environment jsdom

import { currentCompletions, startCompletion } from "@codemirror/autocomplete";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { languageServerActions } from "#ui/features/language-server/editor/editor-actions.ts";
import {
    answer,
    fail,
    settle,
    setup,
    setupTwo,
    target,
} from "../../helpers/language-server-page.ts";

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    vi.useRealTimers();
});

test("a server that fails to complete leaves the others' completions", async () => {
    const warn = vi.spyOn(console, "warn").mockReturnValue();
    const { view, main, other } = await setupTwo("wo", {
        completionProvider: {},
    });

    view.dispatch({ selection: { anchor: 2 } });
    startCompletion(view);
    await vi.advanceTimersByTimeAsync(100);
    answer(other, "textDocument/completion", [{ label: "world" }]);
    fail(main, "textDocument/completion", "content modified");
    await vi.advanceTimersByTimeAsync(200);
    // The editor closes its popup for all sources when one of them throws.
    expect(
        currentCompletions(view.state).map((option) => option.label),
    ).toEqual(["world"]);
    // The failure is not lost to whoever looks for it.
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
});

test("a search for references ends with the server that was asked", async () => {
    const { servers, show, accept, references } = await setup();
    const view = show("a.ts", "word");
    servers.attach(target, "1");
    const socket = await accept({ referencesProvider: true });
    view.state.facet(languageServerActions)?.showReferences(view, 0);
    await settle();
    expect(references.get("entry")?.status.type).toBe("searching");

    socket.event({ type: "stopped", reason: "failed", message: "exit 1" });
    await settle();
    // The list covers the page, so it must not wait for an answer that cannot come.
    expect(references.get("entry")?.status.type).toBe("failed");
});
