import type { CaretReport } from "./editor-workspace.ts";
import { moveKeyedItems } from "#ui/utils/reorder.ts";
import type { ItemMove } from "#ui/utils/reorder.ts";
import type { OpenFile, UserState } from "#ui/state/user-state.ts";

/**
 * How stale an open file's `touchedAt` may get before a caret report refreshes it. Buffer
 * writes come with every debounced edit, so refreshing on each would turn typing into a
 * stream of settings writes; minutes are far finer than any auto-close delay.
 */
export const TOUCH_REFRESH_MS = 10 * 60 * 1000;

/**
 * Identifies one open file so the same path cannot be listed twice. It is also the key of
 * the file's editor buffer, which the server derives the same way from the open files list.
 */
export function getOpenFileKey(file: Pick<OpenFile, "agentId" | "path">) {
    return `${file.agentId}:${file.path}`;
}

/** Lets the editor button and the left menu share one membership check. */
export function isFileOpen(
    openFiles: OpenFile[],
    target: Pick<OpenFile, "agentId" | "path">,
) {
    const targetKey = getOpenFileKey(target);

    return openFiles.some((file) => getOpenFileKey(file) === targetKey);
}

/**
 * Records where an open file's caret is and whether it has unsaved edits, as its buffer is
 * written, and that the file was touched, since a buffer is only written when the user edits
 * or scrolls it. An unchanged line and unsaved state with a recent touch keeps the same list,
 * so moving within a line or retyping it sends no settings write. While a line request the
 * buffer has not applied is pending, the caret has not gone there yet, so the requested line
 * stays listed and only the unsaved state follows the buffer.
 */
export function setOpenFileLine(
    openFiles: OpenFile[],
    caret: CaretReport,
    now = Date.now(),
) {
    const target = openFiles.find((file) => getOpenFileKey(file) === caret.key);

    if (target === undefined) {
        return openFiles;
    }

    const isDirtyUnchanged = (target.dirty === true) === caret.dirty;

    if (
        target.reveal !== undefined &&
        target.reveal.id !== caret.appliedReveal
    ) {
        return isDirtyUnchanged
            ? openFiles
            : openFiles.map((file) =>
                  file === target ? { ...file, dirty: caret.dirty } : file,
              );
    }

    const isTouchFresh =
        target.touchedAt !== undefined &&
        now - target.touchedAt < TOUCH_REFRESH_MS;

    if (target.line === caret.line && isDirtyUnchanged && isTouchFresh) {
        return openFiles;
    }

    return openFiles.map((file) =>
        file === target
            ? { ...file, line: caret.line, dirty: caret.dirty, touchedAt: now }
            : file,
    );
}

/**
 * Marks open files as touched now, when one is shown or left. Unknown keys are ignored, so a
 * file closed meanwhile is not brought back, and an untouched list keeps its identity.
 */
export function touchOpenFiles(
    openFiles: OpenFile[],
    keys: ReadonlySet<string>,
    now = Date.now(),
) {
    if (!openFiles.some((file) => keys.has(getOpenFileKey(file)))) {
        return openFiles;
    }

    return openFiles.map((file) =>
        keys.has(getOpenFileKey(file)) ? { ...file, touchedAt: now } : file,
    );
}

/**
 * The open files untouched for longer than the user's auto-close delay, which the sweep
 * closes unless they have unsaved changes or are on screen. Files without a touch time are
 * not stale: the sweep stamps them first, so they get the full delay from then on.
 */
export function getStaleOpenFiles(
    userState: Pick<
        UserState,
        "openFiles" | "autoCloseOpenFiles" | "autoCloseOpenFilesAfterHours"
    >,
    now = Date.now(),
): OpenFile[] {
    if (!userState.autoCloseOpenFiles) {
        return [];
    }

    const maxAgeMs = userState.autoCloseOpenFilesAfterHours * 60 * 60 * 1000;

    return userState.openFiles.filter(
        (file) =>
            file.touchedAt !== undefined && now - file.touchedAt > maxAgeMs,
    );
}

/** Gives files opened before touch times were recorded one now, so their delay can start. */
export function stampUntouchedOpenFiles(
    openFiles: OpenFile[],
    now = Date.now(),
) {
    if (openFiles.every((file) => file.touchedAt !== undefined)) {
        return openFiles;
    }

    return openFiles.map((file) =>
        file.touchedAt === undefined ? { ...file, touchedAt: now } : file,
    );
}

/** Drops one open file without reordering the files that remain. */
export function closeFile(
    openFiles: OpenFile[],
    target: Pick<OpenFile, "agentId" | "path">,
) {
    const targetKey = getOpenFileKey(target);

    return openFiles.filter((file) => getOpenFileKey(file) !== targetKey);
}

/** Shares open file order between the sidebar and the menu drawer over the editor. */
export function reorderOpenFiles(openFiles: OpenFile[], move: ItemMove) {
    return moveKeyedItems(openFiles, getOpenFileKey, move);
}
