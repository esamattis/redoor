import * as React from "react";

import { browserRoute } from "#ui/state/browser-route.ts";
import { formatEditorPosition } from "#ui/utils/editor-position.ts";
import type { EditorPosition } from "#ui/utils/editor-position.ts";

/** Names where a result leads, with the place a match in a file's contents should reveal. */
export type ResultTarget = { path: string; position?: EditorPosition };

/** Where the reader left a list of results when they opened one of them. */
export type ResultPlace = {
    /** How far the dialog was scrolled, since the dialog scrolls itself, not the page. */
    scrollTop: number;
    /**
     * The opened result, so arrow keys continue from it. It is known by its target instead of
     * its index, because a search that had to run again may list its results in another order.
     */
    opened: ResultTarget;
};

/** Writes a target's place as a URL fragment, or undefined for a whole file. */
function positionHash(target: ResultTarget) {
    return target.position === undefined
        ? undefined
        : formatEditorPosition(target.position);
}

/** Describes the link to a result, for `Link` and `navigate`, like `browserRoute`. */
export function resultRoute(
    device: { id?: string; name: string },
    target: ResultTarget,
) {
    return {
        ...browserRoute(device, target.path),
        search: {},
        hash: positionHash(target),
    };
}

/** Marks a result's focusable element with its target, so `useRestoredResults` can find it. */
export function resultTargetAttributes(target: ResultTarget) {
    return {
        "data-result-path": target.path,
        "data-result-position": positionHash(target),
    };
}

/** Finds the first row of a target. A repeated target leads to the same place anyway. */
function findResult(results: HTMLElement | null, target: ResultTarget) {
    return [
        ...(results?.querySelectorAll<HTMLElement>("[data-result-path]") ?? []),
    ].find(
        (element) =>
            element.dataset.resultPath === target.path &&
            element.dataset.resultPosition === positionHash(target),
    );
}

/**
 * Puts the reader back where they left a dialog's results: its scroll offset, with focus on the
 * opened row. TanStack's scroll restoration cannot do this, since the dialog scrolls itself and
 * opens only after the route renders. Call it from the component that renders the `Dialog`, so
 * its effect runs after the dialog's own one, which would otherwise take the focus back.
 *
 * Each `place` object is restored at most once, when `isReady` says that the results are
 * rendered as completely as they will be. A reader who scrolls, moves focus or presses
 * something before that has started anew, and is not pulled away from it.
 */
export function useRestoredResults(options: {
    /** An element inside the dialog that contains the rows. */
    resultsRef: React.RefObject<HTMLElement | null>;
    place: ResultPlace | undefined;
    isReady: boolean;
}) {
    const { resultsRef, place, isReady } = options;

    /** The place that was restored or given up, or that the reader is still at. */
    const settledPlace = React.useRef<ResultPlace>(undefined);

    React.useEffect(() => {
        const dialog = resultsRef.current?.closest("dialog");

        if (place === undefined) {
            // An entry without a place was shown in the same dialog, so returning to the
            // previous one has to restore its place again.
            settledPlace.current = undefined;

            return;
        }

        if (
            settledPlace.current === place ||
            dialog === null ||
            dialog === undefined
        ) {
            return;
        }

        if (isReady) {
            settledPlace.current = place;
            findResult(resultsRef.current, place.opened)?.focus({
                preventScroll: true,
            });
            dialog.scrollTop = place.scrollTop;

            return;
        }

        const initialFocus = document.activeElement;
        const listeners = new AbortController();

        const giveUp = () => {
            settledPlace.current = place;
            listeners.abort();
        };

        // Listens for the reader's input instead of `scroll`, because the router scrolls the
        // dialog on its own when the query cache still has rows to show. A pointer press also
        // covers the scrollbar and a finger about to tap a row, which must not move away.
        for (const type of ["wheel", "pointerdown", "keydown"]) {
            dialog.addEventListener(type, giveUp, {
                signal: listeners.signal,
                passive: true,
            });
        }

        // Returning to the browser window focuses the same element again, which is no move.
        dialog.addEventListener(
            "focusin",
            (event) => {
                if (event.target !== initialFocus) {
                    giveUp();
                }
            },
            { signal: listeners.signal },
        );

        return () => listeners.abort();
    }, [resultsRef, place, isReady]);

    /**
     * Takes the place to store when a result is opened. The reader is still there, so it is
     * restored only by the dialog they return to. It never changes, so memoized rows can get a
     * callback built on it.
     */
    const takePlace = React.useCallback(
        (opened: ResultTarget): ResultPlace => {
            const taken = {
                scrollTop:
                    resultsRef.current?.closest("dialog")?.scrollTop ?? 0,
                opened,
            };

            settledPlace.current = taken;

            return taken;
        },
        [resultsRef],
    );

    return { takePlace };
}
