import type { KeyChord } from "#ui/utils/keyboard.ts";

/** Something the user can do with a key of their choice. */
export type KeyCommand = {
    /** Stored in the user state, so renaming one drops the keys users recorded for it. */
    id: string;
    group: string;
    label: string;
    defaults: readonly KeyChord[];
    /**
     * Whether the command only makes sense while the editor or the shell has focus, where a
     * key that types text can never reach it.
     */
    onlyWhileTyping?: boolean;
};

/**
 * Every shortcut that can be customized. Keys that follow a convention of the platform or of
 * a widget are left out on purpose: Escape, Enter and Tab, arrow keys inside lists and tabs,
 * clipboard keys, the editor's text editing keys, and Vim's, which have a config of their own.
 *
 * It stays free of React and browser code, because `scripts/generate-keybindings-docs.mts`
 * loads it in Node to write `docs/keybindings.md`.
 */
export const keyCommands = [
    {
        id: "search.open",
        group: "General",
        label: "Search device",
        defaults: [{ key: "s" }, { key: "k", mod: true }],
    },
    {
        id: "find.open",
        group: "General",
        label: "Find in file or diffs",
        defaults: [{ key: "f", mod: true }],
    },
    {
        id: "list.next",
        group: "General",
        label: "Next item in a list",
        defaults: [{ key: "j" }],
    },
    {
        id: "list.previous",
        group: "General",
        label: "Previous item in a list",
        defaults: [{ key: "k" }],
    },
    {
        id: "files.filter",
        group: "Files",
        label: "Filter files",
        defaults: [{ key: "f" }],
    },
    {
        id: "files.newFile",
        group: "Files",
        label: "New file",
        defaults: [{ key: "n" }],
    },
    {
        id: "files.newDirectory",
        group: "Files",
        label: "New directory",
        defaults: [{ key: "d" }],
    },
    {
        id: "files.goUp",
        group: "Files",
        label: "Go to the parent directory",
        defaults: [{ key: "Backspace" }],
    },
    {
        id: "openFiles.next",
        group: "Open files",
        label: "Next open file",
        defaults: [
            { key: "j", alt: true },
            { key: "ArrowDown", alt: true },
        ],
    },
    {
        id: "openFiles.previous",
        group: "Open files",
        label: "Previous open file",
        defaults: [
            { key: "k", alt: true },
            { key: "ArrowUp", alt: true },
        ],
    },
    {
        id: "openFiles.close",
        group: "Open files",
        label: "Close file",
        defaults: [{ key: "w", alt: true }],
    },
    {
        id: "editor.focus",
        group: "Editor",
        label: "Focus the editor",
        defaults: [{ key: "e", alt: true }],
    },
    {
        id: "editor.save",
        group: "Editor",
        label: "Save file",
        defaults: [{ key: "s", mod: true }],
        onlyWhileTyping: true,
    },
    {
        id: "editor.findNext",
        group: "Editor",
        label: "Find next",
        defaults: [{ key: "g", mod: true }, { key: "F3" }],
        onlyWhileTyping: true,
    },
    {
        id: "editor.findPrevious",
        group: "Editor",
        label: "Find previous",
        defaults: [
            { key: "g", mod: true, shift: true },
            { key: "F3", shift: true },
        ],
        onlyWhileTyping: true,
    },
    {
        id: "editor.searchSelection",
        group: "Editor",
        label: "Search selection in file's directory",
        defaults: [{ key: "s", mod: true, shift: true }],
        onlyWhileTyping: true,
    },
    {
        id: "editor.toggleComment",
        group: "Editor",
        label: "Toggle comment",
        // Ctrl+/ needs two hands on many layouts, where the slash sits behind Shift.
        defaults: [{ key: "c", alt: true }],
        onlyWhileTyping: true,
    },
    {
        id: "editor.goToDefinition",
        group: "Editor",
        label: "Go to definition",
        defaults: [{ key: "F12" }],
        onlyWhileTyping: true,
    },
    {
        id: "editor.showReferences",
        group: "Editor",
        label: "Show references",
        defaults: [{ key: "F12", shift: true }],
        onlyWhileTyping: true,
    },
    {
        id: "terminal.open",
        group: "Terminal",
        label: "Open terminal here",
        defaults: [{ key: "t" }],
    },
    {
        id: "terminal.focus",
        group: "Terminal",
        label: "Focus the visible terminal or open one",
        defaults: [{ key: "t", alt: true }],
    },
    {
        id: "terminal.nextTab",
        group: "Terminal",
        label: "Next terminal tab",
        defaults: [{ key: "l", alt: true }],
        onlyWhileTyping: true,
    },
    {
        id: "terminal.previousTab",
        group: "Terminal",
        label: "Previous terminal tab",
        defaults: [{ key: "h", alt: true }],
        onlyWhileTyping: true,
    },
] as const satisfies readonly KeyCommand[];

export type KeyCommandId = (typeof keyCommands)[number]["id"];
