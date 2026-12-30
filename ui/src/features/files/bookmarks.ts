import { moveKeyedSubsequence } from "#ui/utils/reorder.ts";
import type { ItemMove } from "#ui/utils/reorder.ts";
import type { Bookmark } from "#ui/state/user-state.ts";

/** Identifies one bookmarked path so the same file cannot be stored twice. */
export function getBookmarkKey(bookmark: Pick<Bookmark, "agentId" | "path">) {
    return `${bookmark.agentId}:${bookmark.path}`;
}

/** Lets menus and the agent list share one membership check. */
export function isPathBookmarked(
    bookmarks: Bookmark[],
    target: Pick<Bookmark, "agentId" | "path">,
) {
    const targetKey = getBookmarkKey(target);

    return bookmarks.some((bookmark) => getBookmarkKey(bookmark) === targetKey);
}

/**
 * Reorders one device's bookmarks inside the global list.
 * Other devices keep their slots so a local drag cannot transfer ownership.
 */
export function reorderBookmarks(
    bookmarks: Bookmark[],
    agentId: string,
    move: ItemMove,
) {
    return moveKeyedSubsequence(
        bookmarks,
        {
            keyOf: getBookmarkKey,
            inScope: (bookmark) => bookmark.agentId === agentId,
        },
        move,
    );
}

/** Bookmarking is a toggle so the same menu item can add or remove. */
export function toggleBookmark(bookmarks: Bookmark[], bookmark: Bookmark) {
    if (isPathBookmarked(bookmarks, bookmark)) {
        const targetKey = getBookmarkKey(bookmark);

        return bookmarks.filter((entry) => getBookmarkKey(entry) !== targetKey);
    }

    return [...bookmarks, bookmark];
}
