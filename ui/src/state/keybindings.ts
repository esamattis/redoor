import {
    chordOfEvent,
    formatKeyChord,
    isSameChord,
    isTypingChord,
    isTypingTarget,
} from "#ui/utils/keyboard.ts";
import type { KeyChord } from "#ui/utils/keyboard.ts";
import { useShortcut } from "#ui/utils/shortcuts.ts";
import type { ShortcutBinding } from "#ui/utils/shortcuts.ts";
import { keyCommands } from "./key-commands.ts";
import type { KeyCommand, KeyCommandId } from "./key-commands.ts";
import { useUserState } from "./user-state.ts";
import type { KeybindingOverrides } from "./user-state.ts";

const commandsById = new Map<KeyCommandId, KeyCommand>(
    keyCommands.map((command) => [command.id, command]),
);

/**
 * Keys that operate the page itself: without them the recorder could not be closed, and
 * buttons and links could not be used with the keyboard.
 */
const pageKeys = ["Escape", "Enter", "Tab", " "];

/** Clipboard and undo keys, which a shortcut would take from every text field. */
const textEditingKeys = ["a", "c", "v", "x", "z"];

/** Tells whether the page needs the chord itself, so the recorder must let it through. */
export function isPageChord(chord: KeyChord): boolean {
    return (
        chord.mod !== true && chord.alt !== true && pageKeys.includes(chord.key)
    );
}

/** Explains why a command cannot have a chord, or returns null when it can. */
export function chordProblem(id: KeyCommandId, chord: KeyChord): string | null {
    if (
        chord.mod === true &&
        chord.alt !== true &&
        textEditingKeys.includes(chord.key)
    ) {
        return "This key is used for editing text.";
    }

    if (
        commandsById.get(id)?.onlyWhileTyping === true &&
        isTypingChord(chord)
    ) {
        return "This command is used while typing, so its shortcut needs Ctrl, Command, Alt or a function key.";
    }

    return null;
}

/** Tells whether a list of chords has one. */
function includesChord(chords: readonly KeyChord[], chord: KeyChord): boolean {
    return chords.some((other) => isSameChord(other, chord));
}

/**
 * Lists the chords that run a command. A chord the user recorded for one command is taken from
 * the defaults of the others, so a key never means two things, also when a later release
 * gives a new command a default that the user already uses.
 */
export function commandChords(
    overrides: KeybindingOverrides,
    id: KeyCommandId,
): readonly KeyChord[] {
    const recorded = overrides[id];

    if (recorded !== undefined) {
        return recorded;
    }

    const taken = keyCommands.flatMap((command) => overrides[command.id] ?? []);

    return (commandsById.get(id)?.defaults ?? []).filter(
        (chord) => !includesChord(taken, chord),
    );
}

/** Finds the command a chord runs now, so recording it can say what loses the key. */
export function chordOwner(overrides: KeybindingOverrides, chord: KeyChord) {
    return keyCommands.find((command) =>
        includesChord(commandChords(overrides, command.id), chord),
    );
}

/**
 * Gives a command a chord, in place of `replaced` or in addition to its others, and takes it
 * from whichever command had it.
 */
export function assignChord(
    overrides: KeybindingOverrides,
    id: KeyCommandId,
    change: { chord: KeyChord; replaced: KeyChord | null },
): KeybindingOverrides {
    const { chord, replaced } = change;
    const next = { ...overrides };

    for (const command of keyCommands) {
        const recorded = overrides[command.id];

        if (recorded !== undefined) {
            next[command.id] = recorded.filter(
                (other) => !isSameChord(other, chord),
            );
        }
    }

    const current = commandChords(overrides, id);

    const kept = current.filter(
        (other) =>
            !isSameChord(other, chord) ||
            (replaced !== null && isSameChord(other, replaced)),
    );

    next[id] =
        replaced !== null && includesChord(kept, replaced)
            ? kept.map((other) =>
                  isSameChord(other, replaced) ? chord : other,
              )
            : [...kept, chord];

    return next;
}

/** Takes a chord from a command; one without any left cannot be run with a key. */
export function removeChord(
    overrides: KeybindingOverrides,
    id: KeyCommandId,
    chord: KeyChord,
): KeybindingOverrides {
    return {
        ...overrides,
        [id]: commandChords(overrides, id).filter(
            (other) => !isSameChord(other, chord),
        ),
    };
}

/** Forgets what the user recorded for a command. */
export function resetCommand(
    overrides: KeybindingOverrides,
    id: KeyCommandId,
): KeybindingOverrides {
    return Object.fromEntries(
        Object.entries(overrides).filter(([other]) => other !== id),
    );
}

/** Tells whether a key press is one of the chords and not text being typed. */
function matchesChords(
    chords: readonly KeyChord[],
    event: KeyboardEvent,
): boolean {
    const pressed = chordOfEvent(event);

    return (
        pressed !== null &&
        includesChord(chords, pressed) &&
        !(isTypingChord(pressed) && isTypingTarget(event.target))
    );
}

/** Tells whether a key press runs a command, for bindings that only watch or hide its keys. */
export function useCommandMatcher(id: KeyCommandId) {
    const [userState] = useUserState();
    const chords = commandChords(userState.keybindings, id);

    return (event: KeyboardEvent) => matchesChords(chords, event);
}

/**
 * Registers a command's shortcut with the keys the user chose for it. `when` narrows where
 * they apply. Keys that type text never reach a command from a text field, the editor or the
 * terminal, whatever the user recorded; chords with a modifier do unless `when` or
 * `skipTypingTargets` says otherwise.
 */
export function useCommandShortcut(
    id: KeyCommandId,
    binding: Omit<ShortcutBinding, "name" | "match"> & {
        when?: (event: KeyboardEvent) => boolean;
    },
    enabled = true,
): void {
    const { when, ...rest } = binding;
    const matches = useCommandMatcher(id);

    useShortcut(
        {
            ...rest,
            name: id,
            match: (event) => matches(event) && (when?.(event) ?? true),
        },
        enabled,
    );
}

/** The command's keys as text for hints, most prominent first; empty when it has none. */
export function useCommandHints(id: KeyCommandId): string[] {
    const [userState] = useUserState();

    return commandChords(userState.keybindings, id).map((chord) =>
        formatKeyChord(chord),
    );
}

/** Adds shortcut hints to a tooltip the established way: `Create a new file (n)`. */
export function withHints(text: string, hints: readonly string[]): string {
    return hints.length === 0 ? text : `${text} (${hints.join(", ")})`;
}
