import { forEachDiagnostic } from "@codemirror/lint";
import { Prec, StateEffect, StateField } from "@codemirror/state";
import type { Extension } from "@codemirror/state";
import { EditorView, keymap, showTooltip } from "@codemirror/view";
import type { Tooltip } from "@codemirror/view";

/** What a tooltip about a place in the text shows. */
export type HoverContent = {
    position: number;
    /** Where the described text ends, which keeps a pointer's tooltip open over all of it. */
    end?: number;
    /** Sanitized documentation, empty when the server has none for the position. */
    html: string;
    /** Plain texts above the documentation, such as reported problems. */
    messages: string[];
};

/** Opens the tooltip, or closes it with null. */
export const setExplicitHover = StateEffect.define<HoverContent | null>();

/** Lists the problems reported at a position, which touch devices cannot hover to read. */
export function diagnosticsAt(view: EditorView, position: number): string[] {
    const messages: string[] = [];

    forEachDiagnostic(view.state, (diagnostic, from, to) => {
        if (from <= position && position <= to) {
            messages.push(diagnostic.message);
        }
    });

    return messages;
}

/** Builds the one tooltip that the pointer and the context menu both show. */
export function createHoverTooltip(hover: HoverContent): Tooltip {
    return {
        pos: hover.position,
        end: hover.end,
        above: true,
        create: () => {
            const dom = document.createElement("div");
            dom.className = "cm-lsp-hover-tooltip cm-lsp-documentation";
            dom.setAttribute("role", "tooltip");

            for (const message of hover.messages) {
                const line = document.createElement("p");
                line.className = "cm-lsp-hover-message";
                line.textContent = message;
                dom.append(line);
            }

            if (hover.html !== "") {
                const documentation = document.createElement("div");
                documentation.innerHTML = hover.html;
                dom.append(documentation);
            }

            return { dom };
        },
    };
}

const explicitHoverField = StateField.define<Tooltip | null>({
    create: () => null,
    update: (tooltip, transaction) => {
        for (const effect of transaction.effects) {
            if (effect.is(setExplicitHover)) {
                return effect.value === null
                    ? null
                    : createHoverTooltip(effect.value);
            }
        }

        // It describes one place in one text, so moving on dismisses it.
        return transaction.docChanged || transaction.selection !== undefined
            ? null
            : tooltip;
    },
    provide: (field) => showTooltip.from(field),
});

/** Closes the tooltip if one is open and tells whether it was. */
function closeExplicitHover(view: EditorView): boolean {
    if ((view.state.field(explicitHoverField, false) ?? null) === null) {
        return false;
    }

    view.dispatch({ effects: setExplicitHover.of(null) });

    return true;
}

/**
 * Shows hover information on request, for the context menu. CodeMirror's hover tooltip follows
 * the pointer, so it does not exist on phones and closes when the pointer returns from the
 * menu; this one stays until the reader taps, types, moves the caret or presses Escape.
 */
export const explicitHover: Extension = [
    explicitHoverField,
    // Above Vim, which would otherwise take Escape first.
    Prec.highest(keymap.of([{ key: "Escape", run: closeExplicitHover }])),
    EditorView.domEventHandlers({
        mousedown: (_event, view) => {
            closeExplicitHover(view);

            return false;
        },
    }),
];
