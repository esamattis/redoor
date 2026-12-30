import { Facet } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";

/** What a connected language server can do at a position of the shown file. */
export type LanguageServerActions = {
    goToDefinition: (view: EditorView, position: number) => void;
    showReferences: (view: EditorView, position: number) => void;
    showHover: (view: EditorView, position: number) => void;
};

/**
 * Carries the language server's actions in the editor state, so the context menu and Vim's
 * `gd` and `gr` work without loading the language server client. Null while no server is connected.
 */
export const languageServerActions = Facet.define<
    LanguageServerActions,
    LanguageServerActions | null
>({
    combine: (actions) => actions[0] ?? null,
});
