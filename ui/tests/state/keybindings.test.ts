// @vitest-environment jsdom

import { describe, expect, test } from "vitest";

import {
    assignChord,
    chordOwner,
    chordProblem,
    commandChords,
    removeChord,
    resetCommand,
} from "#ui/state/keybindings.ts";
import { keyCommands } from "#ui/state/key-commands.ts";
import { userStateSchema } from "#ui/state/user-state.ts";
import { chordOfEvent, isSameChord } from "#ui/utils/keyboard.ts";
import type { KeyChord } from "#ui/utils/keyboard.ts";

describe("command chords", () => {
    test("no two commands share a default", () => {
        const defaults = keyCommands.flatMap(
            (command): readonly KeyChord[] => command.defaults,
        );

        for (const chord of defaults) {
            // A shared default would make one of the two commands unreachable.
            expect(
                defaults.filter((other) => isSameChord(other, chord)),
            ).toHaveLength(1);
        }
    });

    test("every default is one the user could record", () => {
        for (const command of keyCommands) {
            for (const chord of command.defaults) {
                // Otherwise removing a default could only be undone by a reset.
                expect(chordProblem(command.id, chord)).toBeNull();
            }
        }
    });

    test("a recorded key is taken from the default of another command and given back on reset", () => {
        const overrides = assignChord({}, "files.newFile", {
            chord: { key: "t" },
            replaced: { key: "n" },
        });

        // The recorded key takes the place of the one it replaces.
        expect(commandChords(overrides, "files.newFile")).toEqual([
            { key: "t" },
        ]);
        // One key never runs two commands.
        expect(commandChords(overrides, "terminal.open")).toEqual([]);

        const reset = resetCommand(overrides, "files.newFile");
        // The other command never had an override, so its default simply comes back.
        expect(commandChords(reset, "terminal.open")).toEqual([{ key: "t" }]);
    });

    test("a key moves between two customized commands", () => {
        const first = assignChord({}, "files.newFile", {
            chord: { key: "x" },
            replaced: null,
        });

        const second = assignChord(first, "files.newDirectory", {
            chord: { key: "x" },
            replaced: null,
        });

        // Adding keeps the keys the command already had.
        expect(commandChords(second, "files.newDirectory")).toEqual([
            { key: "d" },
            { key: "x" },
        ]);
        // The recorded list of the previous owner loses the key too.
        expect(commandChords(second, "files.newFile")).toEqual([{ key: "n" }]);
        // The recorder warns by this lookup, so it must name the new owner.
        expect(chordOwner(second, { key: "x" })?.id).toBe("files.newDirectory");
    });

    test("removing the only key turns the shortcut off", () => {
        const overrides = removeChord({}, "files.goUp", { key: "Backspace" });

        // An empty list must not be mistaken for a command left at its defaults.
        expect(commandChords(overrides, "files.goUp")).toEqual([]);
    });

    test("refuses keys that could not work", () => {
        // A letter types into the editor, so saving could never be reached with it.
        expect(chordProblem("editor.save", { key: "x" })).not.toBeNull();
        // Function keys type nothing.
        expect(chordProblem("editor.save", { key: "F2" })).toBeNull();
        // Copying must keep working everywhere.
        expect(
            chordProblem("search.open", { key: "c", mod: true }),
        ).not.toBeNull();
    });
});

test("a malformed stored shortcut only loses itself", () => {
    const { keybindings } = userStateSchema.parse({
        keybindings: { "files.filter": "broken", "files.goUp": [{ key: "u" }] },
    });

    // The broken one falls back to its default instead of leaving no key.
    expect(commandChords(keybindings, "files.filter")).toEqual([{ key: "f" }]);
    // The valid one beside it survives.
    expect(commandChords(keybindings, "files.goUp")).toEqual([{ key: "u" }]);
});

describe("chordOfEvent", () => {
    /** Reads a key press the way the shortcut listeners do. */
    const chord = (key: string, init: KeyboardEventInit = {}) =>
        chordOfEvent(new KeyboardEvent("keydown", { key, ...init }));

    test("ignores presses that are no chord yet", () => {
        // Recording must wait for the key that follows the modifier.
        expect(chord("Control", { ctrlKey: true })).toBeNull();
        // A dead key has no character of its own to match later.
        expect(chord("Dead")).toBeNull();
    });

    test("reads the letter behind Option on macOS but trusts other layouts", () => {
        // macOS types "ç" for Option+C.
        expect(chord("ç", { code: "KeyC", altKey: true })).toMatchObject({
            key: "c",
            alt: true,
        });
        // On Dvorak the key at C's position types J, which is what the user means.
        expect(chord("j", { code: "KeyC", altKey: true })).toMatchObject({
            key: "j",
        });
    });

    test("counts Shift for letters but not for symbols", () => {
        expect(chord("S", { shiftKey: true })).toMatchObject({
            key: "s",
            shift: true,
        });
        // Whether "?" needs Shift depends on the layout, so it is not part of the chord.
        expect(chord("?", { shiftKey: true })).toMatchObject({
            key: "?",
            shift: false,
        });
        // Caps Lock alone must not turn a shortcut off.
        expect(chord("S")).toMatchObject({ key: "s", shift: false });
    });
});
