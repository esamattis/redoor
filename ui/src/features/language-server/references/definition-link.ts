import type { Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin } from "@codemirror/view";
import type { DecorationSet, ViewUpdate } from "@codemirror/view";

import { isApplePlatform } from "#ui/utils/keyboard.ts";

/** Where the pointer is in the window. */
type Point = { x: number; y: number };

/** What the links need to know from the language servers. */
export type DefinitionLinkOptions = {
    /** Tells whether the symbol at a position has a definition that can be shown. */
    isNavigable: (view: EditorView, position: number) => Promise<boolean>;
    /** Goes to the definition of the symbol at a position. */
    follow: (view: EditorView, position: number) => void;
};

/**
 * Whether only the modifier that turns words into links is held: Command on Apple platforms,
 * where Ctrl+click opens the context menu, and Ctrl elsewhere.
 */
function isLinkModifier(event: MouseEvent | KeyboardEvent): boolean {
    const isHeld = isApplePlatform()
        ? event.metaKey && !event.ctrlKey
        : event.ctrlKey && !event.metaKey;

    return isHeld && !event.altKey && !event.shiftKey;
}

/**
 * Finds the word drawn under a point. The editor maps the blank space around a line to the
 * line's nearest end, which must not count as pointing at the word there.
 */
function wordAtPoint(view: EditorView, point: Point) {
    const position = view.posAtCoords(point);
    const word = position === null ? null : view.state.wordAt(position);

    if (position === null || word === null) {
        return null;
    }

    const start = view.coordsAtPos(word.from, 1);
    const end = view.coordsAtPos(word.to, -1);

    if (
        (position === word.from && start !== null && point.x < start.left) ||
        (position === word.to && end !== null && point.x > end.right)
    ) {
        return null;
    }

    return { from: word.from, to: word.to, position };
}

/** Exposed as a link to assistive technology too, since that is how it behaves. */
const linkMark = Decoration.mark({
    class: "cm-lsp-definition-link",
    attributes: { role: "link" },
});

/**
 * Underlines the word under the pointer while the modifier is held, once a server knows its
 * definition. It is kept out of the editor state, which outlives the view of a file and would
 * bring an old underline back.
 */
class DefinitionLinkPlugin {
    decorations: DecorationSet = Decoration.none;
    /** The word asked about or underlined, so moving within it asks only once. */
    private word: { from: number; to: number } | null = null;
    /** Null while the pointer is outside the text. */
    private pointer: Point | null = null;

    constructor(
        private readonly view: EditorView,
        private readonly options: DefinitionLinkOptions,
    ) {
        // The modifier may be pressed while something else than the editor has the focus.
        window.addEventListener("keydown", this.onKey, true);
        window.addEventListener("keyup", this.onKey, true);
        // The release is not reported when it happens in another window.
        window.addEventListener("blur", this.clear);
    }

    /** Drops the link when the text changes, as its place and its answer are then outdated. */
    update(update: ViewUpdate) {
        if (update.docChanged) {
            this.word = null;
            this.decorations = Decoration.none;
        }
    }

    /** Stops listening, and makes an answer that is still on its way go unused. */
    destroy() {
        this.word = null;
        window.removeEventListener("keydown", this.onKey, true);
        window.removeEventListener("keyup", this.onKey, true);
        window.removeEventListener("blur", this.clear);
    }

    /** Follows the pointer; null means that it left the text. */
    movePointer(event: MouseEvent, pointer: Point | null) {
        this.pointer = pointer;
        this.refresh(isLinkModifier(event));
    }

    /** Removes the underline. */
    readonly clear = () => {
        this.word = null;
        this.show(Decoration.none);
    };

    /** Reacts to the modifier while the pointer rests on a word. */
    private readonly onKey = (event: KeyboardEvent) => {
        this.refresh(isLinkModifier(event));
    };

    /** Brings the underline in line with the pointer and the modifier. */
    private refresh(isModifierHeld: boolean) {
        const word =
            isModifierHeld && this.pointer !== null
                ? wordAtPoint(this.view, this.pointer)
                : null;

        if (word === null) {
            this.clear();
        } else if (this.word?.from !== word.from || this.word.to !== word.to) {
            this.clear();
            void this.offer(word);
        }
    }

    /** Underlines a word if it leads somewhere and is still the one pointed at. */
    private async offer(word: { from: number; to: number; position: number }) {
        this.word = word;

        const isNavigable = await this.options.isNavigable(
            this.view,
            word.position,
        );

        if (this.word !== word) {
            return;
        }

        if (isNavigable) {
            this.show(Decoration.set(linkMark.range(word.from, word.to)));
        }
    }

    /** Swaps the decorations, which the view only reads during an update. */
    private show(decorations: DecorationSet) {
        if (this.decorations !== decorations) {
            this.decorations = decorations;
            this.view.dispatch({});
        }
    }
}

/**
 * Makes words links to their definitions while the modifier is held. Clicks beside words, and
 * with further modifiers, are left to the editor, which adds a caret there.
 */
export function definitionLinks(options: DefinitionLinkOptions): Extension {
    return [
        ViewPlugin.define((view) => new DefinitionLinkPlugin(view, options), {
            decorations: (plugin) => plugin.decorations,
            eventHandlers: {
                mousemove(event) {
                    this.movePointer(event, {
                        x: event.clientX,
                        y: event.clientY,
                    });
                },
                mouseleave(event) {
                    this.movePointer(event, null);
                },
                mousedown(event, view) {
                    if (event.button !== 0 || !isLinkModifier(event)) {
                        return false;
                    }

                    const word = wordAtPoint(view, {
                        x: event.clientX,
                        y: event.clientY,
                    });

                    if (word === null) {
                        return false;
                    }

                    // The jump may scroll another word under the resting pointer.
                    this.clear();
                    // A jump starts from the caret, which is also where Back returns to.
                    view.dispatch({
                        selection: { anchor: word.position },
                        userEvent: "select.pointer",
                    });
                    // Handling the event keeps the browser from focusing the editor itself.
                    view.focus();
                    options.follow(view, word.position);

                    return true;
                },
            },
        }),
        EditorView.theme({
            ".cm-lsp-definition-link": {
                textDecoration: "underline",
                textUnderlineOffset: "2px",
                cursor: "pointer",
            },
        }),
    ];
}
