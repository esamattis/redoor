import {
    isEditorInputTarget,
    isTerminalInputTarget,
} from "#ui/utils/keyboard.ts";
import { shortcutPriority } from "#ui/utils/shortcuts.ts";
import { useCommandShortcut } from "./keybindings.ts";

/**
 * Moves focus through the current ordered elements returned by a component. A modal list
 * passes a higher priority than the page behind it, otherwise the page's own list, which
 * registered first, would claim the keys while the dialog covers it.
 */
export function useArrayKeyboardFocus(
    getElements: () => HTMLElement[],
    enabled = true,
    priority: number = shortcutPriority.view,
) {
    /** Advances without wrapping so repeated keys remain at list boundaries. */
    const moveFocus = (step: 1 | -1) => {
        const elements = getElements();

        if (elements.length === 0) {
            return false;
        }

        const focusedIndex = elements.findIndex(
            (element) => element === document.activeElement,
        );

        const nextIndex =
            step === 1
                ? Math.min(focusedIndex + 1, elements.length - 1)
                : focusedIndex === -1
                  ? elements.length - 1
                  : Math.max(focusedIndex - 1, 0);

        elements[nextIndex]?.focus();
    };

    const shared = {
        phase: "bubble",
        priority,
        // A search field may give focus to its results, but the shell and the editor keep
        // every key that is not meant for them.
        when: (event: KeyboardEvent) =>
            !isTerminalInputTarget(event.target) &&
            !isEditorInputTarget(event.target),
    } as const;

    useCommandShortcut(
        "list.next",
        { ...shared, run: () => moveFocus(1) },
        enabled,
    );

    useCommandShortcut(
        "list.previous",
        { ...shared, run: () => moveFocus(-1) },
        enabled,
    );
}
