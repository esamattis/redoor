import * as React from "react";

import { Button } from "#ui/components/button.tsx";
import { Dialog } from "#ui/components/dialog.tsx";
import { DialogActions } from "#ui/components/dialog-actions.tsx";
import {
    chordOwner,
    chordProblem,
    isPageChord,
} from "#ui/state/keybindings.ts";
import { keyCommands } from "#ui/state/key-commands.ts";
import type { KeyCommandId } from "#ui/state/key-commands.ts";
import type { KeybindingOverrides } from "#ui/state/user-state.ts";
import { chordOfEvent, formatKeyChord } from "#ui/utils/keyboard.ts";
import type { KeyChord } from "#ui/utils/keyboard.ts";
import { shortcutPriority, useShortcut } from "#ui/utils/shortcuts.ts";

/**
 * Records a shortcut by pressing it, since typing the name of a key is guesswork. While it is
 * open every key press is taken, also ones that are shortcuts already, except for the keys
 * that operate the dialog itself. Pressing again replaces what was recorded.
 */
export function RecordShortcutDialog(props: {
    id: KeyCommandId;
    /** The key the recorded one is meant to replace, or null when adding one. */
    replaced: KeyChord | null;
    overrides: KeybindingOverrides;
    onClose: () => void;
    onSave: (chord: KeyChord) => void;
}) {
    const [chord, setChord] = React.useState<KeyChord | null>(null);
    const saveRef = React.useRef<HTMLButtonElement>(null);
    const command = keyCommands.find((entry) => entry.id === props.id);
    const owner =
        chord === null ? undefined : chordOwner(props.overrides, chord);
    const isTaken = owner !== undefined && owner.id !== props.id;
    const problem = chord === null ? null : chordProblem(props.id, chord);
    const canSave = chord !== null && problem === null;

    useShortcut({
        name: "record-shortcut",
        phase: "capture",
        // Above the dialog's own keys, which would otherwise be impossible to record.
        priority: shortcutPriority.modal + 1,
        effect: "swallow",
        match: (event) => {
            const pressed = chordOfEvent(event);

            return pressed !== null && !isPageChord(pressed);
        },
        run: (event) => setChord(chordOfEvent(event)),
    });

    // Enter then saves the recorded key without reaching for the mouse.
    React.useEffect(() => {
        if (canSave) {
            saveRef.current?.focus();
        }
    }, [canSave, chord]);

    return (
        <Dialog
            isOpen
            title={command?.label ?? "Record shortcut"}
            description={
                props.replaced === null
                    ? "Press the key or key combination to add."
                    : `Press the key or key combination to use instead of ${formatKeyChord(props.replaced)}.`
            }
            closeAriaLabel="Close shortcut recorder"
            initialFocus="panel"
            onClose={props.onClose}
        >
            <p
                role="status"
                aria-label="Recorded shortcut"
                className="mt-4 rounded-md border border-slate-700 bg-slate-900 px-4 py-6 text-center font-mono text-lg text-slate-100"
            >
                {chord === null ? (
                    <span className="text-sm text-slate-500">
                        Waiting for a key...
                    </span>
                ) : (
                    formatKeyChord(chord)
                )}
            </p>
            {problem === null ? null : (
                <p role="alert" className="mt-3 text-sm text-red-300">
                    {problem}
                </p>
            )}
            {problem === null && isTaken ? (
                <p role="alert" className="mt-3 text-sm text-amber-300">
                    Now used by &quot;{owner.label}&quot;, which loses it if you
                    save.
                </p>
            ) : null}
            <DialogActions>
                <Button
                    type="button"
                    variant="secondary"
                    onClick={props.onClose}
                >
                    Cancel
                </Button>
                <Button
                    ref={saveRef}
                    type="button"
                    disabled={!canSave}
                    onClick={() => {
                        if (chord !== null) {
                            props.onSave(chord);
                        }
                    }}
                >
                    {isTaken ? "Reassign" : "Save"}
                </Button>
            </DialogActions>
        </Dialog>
    );
}
