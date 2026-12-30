import { moveKeyedSubsequence } from "#ui/utils/reorder.ts";
import type { ItemMove } from "#ui/utils/reorder.ts";

/** Drops repeated saved ids so the first remembered placement wins. */
function dedupeIds(ids: string[]) {
    const seen = new Set<string>();
    const ordered: string[] = [];

    for (const id of ids) {
        if (seen.has(id)) {
            continue;
        }

        seen.add(id);
        ordered.push(id);
    }

    return ordered;
}

/**
 * Shows saved devices first, then inventory devices that have no saved slot.
 * Unavailable ids stay out of the render list without being forgotten by a later move.
 */
export function resolveDeviceOrder(savedIds: string[], inventoryIds: string[]) {
    const seen = new Set<string>();
    const ordered: string[] = [];

    for (const id of dedupeIds(savedIds)) {
        seen.add(id);

        if (inventoryIds.includes(id)) {
            ordered.push(id);
        }
    }

    for (const id of inventoryIds) {
        if (seen.has(id)) {
            continue;
        }

        seen.add(id);
        ordered.push(id);
    }

    return ordered;
}

/**
 * Records a visible device move without normalizing a cancelled gesture.
 * Unavailable ids stay in their saved slots so a returning device keeps its place.
 */
export function commitDeviceOrder(
    savedIds: string[],
    inventoryIds: string[],
    move: ItemMove,
) {
    if (
        !inventoryIds.includes(move.activeId) ||
        !inventoryIds.includes(move.overId)
    ) {
        return savedIds;
    }

    const complete = dedupeIds(savedIds);

    for (const id of inventoryIds) {
        if (!complete.includes(id)) {
            complete.push(id);
        }
    }

    const inventory = new Set(inventoryIds);

    const next = moveKeyedSubsequence(
        complete,
        {
            keyOf: (id) => id,
            inScope: (id) => inventory.has(id),
        },
        move,
    );

    if (next === complete) {
        return savedIds;
    }

    return next;
}
