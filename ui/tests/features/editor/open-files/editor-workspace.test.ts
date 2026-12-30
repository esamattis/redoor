// @vitest-environment jsdom

import {
    afterEach,
    beforeEach,
    expect,
    onTestFinished,
    test,
    vi,
} from "vitest";
import { redo, undo, undoDepth } from "@codemirror/commands";
import { language } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { QueryClient } from "@tanstack/react-query";
import { getCM, Vim } from "@replit/codemirror-vim";
import type { DeleteEditorBufferResponse } from "#bindings/DeleteEditorBufferResponse";
import type { EditorBufferResponse } from "#bindings/EditorBufferResponse";
import type { PutEditorBufferRequest } from "#bindings/PutEditorBufferRequest";
import type { PutEditorBufferResponse } from "#bindings/PutEditorBufferResponse";

import { parseEditorPosition } from "#ui/utils/editor-position.ts";
import { EditorWorkspace } from "#ui/features/editor/open-files/editor-workspace.ts";
import type {
    ActivateRequest,
    CaretReport,
    EditorBufferApi,
} from "#ui/features/editor/open-files/editor-workspace.ts";
import { gitGutterField } from "#ui/features/editor/codemirror/git-gutter.ts";
import {
    GIT_GUTTER_HIDDEN,
    gitGutterSource,
} from "#ui/features/editor/codemirror/git-line-marks.ts";
import { parseStoredBuffer } from "#ui/features/editor/open-files/stored-buffer.ts";
import type { StoredBuffer } from "#ui/features/editor/open-files/stored-buffer.ts";
import { loadSyntaxLanguage } from "#ui/features/highlighting/editor-language.ts";

// JSDOM does not measure text ranges, while CodeMirror only needs stable stubs here.
Range.prototype.getClientRects = () => document.body.getClientRects();

Range.prototype.getBoundingClientRect = () => new DOMRect();

/** Keeps buffers like the server does: last writer wins, every write a new version. */
class FakeBufferApi implements EditorBufferApi {
    readonly stored = new Map<string, { version: number; data: unknown }>();
    readonly writes: { key: string; request: PutEditorBufferRequest }[] = [];
    readonly deletes: string[] = [];
    private nextVersion = 1;

    /** Answers like `PUT /api/v1/user/editor-buffers/{key}`. */
    async putEditorBuffer(
        key: string,
        request: PutEditorBufferRequest,
    ): Promise<PutEditorBufferResponse> {
        this.writes.push({ key, request });

        return { key, version: this.store(key, request.data) };
    }

    /** Answers like `DELETE`. */
    async deleteEditorBuffer(key: string): Promise<DeleteEditorBufferResponse> {
        this.deletes.push(key);

        return { key, deleted: this.stored.delete(key) };
    }

    /** Stores data under a new version, as a write from any computer would. */
    store(key: string, data: PutEditorBufferRequest["data"]) {
        const version = this.nextVersion;
        this.nextVersion += 1;
        this.stored.set(key, { version, data });

        return version;
    }

    /** Reads a stored buffer through the same parser the editor uses. */
    read(key: string): StoredBuffer | null {
        const stored = this.stored.get(key);

        const response: EditorBufferResponse = {
            key,
            buffer: stored === undefined ? null : stored,
        };

        return parseStoredBuffer(response);
    }
}

const settings = {
    vimMode: false,
    vimConfig: "",
    wrapLines: false,
    theme: "dark",
    editable: true,
} as const;

const noHandlers = {
    current: {
        onUpdate: () => undefined,
        onFocus: () => undefined,
        onSave: () => undefined,
        onBecameDirty: () => undefined,
        onStateReplaced: () => undefined,
    },
} satisfies ActivateRequest["handlers"];

let container: HTMLElement;

beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement("div");
    document.body.append(container);
});

afterEach(() => {
    vi.useRealTimers();
    container.remove();
});

/**
 * Creates a workspace over a fake server, dropped with its view after the test. CodeMirror is
 * loaded first, as the editor component does before it shows a file.
 */
async function createWorkspace(
    api = new FakeBufferApi(),
    leaveDefinition = () => false,
) {
    const caretLines: CaretReport[] = [];

    const workspace = new EditorWorkspace(api, new QueryClient(), {
        onCaretLine: (caret) => caretLines.push(caret),
        leaveDefinition,
    });

    onTestFinished(() => workspace.deactivate(container));
    await workspace.loadEngine();

    return { workspace, api, caretLines };
}

/** Shows a file the way the editor component does. */
function show(
    workspace: EditorWorkspace,
    request: Partial<ActivateRequest> & { key: string; deviceContent: string },
) {
    return workspace.activate({
        container,
        fileName: `${request.key}.txt`,
        stored: null,
        settings,
        lineTargets: { entry: "", link: null, reveal: null },
        handlers: noHandlers,
        ...request,
    });
}

/** Opens one file whose buffer has been written once, as after editing on this computer. */
async function syncedFile(api: FakeBufferApi) {
    const { workspace } = await createWorkspace(api);
    workspace.setOpenKeys(["a"]);
    const view = show(workspace, { key: "a", deviceContent: "base text" });
    view.dispatch({ selection: { anchor: 2 } });
    await vi.advanceTimersByTimeAsync(1000);

    return { workspace, view };
}

test("switching files keeps each file's text, selection and undo history in one view", async () => {
    const { workspace } = await createWorkspace();
    // Only open files keep their buffers when another file is shown.
    workspace.setOpenKeys(["a", "b"]);
    const view = show(workspace, { key: "a", deviceContent: "alpha" });

    view.dispatch({
        changes: { from: 5, insert: " one" },
        selection: { anchor: 2 },
    });

    const sameView = show(workspace, { key: "b", deviceContent: "beta" });
    // One CodeMirror view serves every file instead of one instance per file.
    expect(sameView).toBe(view);
    view.dispatch({ changes: { from: 0, insert: "B:" } });

    show(workspace, { key: "a", deviceContent: "alpha" });
    // File a comes back with its own edit and caret, untouched by edits to b.
    expect(view.state.doc.toString()).toBe("alpha one");
    expect(view.state.selection.main.head).toBe(2);

    undo(view);
    // Undo walks a's own history, not the edit made in b.
    expect(view.state.doc.toString()).toBe("alpha");
    redo(view);
    // Redo is kept per file as well.
    expect(view.state.doc.toString()).toBe("alpha one");
});

test("the first edit of a clean buffer reports it once, and dirtiness follows the text", async () => {
    const { workspace } = await createWorkspace();
    const onBecameDirty = vi.fn();

    const view = show(workspace, {
        key: "a",
        deviceContent: "text",
        handlers: { current: { ...noHandlers.current, onBecameDirty } },
    });

    view.dispatch({ changes: { from: 4, insert: "!" } });
    view.dispatch({ changes: { from: 5, insert: "!" } });
    // Only the change away from the device text opens the file.
    expect(onBecameDirty).toHaveBeenCalledOnce();
    // The buffer's own document drives the dirty status.
    expect(workspace.getSnapshot().get("a")?.isDirty).toBe(true);

    undo(view);
    // Undoing back to the device text makes the buffer clean again.
    expect(workspace.getSnapshot().get("a")?.isDirty).toBe(false);
});

test("device changes reach clean buffers outside history and only warn for dirty ones", async () => {
    const { workspace } = await createWorkspace();

    const view = show(workspace, {
        key: "a",
        deviceContent: "line one\nline two",
    });

    view.dispatch({ selection: { anchor: 3 } });

    workspace.applyDeviceContent("a", "line one\nline 2");
    // A clean buffer shows the new device text.
    expect(view.state.doc.toString()).toBe("line one\nline 2");
    // The caret before the external edit stays where it was.
    expect(view.state.selection.main.head).toBe(3);
    // The device change is not something the user can undo.
    expect(undoDepth(view.state)).toBe(0);

    view.dispatch({ changes: { from: 0, insert: "mine " } });
    workspace.applyDeviceContent("a", "device rewrote it");
    // A dirty buffer keeps the browser text, whatever the device holds.
    expect(view.state.doc.toString()).toBe("mine line one\nline 2");
    // The user is told that the device changed under the edits.
    expect(workspace.getSnapshot().get("a")).toEqual({
        isDirty: true,
        conflict: "device rewrote it",
    });

    workspace.discard("a", "device rewrote it");
    // Discarding loads the device text and clears the warning.
    expect(view.state.doc.toString()).toBe("device rewrote it");
    expect(workspace.getSnapshot().get("a")).toEqual({
        isDirty: false,
        conflict: null,
    });
    // Discarded edits cannot come back through undo.
    expect(undoDepth(view.state)).toBe(0);
});

test("open buffers are written debounced and restored with their history on another computer", async () => {
    const api = new FakeBufferApi();
    const first = (await createWorkspace(api)).workspace;
    first.setOpenKeys(["a"]);
    const view = show(first, { key: "a", deviceContent: "saved" });

    view.dispatch({
        changes: { from: 5, insert: " draft" },
        selection: { anchor: 2 },
    });

    // Typing does not write on every keystroke.
    expect(api.writes).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1000);
    // One write follows the pause.
    expect(api.writes).toHaveLength(1);

    view.dispatch({ changes: { from: 0, insert: ">" } });
    await vi.advanceTimersByTimeAsync(1000);
    // Each pause writes the buffer again, without any revision bookkeeping.
    expect(api.writes).toHaveLength(2);

    first.deactivate(container);
    const second = (await createWorkspace(api)).workspace;
    second.setOpenKeys(["a"]);

    const restored = show(second, {
        key: "a",
        deviceContent: "saved",
        stored: api.read("a"),
    });

    // The unsaved text continues on the other computer.
    expect(restored.state.doc.toString()).toBe(">saved draft");
    // It is still unsaved relative to the device.
    expect(second.getSnapshot().get("a")?.isDirty).toBe(true);
    undo(restored);
    // The undo history came along.
    expect(restored.state.doc.toString()).toBe("saved draft");
});

test("each buffer write reports the caret line for the open files list", async () => {
    const { workspace, caretLines } = await createWorkspace();
    workspace.setOpenKeys(["a"]);

    const view = show(workspace, {
        key: "a",
        deviceContent: "one\ntwo\nthree",
    });

    view.dispatch({ selection: { anchor: 4 } });
    // The line is reported with the debounced write, not on every caret move.
    expect(caretLines).toEqual([]);
    await vi.advanceTimersByTimeAsync(1000);
    // The write carries the line the caret is on, and that a caret move left it unedited.
    expect(caretLines).toEqual([
        { key: "a", line: 2, appliedReveal: null, dirty: false },
    ]);

    view.dispatch({ changes: { from: 0, insert: "x" } });
    await vi.advanceTimersByTimeAsync(1000);
    // An edit is reported as unsaved, so the open files list can mark the file.
    expect(caretLines.at(-1)).toMatchObject({ key: "a", dirty: true });
});

test("scrolling alone never writes, and hiding the page only writes what changed", async () => {
    const api = new FakeBufferApi();
    const { workspace, view } = await syncedFile(api);
    const writesAfterSync = api.writes.length;

    await vi.advanceTimersByTimeAsync(5000);
    // Without a document or selection change nothing is written.
    expect(api.writes).toHaveLength(writesAfterSync);

    workspace.flush();
    await vi.advanceTimersByTimeAsync(0);
    // Leaving the page with nothing new (and no scroll movement) writes nothing either.
    expect(api.writes).toHaveLength(writesAfterSync);

    view.dispatch({ selection: { anchor: 4 } });
    workspace.flush();
    await vi.advanceTimersByTimeAsync(0);
    // Leaving the page writes a pending change at once instead of after the debounce.
    expect(api.writes).toHaveLength(writesAfterSync + 1);
});

test("a restored dirty buffer warns when the device changed while the page was closed", async () => {
    const api = new FakeBufferApi();
    const first = (await createWorkspace(api)).workspace;
    first.setOpenKeys(["a"]);
    const view = show(first, { key: "a", deviceContent: "base" });
    view.dispatch({ changes: { from: 4, insert: " edit" } });
    await vi.advanceTimersByTimeAsync(1000);
    first.deactivate(container);

    const reloaded = (await createWorkspace(api)).workspace;
    reloaded.setOpenKeys(["a"]);

    const restored = show(reloaded, {
        key: "a",
        deviceContent: "changed on device",
        stored: api.read("a"),
    });

    // The browser version wins over the device text.
    expect(restored.state.doc.toString()).toBe("base edit");
    // The change on the device is reported against the stored base.
    expect(reloaded.getSnapshot().get("a")?.conflict).toBe("changed on device");
});

test("a newer copy from another computer is adopted on focus when nothing is unwritten", async () => {
    const api = new FakeBufferApi();
    const { workspace, view } = await syncedFile(api);
    const ownCopy = api.read("a");

    workspace.receiveStored("a", ownCopy);
    // Refocusing the window returns this tab's own write, which must not move anything.
    expect(view.state.selection.main.head).toBe(2);

    // Another computer continues the file: its edit and caret are stored under a new version.
    const elsewhere = view.state.update({
        changes: { from: 9, insert: " more" },
        selection: { anchor: 14 },
    }).state;

    api.store("a", { ...ownCopy?.data, state: elsewhere.toJSON() });
    workspace.receiveStored("a", api.read("a"));
    // Coming back to this computer continues exactly where the other one stopped.
    expect(view.state.doc.toString()).toBe("base text more");
    expect(view.state.selection.main.head).toBe(14);
});

test("a fetch arriving after a local edit or move never moves the cursor", async () => {
    const api = new FakeBufferApi();
    const { workspace, view } = await syncedFile(api);
    const ownCopy = api.read("a");

    const elsewhere = view.state.update({
        changes: { from: 0, insert: "remote " },
        selection: { anchor: 0 },
    }).state;

    api.store("a", { ...ownCopy?.data, state: elsewhere.toJSON() });
    const newerCopy = api.read("a");

    // The user moves the caret before the focus read returns.
    view.dispatch({ selection: { anchor: 5 } });
    workspace.receiveStored("a", newerCopy);
    // Local changes the server has not seen win over the copy that arrived after them.
    expect(view.state.doc.toString()).toBe("base text");
    expect(view.state.selection.main.head).toBe(5);

    await vi.advanceTimersByTimeAsync(1000);
    // This tab's write is now the newest (last writer wins).
    expect(api.read("a")?.version).toBeGreaterThan(newerCopy?.version ?? 0);

    workspace.receiveStored("a", newerCopy);
    // The same slow read landing after the write is older than it, so nothing moves.
    expect(view.state.doc.toString()).toBe("base text");
    expect(view.state.selection.main.head).toBe(5);
});

test("closing a file discards its edits and deletes its stored copy", async () => {
    const api = new FakeBufferApi();
    const { workspace, view } = await syncedFile(api);
    view.dispatch({ changes: { from: 0, insert: "draft " } });

    workspace.close("a");
    await vi.advanceTimersByTimeAsync(5000);
    // The shown file falls back to the device text.
    expect(view.state.doc.toString()).toBe("base text");
    // The stored copy is deleted, so the draft cannot come back on another computer.
    expect(api.deletes).toEqual(["a"]);
    expect(api.read("a")).toBeNull();
    // No write follows for a closed file.
    expect(api.writes).toHaveLength(1);
});

test("discarding changes reverts to the device text and writes the clean copy at once", async () => {
    const api = new FakeBufferApi();
    const { workspace, view } = await syncedFile(api);
    view.dispatch({ changes: { from: 0, insert: "draft " } });
    await vi.advanceTimersByTimeAsync(5000);
    // The draft reached the server, which is what a reload would restore.
    expect(api.read("a")?.data.dirty).toBe(true);

    workspace.discardToDevice("a");
    // The buffer shows the device text again and has nothing to save.
    expect(view.state.doc.toString()).toBe("base text");
    expect(workspace.isDirty("a")).toBe(false);
    // The revert is in the undo history, so a mistaken discard can be taken back.
    expect(undoDepth(view.state)).toBeGreaterThan(0);

    await vi.advanceTimersByTimeAsync(0);
    // The clean copy replaces the draft without waiting for the debounce, so a reload right
    // after does not restore the discarded edits.
    expect(api.read("a")?.data.dirty).toBe(false);
    expect(api.read("a")?.data.state.doc).toBe("base text");
    // The file stays open, so its stored copy is rewritten rather than deleted.
    expect(api.deletes).toEqual([]);

    undo(view);
    // Undo brings the discarded edits back as unsaved changes.
    expect(view.state.doc.toString()).toBe("draft base text");
    expect(workspace.isDirty("a")).toBe(true);
});

test("discarding tells the chrome about the replaced state, since setState emits no update", async () => {
    const { workspace } = await createWorkspace();
    const replaced: EditorState[] = [];

    const view = show(workspace, {
        key: "a",
        deviceContent: "base text",
        handlers: {
            current: {
                ...noHandlers.current,
                onStateReplaced: (state) => replaced.push(state),
            },
        },
    });

    view.dispatch({
        changes: { from: 0, insert: "draft " },
        selection: { anchor: 0, head: 5 },
    });
    workspace.discard("a", "base text");
    // Without this the Copy selection action would still offer the discarded "draft".
    expect(replaced).toHaveLength(1);
    expect(replaced[0]?.selection.main.empty).toBe(true);
});

/** The caret's line and the selected text, which a jump to a single place leaves empty. */
function selectedRange(view: EditorView) {
    const { from, to } = view.state.selection.main;

    return {
        line: view.state.doc.lineAt(from).number,
        text: view.state.sliceDoc(from, to),
    };
}

test("a link goes to a column or selects its range, clamped to the text", async () => {
    const { workspace } = await createWorkspace();
    const view = show(workspace, {
        key: "a",
        deviceContent: `one
two
three`,
    });

    /** Follows a link like a new history entry does. */
    const follow = (hash: string) => {
        const position = parseEditorPosition(hash);

        if (position === null) {
            throw new Error(`Not a position: ${hash}`);
        }

        workspace.goToTarget("a", {
            entry: hash,
            link: { position, entry: hash },
            reveal: null,
        });
    };

    follow("L2C3");
    // Columns count from one and stand before their character.
    expect(view.state.selection.main).toMatchObject({ from: 6, to: 6 });

    follow("L1-L2");
    // Ends without a column mean whole lines.
    expect(selectedRange(view).text).toBe(`one
two`);

    follow("L1C2-L3C3");
    expect(selectedRange(view).text).toBe(`ne
two
th`);

    follow("L3C3-L1C2");
    // A link written backwards still means the text between its ends.
    expect(selectedRange(view).text).toBe(`ne
two
th`);

    follow("L2-L1");
    expect(selectedRange(view).text).toBe(`one
two`);

    follow("L2C2-L90C50");
    // The file may have become shorter since the link was made.
    expect(selectedRange(view).text).toBe(`wo
three`);
});

test("a line request of the open files list is shown once, also after moving to another computer", async () => {
    const api = new FakeBufferApi();
    const first = (await createWorkspace(api)).workspace;
    first.setOpenKeys(["a"]);
    const content = "one\ntwo\nthree\nfour";
    const reveal = { position: { line: 3 }, entry: "r1" };

    const view = show(first, {
        key: "a",
        deviceContent: content,
        lineTargets: { entry: "", link: null, reveal },
    });

    // The caret goes to the line without selecting it, so typing cannot replace the line.
    expect(selectedRange(view)).toEqual({ line: 3, text: "" });

    view.dispatch({ selection: { anchor: 0 } });
    first.goToTarget("a", { entry: "", link: null, reveal });
    // The same request does not pull the caret back once it was applied.
    expect(view.state.selection.main.head).toBe(0);

    await vi.advanceTimersByTimeAsync(1000);
    first.deactivate(container);
    const second = (await createWorkspace(api)).workspace;
    second.setOpenKeys(["a"]);

    const restored = show(second, {
        key: "a",
        deviceContent: content,
        stored: api.read("a"),
        lineTargets: { entry: "", link: null, reveal },
    });

    // The applied request is stored with the buffer, so another computer keeps the caret.
    expect(restored.state.selection.main.head).toBe(0);

    second.goToTarget("a", {
        entry: "",
        link: null,
        reveal: { position: { line: 2 }, entry: "r2" },
    });
    // A new request for the file on screen moves to its line right away.
    expect(selectedRange(restored)).toEqual({ line: 2, text: "" });
});

test("following a link to a file supersedes its pending line request", async () => {
    const { workspace } = await createWorkspace();
    workspace.setOpenKeys(["a"]);
    const content = "one\ntwo\nthree\nfour";
    const reveal = { position: { line: 3 }, entry: "r1" };

    const view = show(workspace, {
        key: "a",
        deviceContent: content,
        lineTargets: {
            entry: "",
            link: { position: { line: 4 }, entry: "history-1" },
            reveal,
        },
    });

    // The link is the newer, explicit choice, so its line wins.
    expect(selectedRange(view)).toEqual({ line: 4, text: "" });

    workspace.goToTarget("a", { entry: "", link: null, reveal });
    // The request counts as applied, so it does not move the caret later.
    expect(selectedRange(view)).toEqual({ line: 4, text: "" });
});

/** The Git gutter marks of the shown state, as `line:change:staged` for compact asserts. */
function gitMarks(view: EditorView) {
    const marks: string[] = [];
    const cursor = view.state.field(gitGutterField).markers.iter();

    while (cursor.value !== null) {
        const element = cursor.value.toDOM?.(view);
        const line = view.state.doc.lineAt(cursor.from).number;
        const data = element instanceof HTMLElement ? element.dataset : {};
        marks.push(
            `${String(line)}:${data.gitLineChange ?? "?"}:${data.gitLineStaged ?? "?"}`,
        );
        cursor.next();
    }

    return marks;
}

test("the Git gutter follows typing after a pause and survives a discard", async () => {
    const { workspace } = await createWorkspace();
    const view = show(workspace, { key: "a", deviceContent: "one\ntwo\n" });
    // Outside a repository the gutter is not part of the editor at all.
    expect(view.dom.querySelector(".cm-gitGutter")).toBeNull();

    const source = gitGutterSource({
        status: "bases",
        index: "one\ntwo\n",
        head: { type: "same_as_index" },
    });

    workspace.setGitGutter("a", source);
    // Inside one it appears, with no marks while the buffer equals the index.
    expect(view.dom.querySelector(".cm-gitGutter")).not.toBeNull();
    expect(gitMarks(view)).toEqual([]);

    view.dispatch({ changes: { from: 0, insert: "zero\n" } });
    // The diff waits for a pause in typing instead of running per keystroke.
    expect(gitMarks(view)).toEqual([]);
    await vi.advanceTimersByTimeAsync(300);
    // The inserted line is compared with the index once typing paused.
    expect(gitMarks(view)).toEqual(["1:added:false"]);

    workspace.discard("a", "ONE\ntwo\n");
    // A discard builds a new state, which must keep the gutter and mark the new text.
    expect(gitMarks(view)).toEqual(["1:modified:false"]);

    workspace.setGitGutter("a", GIT_GUTTER_HIDDEN);
    // Leaving the repository removes the gutter again.
    expect(view.dom.querySelector(".cm-gitGutter")).toBeNull();
});

test("a file opens at once as plain text and gains its grammar once it has loaded", async () => {
    const { workspace } = await createWorkspace();

    const view = show(workspace, {
        key: "a",
        fileName: "main.rs",
        deviceContent: "fn main() {}",
    });

    // The grammar is a chunk of its own, so the file must not wait for it to show.
    expect(view.state.facet(language)).toBeNull();
    await loadSyntaxLanguage("rust");
    // The shown state is reconfigured with the grammar as soon as the load resolves.
    expect(view.state.facet(language)?.name).toBe("rust");
});

test("Back returns to the caret of a jump, also in a file that was only read", async () => {
    const { workspace } = await createWorkspace();
    const content = Array.from(
        { length: 50 },
        (_, line) => `line ${line}`,
    ).join(
        `
`,
    );
    const first = {
        entry: "1",
        link: { position: { line: 3 }, entry: "1" },
        reveal: null,
    };
    const view = show(workspace, {
        key: "a",
        deviceContent: content,
        lineTargets: first,
    });
    const jumpedFrom = view.state.doc.line(30).from + 4;
    view.dispatch({ selection: { anchor: jumpedFrom } });
    workspace.rememberPlace("1");

    show(workspace, {
        key: "b",
        deviceContent: "definition",
        lineTargets: { entry: "2", link: null, reveal: null },
    });
    // Precondition: a file that is not open loses its buffer, and with it the caret.
    expect(workspace.document("a")).toBeNull();

    show(workspace, {
        key: "a",
        deviceContent: content,
        lineTargets: first,
    });
    // Not line 3 of the link, and without selecting the line, which typing would replace.
    expect(view.state.selection.main).toMatchObject({
        anchor: jumpedFrom,
        head: jumpedFrom,
    });

    view.dispatch({ selection: { anchor: 0 } });
    workspace.goToTarget("a", {
        entry: "3",
        link: { position: { line: 10 }, entry: "3" },
        reveal: null,
    });
    // A new visit through a link still goes to its line.
    expect(view.state.selection.main.from).toBe(view.state.doc.line(10).from);
});

test("Back leaves the selection of an open file alone when it is still at the jump", async () => {
    const { workspace } = await createWorkspace();
    workspace.setOpenKeys(["a"]);
    const lineTargets = { entry: "1", link: null, reveal: null };
    const view = show(workspace, {
        key: "a",
        deviceContent: "some text",
        lineTargets,
    });
    view.dispatch({ selection: { anchor: 0, head: 4 } });
    workspace.rememberPlace("1");
    show(workspace, { key: "b", deviceContent: "definition" });
    show(workspace, { key: "a", deviceContent: "some text", lineTargets });
    // Its buffer kept the exact state, which is better than the remembered place.
    expect(view.state.selection.main).toMatchObject({ anchor: 0, head: 4 });
});

/** Presses `gb` in Vim's normal mode. */
function pressGoBack(view: EditorView) {
    const cm = getCM(view);

    if (cm === null) {
        throw new Error("Missing Vim adapter");
    }

    for (const key of ["g", "b"]) {
        cm.operation(() => Vim.handleKey(cm, key, "user"));
    }
}

/** Moves the caret the way following a definition within the file does. */
function jumpWithin(view: EditorView, target: number) {
    view.dispatch({
        selection: { anchor: target },
        userEvent: "select.definition",
    });
}

test("gb returns from jumps within a file before it leaves the file", async () => {
    const leaveDefinition = vi.fn(() => true);
    const { workspace } = await createWorkspace(
        new FakeBufferApi(),
        leaveDefinition,
    );
    workspace.setOpenKeys(["a", "b"]);
    const vim = { ...settings, vimMode: true };
    const request = {
        key: "a",
        deviceContent: "one two three four",
        settings: vim,
        lineTargets: { entry: "1", link: null, reveal: null },
    };
    const view = show(workspace, request);
    view.dispatch({ selection: { anchor: 4 } });
    jumpWithin(view, 8);
    jumpWithin(view, 14);
    view.dispatch({ changes: { from: 0, insert: "zero " } });

    pressGoBack(view);
    // The start of the last jump, moved along by the text inserted before it.
    expect(view.state.selection.main.head).toBe(13);

    show(workspace, {
        key: "b",
        deviceContent: "other",
        settings: vim,
        lineTargets: { entry: "2", link: null, reveal: null },
    });
    // A link to a line selects it, which puts Vim in visual mode.
    view.dispatch({ selection: { anchor: 0, head: 5 } });
    pressGoBack(view);
    // The other file was opened by a jump, so only the browser history can return from it.
    expect(leaveDefinition).toHaveBeenCalledTimes(1);

    show(workspace, {
        ...request,
        lineTargets: { entry: "3", link: null, reveal: null },
    });
    pressGoBack(view);
    // The jump left in the first file belongs to an older visit of it, not to this one.
    expect(leaveDefinition).toHaveBeenCalledTimes(2);

    show(workspace, request);
    pressGoBack(view);
    expect(view.state.selection.main.head).toBe(9);
    // Returning within the file must not touch the browser history.
    expect(leaveDefinition).toHaveBeenCalledTimes(2);
});

test("gb is ordinary text in insert mode", async () => {
    const { workspace } = await createWorkspace();
    const view = show(workspace, {
        key: "a",
        deviceContent: "one",
        settings: { ...settings, vimMode: true },
    });
    const cm = getCM(view);

    if (cm === null) {
        throw new Error("Missing Vim adapter");
    }

    cm.operation(() => Vim.handleKey(cm, "i", "user"));
    // An unhandled key is inserted by CodeMirror instead of running a command.
    expect(Vim.handleKey(cm, "g", "user")).toBeUndefined();
    expect(Vim.handleKey(cm, "b", "user")).toBeUndefined();
});

test("gb without a jump stays where it is and says so", async () => {
    const { workspace } = await createWorkspace();
    const view = show(workspace, {
        key: "a",
        deviceContent: "one two",
        settings: { ...settings, vimMode: true },
    });
    view.dispatch({ selection: { anchor: 4 } });
    // Already on the definition, so this is not a jump.
    jumpWithin(view, 4);
    pressGoBack(view);
    expect(view.state.selection.main.head).toBe(4);
    // Silence would look like a broken key.
    expect(view.dom.textContent).toContain(
        "No definition jump to go back from",
    );
});
