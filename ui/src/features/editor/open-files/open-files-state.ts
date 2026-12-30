import { getOpenFileKey, isFileOpen } from "./open-file-list.ts";
import type { OpenFile, OpenFileReveal } from "#ui/state/user-state.ts";

/**
 * Maximum number of preview open files kept automatically when viewing files. Older previews
 * are closed first once this cap is exceeded; permanent open files do not count toward it.
 */
export const MAX_PREVIEW_OPEN_FILES = 5;

/** Whether an open file is a temporary preview rather than a pinned open file. */
export function isPreviewOpenFile(file: Pick<OpenFile, "preview">) {
    return file.preview === true;
}

/**
 * Adds a viewed file as a preview entry, or refreshes its recency if it is already a preview.
 * Permanent open files are never demoted. When previews exceed `MAX_PREVIEW_OPEN_FILES`, the
 * oldest clean preview is evicted first so browsing does not pile up entries.
 */
export function openPreviewFile(
    openFiles: OpenFile[],
    file: OpenFile,
    now = Date.now(),
): OpenFile[] {
    const targetKey = getOpenFileKey(file);
    const existing = openFiles.find(
        (entry) => getOpenFileKey(entry) === targetKey,
    );

    if (existing !== undefined) {
        if (!isPreviewOpenFile(existing) || existing.touchedAt === now) {
            return openFiles;
        }

        return openFiles.map((entry) =>
            entry === existing ? { ...entry, touchedAt: now } : entry,
        );
    }

    const next: OpenFile[] = [
        ...openFiles,
        { ...file, preview: true, touchedAt: now },
    ];

    let previewCount = next.filter((entry) => isPreviewOpenFile(entry)).length;

    while (previewCount > MAX_PREVIEW_OPEN_FILES) {
        let oldestIndex = -1;
        let oldestTouchedAt = Number.POSITIVE_INFINITY;

        for (let index = 0; index < next.length; index += 1) {
            const entry = next[index];

            if (
                entry === undefined ||
                !isPreviewOpenFile(entry) ||
                getOpenFileKey(entry) === targetKey ||
                entry.dirty === true
            ) {
                continue;
            }

            const touchedAt = entry.touchedAt ?? 0;

            if (touchedAt < oldestTouchedAt) {
                oldestTouchedAt = touchedAt;
                oldestIndex = index;
            }
        }

        if (oldestIndex === -1) {
            break;
        }

        next.splice(oldestIndex, 1);
        previewCount -= 1;
    }

    return next;
}

/**
 * Appends a newly opened file so later files stay below earlier ones.
 * Opening a file that is already open keeps its place instead of jumping to the bottom;
 * if it was a preview, it is promoted in place to a permanent open file.
 */
export function openFile(
    openFiles: OpenFile[],
    file: OpenFile,
    now = Date.now(),
) {
    const targetKey = getOpenFileKey(file);
    const existing = openFiles.find(
        (entry) => getOpenFileKey(entry) === targetKey,
    );

    if (existing !== undefined) {
        if (!isPreviewOpenFile(existing)) {
            return openFiles;
        }

        return openFiles.map((entry) => {
            if (entry !== existing) {
                return entry;
            }

            const { preview: _preview, ...rest } = entry;

            return { ...rest, touchedAt: now };
        });
    }

    const { preview: _preview, ...rest } = file;

    return [...openFiles, { ...rest, touchedAt: now }];
}

/**
 * Opens a file without going to it, from a diff or search result. With a line, the file is
 * also asked to show that line the next time it is shown; an already open file keeps its
 * place in the list and only gets the new line, since the user asked to look there now. A
 * preview entry is promoted to a permanent open file. The shown caret line moves along at
 * once, so the menu confirms the click before any visit.
 */
export function openFileAtLine(
    openFiles: OpenFile[],
    file: OpenFile,
    reveal: OpenFileReveal | undefined,
) {
    const now = Date.now();

    if (reveal === undefined) {
        return openFile(openFiles, file, now);
    }

    if (!isFileOpen(openFiles, file)) {
        const { preview: _preview, ...rest } = file;

        return [
            ...openFiles,
            { ...rest, reveal, line: reveal.line, touchedAt: now },
        ];
    }

    const targetKey = getOpenFileKey(file);

    return openFiles.map((entry) => {
        if (getOpenFileKey(entry) !== targetKey) {
            return entry;
        }

        const { preview: _preview, ...rest } = entry;

        return { ...rest, reveal, line: reveal.line, touchedAt: now };
    });
}

/**
 * Finds, for open files that share a name, the fewest parent directories that tell them
 * apart, so the open files list does not show several identical `SKILL.md` rows. Files with
 * a unique name get no entry. The same path on two devices cannot be told apart by its
 * directories, so those copies are left to the device name the row already shows.
 */
export function getOpenFileParentLabels(
    openFiles: readonly OpenFile[],
): Map<string, string> {
    const labels = new Map<string, string>();
    const pathsByName = new Map<string, Set<string>>();

    for (const file of openFiles) {
        const paths = pathsByName.get(file.name) ?? new Set<string>();
        paths.add(file.path);
        pathsByName.set(file.name, paths);
    }

    for (const file of openFiles) {
        const others = [...(pathsByName.get(file.name) ?? [])].flatMap(
            (path) => (path === file.path ? [] : [getParentSegments(path)]),
        );

        if (others.length === 0) {
            continue;
        }

        const parents = getParentSegments(file.path);

        // Grows the shown suffix of parents until no other path ends with the same one.
        for (let count = 1; count <= parents.length; count += 1) {
            const suffix = parents.slice(-count);

            const isShared = others.some(
                (other) =>
                    other.length >= count &&
                    other
                        .slice(-count)
                        .every((segment, index) => segment === suffix[index]),
            );

            if (!isShared || count === parents.length) {
                labels.set(getOpenFileKey(file), suffix.join("/"));
                break;
            }
        }
    }

    return labels;
}

/** Splits a path into its directory names, without the file name or empty segments. */
function getParentSegments(path: string): string[] {
    return path
        .split("/")
        .filter((segment) => segment !== "")
        .slice(0, -1);
}
