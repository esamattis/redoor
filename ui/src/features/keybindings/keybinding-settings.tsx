import * as React from "react";
import { Plus, RotateCcw, X } from "lucide-react";

import { Button } from "#ui/components/button.tsx";
import { ConfirmationDialog } from "#ui/components/confirmation-dialog.tsx";
import { IconButton } from "#ui/components/icon-button.tsx";
import {
    assignChord,
    commandChords,
    removeChord,
    resetCommand,
} from "#ui/state/keybindings.ts";
import { keyCommands } from "#ui/state/key-commands.ts";
import type { KeyCommandId } from "#ui/state/key-commands.ts";
import type { KeybindingOverrides } from "#ui/state/user-state.ts";
import { formatKeyChord } from "#ui/utils/keyboard.ts";
import type { KeyChord } from "#ui/utils/keyboard.ts";
import { RecordShortcutDialog } from "./record-shortcut-dialog.tsx";

/** Changes the stored shortcuts; it may run again on what another window saved meanwhile. */
type KeybindingChange = (current: KeybindingOverrides) => KeybindingOverrides;

/** The shortcut being recorded: a new one, or another key in place of `replaced`. */
type Recording = { id: KeyCommandId; replaced: KeyChord | null };

const groups = [...new Set(keyCommands.map((command) => command.group))];

/** Lists every customizable shortcut and lets the user record other keys for them. */
export function KeybindingSettings(props: {
    overrides: KeybindingOverrides;
    onChange: (change: KeybindingChange) => void;
}) {
    const [recording, setRecording] = React.useState<Recording | null>(null);
    const [isResetOpen, setIsResetOpen] = React.useState(false);

    const isCustomized = keyCommands.some(
        (command) => props.overrides[command.id] !== undefined,
    );

    return (
        <>
            <p className="px-2 text-xs text-slate-500">
                Select a shortcut to record another key for it. The browser
                keeps some keys, such as{" "}
                {formatKeyChord({ key: "w", mod: true })}, for itself. Escape,
                the clipboard keys and the editor&apos;s text editing keys
                cannot be changed, and Vim&apos;s keys are set in the Vim
                configuration.
            </p>
            {groups.map((group) => (
                <section key={group} aria-label={`${group} shortcuts`}>
                    <h3 className="mt-4 px-2 text-sm font-medium text-slate-300">
                        {group}
                    </h3>
                    <ul className="mt-1 divide-y divide-slate-800">
                        {keyCommands
                            .filter((command) => command.group === group)
                            .map((command) => (
                                <KeybindingRow
                                    key={command.id}
                                    label={command.label}
                                    chords={commandChords(
                                        props.overrides,
                                        command.id,
                                    )}
                                    isCustomized={
                                        props.overrides[command.id] !==
                                        undefined
                                    }
                                    onRecord={(replaced) =>
                                        setRecording({
                                            id: command.id,
                                            replaced,
                                        })
                                    }
                                    onRemove={(chord) =>
                                        props.onChange((current) =>
                                            removeChord(
                                                current,
                                                command.id,
                                                chord,
                                            ),
                                        )
                                    }
                                    onReset={() =>
                                        props.onChange((current) =>
                                            resetCommand(current, command.id),
                                        )
                                    }
                                />
                            ))}
                    </ul>
                </section>
            ))}
            <Button
                type="button"
                variant="secondary"
                className="mt-4 self-start"
                tooltip="Go back to the original keys of every shortcut"
                disabled={!isCustomized}
                onClick={() => setIsResetOpen(true)}
            >
                Reset all shortcuts
            </Button>
            <ConfirmationDialog
                isOpen={isResetOpen}
                title="Reset all shortcuts?"
                description="Every shortcut you recorded or removed goes back to its original key."
                confirmLabel="Reset all"
                onClose={() => setIsResetOpen(false)}
                onConfirm={() => {
                    props.onChange(() => ({}));
                    setIsResetOpen(false);
                }}
            />
            {recording === null ? null : (
                <RecordShortcutDialog
                    id={recording.id}
                    replaced={recording.replaced}
                    overrides={props.overrides}
                    onClose={() => setRecording(null)}
                    onSave={(chord) => {
                        props.onChange((current) =>
                            assignChord(current, recording.id, {
                                chord,
                                replaced: recording.replaced,
                            }),
                        );
                        setRecording(null);
                    }}
                />
            )}
        </>
    );
}

/** One command with its keys, which wrap below the name when the column is narrow. */
function KeybindingRow(props: {
    label: string;
    chords: readonly KeyChord[];
    isCustomized: boolean;
    /** Null records an additional key. */
    onRecord: (replaced: KeyChord | null) => void;
    onRemove: (chord: KeyChord) => void;
    onReset: () => void;
}) {
    return (
        <li
            aria-label={props.label}
            className="flex flex-col gap-2 px-2 py-2 @xl:flex-row @xl:items-center @xl:justify-between"
        >
            <span className="text-sm text-slate-300">{props.label}</span>
            <span className="flex flex-wrap items-center gap-2 @xl:justify-end">
                {props.chords.length === 0 ? (
                    <span className="text-xs text-slate-500">No shortcut</span>
                ) : null}
                {props.chords.map((chord) => {
                    const name = formatKeyChord(chord);

                    return (
                        <span
                            key={name}
                            className="flex items-center rounded-md border border-slate-700 bg-tint"
                        >
                            <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className="min-w-9 font-mono"
                                aria-label={`Change ${name}`}
                                tooltip="Record another key in place of this one"
                                onClick={() => props.onRecord(chord)}
                            >
                                {name}
                            </Button>
                            <IconButton
                                type="button"
                                variant="quiet"
                                size="xl"
                                label={`Remove ${name}`}
                                onClick={() => props.onRemove(chord)}
                            >
                                <X
                                    className="mx-auto h-4 w-4"
                                    aria-hidden="true"
                                />
                            </IconButton>
                        </span>
                    );
                })}
                <IconButton
                    type="button"
                    variant="outline"
                    size="xl"
                    label="Add shortcut"
                    tooltip="Record a key for this command"
                    onClick={() => props.onRecord(null)}
                >
                    <Plus className="mx-auto h-4 w-4" aria-hidden="true" />
                </IconButton>
                {props.isCustomized ? (
                    <IconButton
                        type="button"
                        variant="ghost"
                        size="xl"
                        label="Reset to default"
                        tooltip="Go back to the original keys"
                        onClick={props.onReset}
                    >
                        <RotateCcw
                            className="mx-auto h-4 w-4"
                            aria-hidden="true"
                        />
                    </IconButton>
                ) : null}
            </span>
        </li>
    );
}
