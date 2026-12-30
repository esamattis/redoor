import { StateEffect } from "@codemirror/state";
import type { EditorState, Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin } from "@codemirror/view";
import type { DecorationSet, ViewUpdate } from "@codemirror/view";

/** Long enough to find the line after the page changed, short enough to not get in the way. */
const FLASH_MS = 1500;

/** Marks a range for a moment, or the whole line of an empty one. */
const flash = StateEffect.define<{ from: number; to: number }>();

/**
 * Marks the line of an offset for a moment. A jump only places the caret, which is easy to
 * miss in a tall file, and selecting the line instead would let typing replace it.
 */
export function flashLine(position: number) {
    return flash.of({ from: position, to: position });
}

/** Marks only the word at an offset, for a jump that names a column, or its line beside any. */
export function flashWord(state: EditorState, position: number) {
    const word = state.wordAt(position);

    return word === null
        ? flashLine(position)
        : flash.of({ from: word.from, to: word.to });
}

/** Takes the mark away again, sent only by the plugin's own timer. */
const clearFlash = StateEffect.define<null>();

const lineDecoration = Decoration.line({ class: "cm-position-flash" });
const wordDecoration = Decoration.mark({ class: "cm-position-flash" });

/**
 * Keeps the mark in the view rather than in the editor state, because the state of a file is
 * kept while another one is shown and would bring an old mark back with it.
 */
const flashPlugin = ViewPlugin.fromClass(
    class {
        decorations: DecorationSet = Decoration.none;
        private clearTimer: ReturnType<typeof setTimeout> | undefined;

        constructor(private readonly view: EditorView) {}

        /** Moves the mark along with edits, and restarts the timer for a new one. */
        update(update: ViewUpdate) {
            this.decorations = this.decorations.map(update.changes);

            for (const transaction of update.transactions) {
                for (const effect of transaction.effects) {
                    if (effect.is(clearFlash)) {
                        this.decorations = Decoration.none;
                    } else if (effect.is(flash)) {
                        const { from, to } = effect.value;
                        const line = update.state.doc.lineAt(from);
                        this.decorations = Decoration.set(
                            from === to
                                ? lineDecoration.range(line.from)
                                : wordDecoration.range(from, to),
                        );
                        clearTimeout(this.clearTimer);
                        this.clearTimer = setTimeout(
                            () =>
                                this.view.dispatch({
                                    effects: clearFlash.of(null),
                                }),
                            FLASH_MS,
                        );
                    }
                }
            }
        }

        /** Stops the timer, which would otherwise update a view that shows another file. */
        destroy() {
            clearTimeout(this.clearTimer);
        }
    },
    { decorations: (plugin) => plugin.decorations },
);

/** A background image, so the mark stays visible on top of the active line's own color. */
const flashTheme = EditorView.baseTheme({
    "&light .cm-position-flash": {
        backgroundImage:
            "linear-gradient(rgb(59 130 246 / 0.25), rgb(59 130 246 / 0.25))",
    },
    "&dark .cm-position-flash": {
        backgroundImage:
            "linear-gradient(rgb(96 165 250 / 0.3), rgb(96 165 250 / 0.3))",
    },
});

/** Lets a view show `flashLine` and `flashWord`. */
export const positionFlash: Extension = [flashPlugin, flashTheme];
