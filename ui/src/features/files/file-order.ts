import type { LsEntry } from "#bindings/LsEntry";
import type { FileSortColumn, FileSortDirection } from "./browser-search.ts";

/**
 * Sort entries case-insensitively with dot-prefixed entries last.
 */
export function sortFileEntries<T extends { name: string }>(entries: T[]): T[] {
    return [...entries].sort((a, b) => {
        const aIsDot = a.name.startsWith(".");
        const bIsDot = b.name.startsWith(".");

        if (aIsDot !== bIsDot) {
            return aIsDot ? 1 : -1;
        }

        return a.name.localeCompare(b.name, undefined, {
            sensitivity: "base",
        });
    });
}

/** Pairs a listing column with its direction, which together decide the displayed order. */
export type FileSort = {
    column: FileSortColumn;
    direction: FileSortDirection;
};

/**
 * A listing order: the chosen column and direction, plus what the Git column sorts by. The
 * Git status is not part of the listing, so `gitRank` ranks an entry by its name (lower
 * first); it is null while the status is loading or after the walk timed out.
 */
export type FileOrder = {
    sort: FileSort;
    gitRank: ((name: string) => number) | null;
};

/**
 * Compares one selected column, keeping hidden entries last when names break ties. Without
 * a Git rank the Git sort falls back to the name order, so rows never move until the status
 * they would be sorted by is known.
 */
export function compareFileEntries(
    left: LsEntry,
    right: LsEntry,
    order: FileOrder,
): number {
    const sort = order.sort;
    const gitRank = order.gitRank;
    let comparison = 0;

    if (sort.column === "git") {
        comparison =
            gitRank === null ? 0 : gitRank(left.name) - gitRank(right.name);
    } else if (sort.column === "size") {
        comparison = left.size - right.size;
    } else if (sort.column === "modified") {
        comparison = left.modified_at - right.modified_at;
    } else if (sort.column !== "name") {
        const leftValue = left[sort.column] ?? "";
        const rightValue = right[sort.column] ?? "";
        comparison = leftValue.localeCompare(rightValue, undefined, {
            sensitivity: "base",
        });
    }

    if (comparison !== 0) {
        return sort.direction === "ascending" ? comparison : -comparison;
    }

    const leftIsHidden = left.name.startsWith(".");
    const rightIsHidden = right.name.startsWith(".");

    if (leftIsHidden !== rightIsHidden) {
        return leftIsHidden ? 1 : -1;
    }

    const nameComparison = left.name.localeCompare(right.name, undefined, {
        sensitivity: "base",
    });

    return sort.direction === "ascending" ? nameComparison : -nameComparison;
}
