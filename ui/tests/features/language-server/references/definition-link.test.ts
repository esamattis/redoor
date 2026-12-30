// @vitest-environment jsdom

import { EditorView } from "@codemirror/view";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";

import { definitionLinks } from "#ui/features/language-server/references/definition-link.ts";

afterEach(() => {
    vi.restoreAllMocks();
});

/** Shows two words and lets a test point at them, as jsdom has no layout to point into. */
function setup() {
    /** Answers the open questions by the position they were about. */
    const answers = new Map<number, (isNavigable: boolean) => void>();

    const view = new EditorView({
        doc: "one two",
        parent: document.body,
        extensions: definitionLinks({
            isNavigable: (_view, position) =>
                new Promise((resolve) => {
                    answers.set(position, resolve);
                }),
            follow: () => undefined,
        }),
    });

    onTestFinished(() => view.destroy());
    vi.spyOn(view, "coordsAtPos").mockReturnValue(null);
    const posAtCoords = vi.spyOn(view, "posAtCoords");

    return {
        /** Moves the pointer to a position with the modifier held. */
        point: (position: number) => {
            posAtCoords.mockReturnValue(position);
            view.contentDOM.dispatchEvent(
                new MouseEvent("mousemove", { bubbles: true, ctrlKey: true }),
            );
        },
        /** Answers a question and lets the editor react. */
        answer: async (position: number, isNavigable: boolean) => {
            const resolve = answers.get(position);

            if (resolve === undefined) {
                throw new Error(`Nothing was asked about ${position}`);
            }

            resolve(isNavigable);
            await Promise.resolve();
            await Promise.resolve();
        },
        link: () =>
            view.contentDOM.querySelector("[role=link]")?.textContent ?? null,
    };
}

test("only a word with a definition becomes a link", async () => {
    const { point, answer, link } = setup();
    point(1);
    // Until the server answers, nobody knows whether a click would lead anywhere.
    expect(link()).toBeNull();
    await answer(1, true);
    expect(link()).toBe("one");

    point(5);
    // The pointer left the first word, so its link must not wait for the next answer.
    expect(link()).toBeNull();
    await answer(5, false);
    // An underline would promise a jump that cannot happen.
    expect(link()).toBeNull();
});

test("a late answer does not underline a word the pointer has left", async () => {
    const { point, answer, link } = setup();
    point(1);
    point(5);
    await answer(1, true);
    expect(link()).toBeNull();
    await answer(5, true);
    // The older answer must not have used up the newer question either.
    expect(link()).toBe("two");
});
