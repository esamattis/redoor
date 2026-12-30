import * as React from "react";

import { Button } from "#ui/components/button";
import { Checkbox } from "#ui/components/checkbox";
import { Dialog } from "#ui/components/dialog";
import { DialogActions } from "#ui/components/dialog-actions";
import { TextareaControl } from "#ui/components/textarea-control";
import {
    languageServerConfigText,
    parseLanguageServerConfig,
} from "#ui/language-server/config";
import type { LanguageServerConfigText } from "#ui/language-server/config";
import { languageServerNames } from "#ui/language-server/files";
import {
    getLanguageServerConfig,
    setLanguageServerConfig,
    useUserState,
} from "#ui/user-state";
import type {
    LanguageServerConfig,
    LanguageServerConfigTarget,
} from "#ui/user-state";

/** One labelled text field of the dialog, with its explanation and validation error. */
function ConfigField(props: {
    label: string;
    description: string;
    placeholder: string;
    rows: number;
    value: string;
    error: string | undefined;
    onChange: (value: string) => void;
}) {
    const id = React.useId();

    return (
        <div>
            <label htmlFor={id} className="text-sm font-medium text-slate-300">
                {props.label}
            </label>
            <TextareaControl
                id={id}
                value={props.value}
                rows={props.rows}
                placeholder={props.placeholder}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                autoComplete="off"
                aria-describedby={`${id}-help`}
                aria-invalid={props.error !== undefined}
                onChange={(event) => props.onChange(event.target.value)}
                className="mt-1.5 w-full font-mono text-sm placeholder:text-slate-600"
            />
            <p id={`${id}-help`} className="mt-1 text-xs text-slate-500">
                {props.description}
            </p>
            {props.error === undefined ? null : (
                <p role="alert" className="mt-1 text-sm text-red-300">
                    {props.error}
                </p>
            )}
        </div>
    );
}

/** An example of each server's settings, since their names come from the server. */
const settingsExamples = {
    typescript: '{ "typescript": { "preferences": {} } }',
    rust_analyzer: '{ "check": { "command": "clippy" } }',
} satisfies Record<LanguageServerConfig["kind"], string>;

/**
 * Edits a project's language server configuration. It is saved in the user's settings and
 * never read from the repository, so opening a stranger's code cannot choose what runs. Saving
 * changes nothing in a running server; it offers a restart instead. The form reads the saved
 * values when it mounts, so the caller renders it only while it is open.
 */
export function LanguageServerConfigDialog(props: {
    target: LanguageServerConfigTarget;
    /** The executable redoor found, shown as what an empty command runs. */
    executable: string | null;
    /** Restarts the running server with the saved configuration; null when none runs. */
    onRestart: ((config: LanguageServerConfig) => void) | null;
    onClose: () => void;
}) {
    const [userState, setUserState] = useUserState();

    const [saved] = React.useState(() =>
        getLanguageServerConfig(userState.languageServers, props.target),
    );

    const [text, setText] = React.useState(() =>
        languageServerConfigText(saved),
    );

    const [suggest, setSuggest] = React.useState(saved.suggest);

    const [errors, setErrors] = React.useState<
        Partial<Record<keyof LanguageServerConfigText, string>>
    >({});

    const update = (field: keyof LanguageServerConfigText, value: string) => {
        setErrors((current) => ({ ...current, [field]: undefined }));
        setText((current) => ({ ...current, [field]: value }));
    };

    /** Saves valid input and closes; returns the configuration, or null with errors shown. */
    const save = (): LanguageServerConfig | null => {
        const parsed = parseLanguageServerConfig(text);

        if (!parsed.ok) {
            setErrors(parsed.errors);

            return null;
        }

        const config = { ...saved, ...parsed.value, suggest };
        setUserState((current) => ({
            ...current,
            languageServers: setLanguageServerConfig(
                current.languageServers,
                config,
            ),
        }));
        props.onClose();

        return config;
    };

    const { onRestart } = props;

    return (
        <Dialog
            isOpen
            title={`${languageServerNames[props.target.kind]} language server`}
            description={
                <span className="wrap-anywhere">
                    Settings for {props.target.configRoot} and its worktrees,
                    saved in your redoor account.
                </span>
            }
            closeAriaLabel="Close language server configuration"
            size="medium"
            onClose={props.onClose}
        >
            <form
                className="mt-4 flex flex-col gap-4"
                onSubmit={(event) => {
                    event.preventDefault();
                    save();
                }}
            >
                <Checkbox
                    role="checkbox"
                    checked={suggest}
                    title={false}
                    className="self-start py-2"
                    onCheckedChange={setSuggest}
                >
                    Suggest starting it in the editor
                </Checkbox>
                <ConfigField
                    label="Command"
                    description="One argument per line, the program first. A program with a slash is relative to the project. Leave empty to use the one redoor finds."
                    placeholder={props.executable ?? "/path/to/server"}
                    rows={3}
                    value={text.command}
                    error={errors.command}
                    onChange={(value) => update("command", value)}
                />
                <ConfigField
                    label="Environment variables"
                    description="One NAME=value per line, added to the device's environment."
                    placeholder="NAME=value"
                    rows={3}
                    value={text.env}
                    error={errors.env}
                    onChange={(value) => update("env", value)}
                />
                <ConfigField
                    label="Settings"
                    description="The server's own settings as a JSON object."
                    placeholder={settingsExamples[props.target.kind]}
                    rows={6}
                    value={text.settings}
                    error={errors.settings}
                    onChange={(value) => update("settings", value)}
                />
                <p className="text-xs text-slate-500">
                    Changes apply when the server starts the next time.
                </p>
                <DialogActions stackOnMobile>
                    <Button
                        type="button"
                        variant="secondary"
                        onClick={props.onClose}
                    >
                        Cancel
                    </Button>
                    {onRestart === null ? null : (
                        <Button
                            type="button"
                            variant="secondary"
                            tooltip="Save and restart the running server with these settings"
                            onClick={() => {
                                const config = save();

                                if (config !== null) {
                                    onRestart(config);
                                }
                            }}
                        >
                            Save and restart
                        </Button>
                    )}
                    <Button type="submit">Save</Button>
                </DialogActions>
            </form>
        </Dialog>
    );
}
