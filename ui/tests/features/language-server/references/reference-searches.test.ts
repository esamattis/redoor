import { expect, test } from "vitest";

import {
    MAX_SEARCHES,
    ReferenceSearches,
} from "#ui/features/language-server/references/reference-searches.ts";
import type { ReferenceAnswer } from "#ui/features/language-server/references/references.ts";

/** An answer that is told apart from others by its count. */
const answerOf = (total: number): ReferenceAnswer => ({
    type: "found",
    target: {
        agentId: "a",
        configId: "typescript",
        name: "TypeScript",
        projectRoot: "/app",
    },
    references: [],
    total,
    omitted: 0,
    hint: null,
});

/** Starts a search that is answered by hand. */
function startHeld(searches: ReferenceSearches, entry: string) {
    let signal: AbortSignal | undefined;
    let resolve: (answer: ReferenceAnswer | null) => void = () => undefined;

    searches.start(entry, {
        agentId: "a",
        path: "/app/a.ts",
        symbol: "word",
        ask: (given) => {
            signal = given;

            return new Promise((settle) => {
                resolve = settle;
            });
        },
    });

    return {
        isAborted: () => signal?.aborted,
        /** Answers and lets the store take it. */
        answer: async (answer: ReferenceAnswer | null) => {
            resolve(answer);
            await Promise.resolve();
            await Promise.resolve();
        },
    };
}

test("a search is shown at once and belongs to its history entry", async () => {
    const searches = new ReferenceSearches();
    const first = startHeld(searches, "one");
    // The dialog opens before the server answers, which can take long while it indexes.
    expect(searches.get("one")?.status).toEqual({ type: "searching" });
    const second = startHeld(searches, "two");
    await second.answer(answerOf(2));
    await first.answer(answerOf(1));
    searches.update("one", { filter: "x" });

    // Each entry keeps its own list and view, whichever was answered first.
    expect(searches.get("one")).toMatchObject({
        status: answerOf(1),
        filter: "x",
    });
    expect(searches.get("two")).toMatchObject({
        status: answerOf(2),
        filter: "",
    });
    expect(first.isAborted()).toBe(false);
});

test("a new search on an entry replaces and cancels the one before", async () => {
    const searches = new ReferenceSearches();
    const first = startHeld(searches, "one");
    const id = searches.get("one")?.id;
    const second = startHeld(searches, "one");
    expect(first.isAborted()).toBe(true);
    // The query cache must not show the code of the previous list.
    expect(searches.get("one")?.id).not.toBe(id);

    await first.answer(answerOf(1));
    // A server may still answer what it was told to stop.
    expect(searches.get("one")?.status).toEqual({ type: "searching" });
    await second.answer(answerOf(2));
    expect(searches.get("one")?.status).toEqual(answerOf(2));
});

test("a closed search is canceled and stays closed", async () => {
    const searches = new ReferenceSearches();
    const search = startHeld(searches, "one");
    searches.close("one");
    expect(search.isAborted()).toBe(true);
    await search.answer(answerOf(1));
    searches.update("one", { filter: "late" });
    // Back must not bring back a list the reader closed.
    expect(searches.get("one")).toBeUndefined();
});

test("the oldest search is canceled and forgotten when there are too many", async () => {
    const searches = new ReferenceSearches();
    const oldest = startHeld(searches, "oldest");
    const second = startHeld(searches, "second");

    for (let index = 1; index < MAX_SEARCHES; index += 1) {
        startHeld(searches, `newer ${String(index)}`);
    }

    // Nobody can see its answer any more, so the server need not work on it.
    expect(oldest.isAborted()).toBe(true);
    expect(second.isAborted()).toBe(false);
    await oldest.answer(answerOf(1));
    expect(searches.get("oldest")).toBeUndefined();
    await second.answer(answerOf(2));
    expect(searches.get("second")?.status).toEqual(answerOf(2));
});

test("a search that got no answer or failed says so", async () => {
    const searches = new ReferenceSearches();
    const search = startHeld(searches, "one");
    await search.answer(null);
    // The file or server went away, which must not look like finding nothing.
    expect(searches.get("one")?.status).toMatchObject({
        type: "failed",
        message: expect.stringContaining("Try again"),
    });

    searches.start("one", {
        agentId: "a",
        path: "/app/a.ts",
        symbol: "word",
        ask: () => Promise.reject(new Error("broken")),
    });
    await Promise.resolve();
    await Promise.resolve();
    // Waiting forever would be the alternative.
    expect(searches.get("one")?.status).toEqual({
        type: "failed",
        message: "broken",
    });
});
