import * as React from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useStore } from "jotai";
import {
    Braces,
    CircleCheck,
    Command,
    FileClock,
    GitCompare,
    Keyboard,
    SlidersHorizontal,
} from "lucide-react";

import { Checkbox } from "#ui/components/checkbox.tsx";
import { KeybindingSettings } from "#ui/features/keybindings/keybinding-settings.tsx";
import { LanguageServerConfigList } from "#ui/features/language-server/config/config-list.tsx";
import { parseVimConfig } from "#ui/features/editor/codemirror/vim-config.ts";
import { TextareaControl } from "#ui/components/textarea-control.tsx";
import { Select } from "#ui/components/select.tsx";
import { Toast } from "#ui/components/toast.tsx";
import {
    useUserState,
    userStatePersistErrorAtom,
    waitForUserStatePersist,
} from "#ui/state/user-state.ts";
import type { UserState } from "#ui/state/user-state.ts";
import { formatMinutes } from "#ui/features/agents/agent-time.ts";

export const Route = createFileRoute("/_app/settings/preferences")({
    component: PreferencesPage,
});

/**
 * Delays offered for closing untouched open files. A native select gives phones their own
 * picker, and fixed steps avoid half-typed numbers being saved as a delay.
 */
const AUTO_CLOSE_HOUR_CHOICES = [1, 4, 8, 12, 24, 48, 72, 168, 336, 720];

/** Limits offered for stopping a language server that is not used. */
const LANGUAGE_SERVER_IDLE_MINUTE_CHOICES = [15, 30, 60, 120, 240, 480, 1440];

/** Limits offered for stopping a language server without an editor window. */
const LANGUAGE_SERVER_DETACHED_MINUTE_CHOICES = [
    1, 5, 10, 30, 60, 240, 480, 1440,
];

/**
 * The user state for the preferences page, with a setter that confirms each change once it
 * has reached the server. Settings save automatically, so without the toast nothing tells
 * the user the change stuck. Only this page's writes are confirmed; background writes such
 * as caret lines would turn it into noise. Failed writes are left to the shell's error toast.
 */
function usePreferencesState() {
    const [userState, setUserState] = useUserState();
    const store = useStore();
    // A new count remounts the toast, so a later save restarts its dismiss timer.
    const [savedCount, setSavedCount] = React.useState(0);

    const savePreference = React.useCallback(
        (update: (current: UserState) => UserState) => {
            setUserState(update);
            void waitForUserStatePersist().then(() => {
                if (store.get(userStatePersistErrorAtom) === null) {
                    setSavedCount((count) => count + 1);
                }
            });
        },
        [setUserState, store],
    );

    const savedToast =
        savedCount > 0 ? (
            <Toast
                key={savedCount}
                tone="success"
                icon={<CircleCheck className="h-4 w-4" />}
                dismissAriaLabel="Dismiss settings saved notification"
                onDismiss={() => setSavedCount(0)}
            >
                Settings saved
            </Toast>
        ) : null;

    return [userState, savePreference, savedToast] as const;
}

/**
 * Collects the personal preferences that otherwise hide in the menus where they act, so they
 * can be found and changed in one place. They are stored in the user state, so they follow
 * the user to every browser.
 */
function PreferencesPage() {
    const [userState, setUserState, savedToast] = usePreferencesState();
    const afterHours = userState.autoCloseOpenFilesAfterHours;

    // A delay set outside these steps, such as by an older choice list, stays selectable.
    const hourChoices = AUTO_CLOSE_HOUR_CHOICES.includes(afterHours)
        ? AUTO_CLOSE_HOUR_CHOICES
        : [...AUTO_CLOSE_HOUR_CHOICES, afterHours].sort((a, b) => a - b);

    const delayId = React.useId();

    return (
        <div className="min-h-full bg-canvas px-4 py-8 @xl:px-8">
            {savedToast}
            <div className="mx-auto grid max-w-3xl gap-6">
                <header className="flex items-start gap-4 rounded-xl border border-slate-800 bg-surface bg-gradient-to-r from-blue-500/10 via-transparent to-transparent px-6 py-6 @xl:px-8">
                    <div className="rounded-lg border border-blue-500/30 bg-blue-500/10 p-2.5 text-blue-300">
                        <SlidersHorizontal
                            className="h-6 w-6"
                            aria-hidden="true"
                        />
                    </div>
                    <div className="min-w-0">
                        <h1 className="text-2xl font-bold text-slate-100">
                            Preferences
                        </h1>
                        <p className="mt-1 text-sm text-slate-400">
                            Your personal settings. They are saved for your user
                            and apply in every browser you sign in from.
                        </p>
                    </div>
                </header>
                <PreferenceSection
                    title="Open files"
                    icon={<FileClock className="h-5 w-5" aria-hidden="true" />}
                >
                    <Checkbox
                        checked={userState.autoCloseOpenFiles}
                        title={false}
                        className="w-full px-2 py-2 text-left"
                        onCheckedChange={(checked) => {
                            setUserState((current) => ({
                                ...current,
                                autoCloseOpenFiles: checked,
                            }));
                        }}
                    >
                        Close open files automatically
                    </Checkbox>
                    <p className="px-2 text-xs text-slate-500">
                        Files without unsaved changes are closed when they have
                        not been opened, viewed or edited for the chosen time.
                        The file on screen is never closed.
                    </p>
                    <div className="mt-2 flex flex-col gap-2 px-2 @xl:flex-row @xl:items-center @xl:gap-3">
                        <label
                            htmlFor={delayId}
                            className="text-sm text-slate-300"
                        >
                            Close after
                        </label>
                        <Select
                            id={delayId}
                            value={String(afterHours)}
                            disabled={!userState.autoCloseOpenFiles}
                            containerClassName="w-full @xl:w-48"
                            onChange={(event) => {
                                const hours = Number(event.target.value);

                                setUserState((current) => ({
                                    ...current,
                                    autoCloseOpenFilesAfterHours: hours,
                                }));
                            }}
                        >
                            {hourChoices.map((hours) => (
                                <option key={hours} value={String(hours)}>
                                    {formatMinutes(hours * 60)}
                                </option>
                            ))}
                        </Select>
                    </div>
                </PreferenceSection>
                <PreferenceSection
                    title="Diffs"
                    icon={<GitCompare className="h-5 w-5" aria-hidden="true" />}
                >
                    <Checkbox
                        checked={userState.inlineDiffChanges}
                        title={false}
                        className="w-full px-2 py-2 text-left"
                        onCheckedChange={(checked) => {
                            setUserState((current) => ({
                                ...current,
                                inlineDiffChanges: checked,
                            }));
                        }}
                    >
                        Show inline changes by default
                    </Checkbox>
                    <p className="px-2 text-xs text-slate-500">
                        Show an edited line as one row that marks the changed
                        words, instead of separate removed and added lines. Each
                        diff can still switch its own layout.
                    </p>
                </PreferenceSection>
                <PreferenceSection
                    title="Editor"
                    icon={<Keyboard className="h-5 w-5" aria-hidden="true" />}
                >
                    <Checkbox
                        checked={userState.vimMode}
                        title={false}
                        className="w-full px-2 py-2 text-left"
                        onCheckedChange={(checked) => {
                            setUserState((current) => ({
                                ...current,
                                vimMode: checked,
                            }));
                        }}
                    >
                        Vim mode
                    </Checkbox>
                    <p className="px-2 text-xs text-slate-500">
                        Edit files with Vim keybindings. Also available in the
                        editor&apos;s options menu.
                    </p>
                    <VimConfigField
                        savedValue={userState.vimConfig}
                        setUserState={setUserState}
                    />
                </PreferenceSection>
                <PreferenceSection
                    title="Language servers"
                    icon={<Braces className="h-5 w-5" aria-hidden="true" />}
                >
                    <MinutesField
                        label="Stop when unused for"
                        value={userState.languageServerIdleMinutes}
                        choices={LANGUAGE_SERVER_IDLE_MINUTE_CHOICES}
                        onChange={(minutes) => {
                            setUserState((current) => ({
                                ...current,
                                languageServerIdleMinutes: minutes,
                            }));
                        }}
                    />
                    <MinutesField
                        label="Stop without an open editor after"
                        value={userState.languageServerDetachedMinutes}
                        choices={LANGUAGE_SERVER_DETACHED_MINUTE_CHOICES}
                        onChange={(minutes) => {
                            setUserState((current) => ({
                                ...current,
                                languageServerDetachedMinutes: minutes,
                            }));
                        }}
                    />
                    <p className="mt-1 mb-4 px-2 text-xs text-slate-500">
                        Whichever limit is reached first stops the server. A
                        server that keeps running answers at once but uses the
                        device&apos;s memory. Changes apply to servers started
                        or restarted afterwards.
                    </p>
                    <LanguageServerConfigList />
                </PreferenceSection>
                <PreferenceSection
                    title="Keyboard shortcuts"
                    icon={<Command className="h-5 w-5" aria-hidden="true" />}
                >
                    <KeybindingSettings
                        overrides={userState.keybindings}
                        onChange={(change) => {
                            setUserState((current) => ({
                                ...current,
                                keybindings: change(current.keybindings),
                            }));
                        }}
                    />
                </PreferenceSection>
            </div>
        </div>
    );
}

/**
 * The Vim configuration editor. It types into a local draft and saves it only when focus
 * leaves the textarea, so a half-typed mapping is never applied and typing does not send a
 * settings write per keystroke. The draft is taken from the user state once, so a refetch
 * cannot replace what is being typed.
 */
function VimConfigField(props: {
    /** The persisted configuration, so leaving the field unchanged saves nothing. */
    savedValue: string;
    setUserState: (update: (current: UserState) => UserState) => void;
}) {
    const [draft, setDraft] = React.useState(props.savedValue);
    const vimConfigId = React.useId();
    const vimConfigHelpId = React.useId();
    const vimConfigErrors = parseVimConfig(draft).errors;

    return (
        <>
            <label
                htmlFor={vimConfigId}
                className="mt-4 px-2 text-sm font-medium text-slate-300"
            >
                Vim configuration
            </label>
            <TextareaControl
                id={vimConfigId}
                value={draft}
                rows={10}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                aria-describedby={vimConfigHelpId}
                aria-invalid={vimConfigErrors.length > 0}
                className="mt-2 w-full font-mono text-sm"
                placeholder={`" Exit insert mode with jj
inoremap jj <Esc>
map ö ^`}
                onChange={(event) => {
                    setDraft(event.target.value);
                }}
                onBlur={() => {
                    if (draft === props.savedValue) {
                        return;
                    }

                    props.setUserState((current) => ({
                        ...current,
                        vimConfig: draft,
                    }));
                }}
            />
            <p
                id={vimConfigHelpId}
                className="mt-1 px-2 text-xs text-slate-500"
            >
                Saved when you leave the field. Applies when Vim mode is
                enabled. Supports map, nmap, vmap, imap, noremap, nnoremap,
                vnoremap and inoremap with two key sequences. Use &lt;Space&gt;
                for spaces and &lt;Esc&gt; for Escape. Lines starting with
                &quot; are comments. Other Vimscript and mapping options are
                unsupported. Invalid lines are skipped.
            </p>
            {vimConfigErrors.length > 0 ? (
                <ul
                    className="mt-2 px-2 text-sm text-amber-300"
                    aria-label="Vim configuration errors"
                >
                    {vimConfigErrors.map((error) => (
                        <li key={error.line}>
                            Line {error.line}: {error.message}
                        </li>
                    ))}
                </ul>
            ) : null}
        </>
    );
}

/** The option value that stands for null, which a native select cannot hold. */
const NEVER = "never";

/** A labeled choice of how long something is kept, with "Never" for no limit. */
function MinutesField(props: {
    label: string;
    /** The chosen minutes, or null for never. */
    value: number | null;
    choices: readonly number[];
    onChange: (minutes: number | null) => void;
}) {
    const id = React.useId();
    const { value } = props;

    // A limit set outside these steps, such as by an older choice list, stays selectable.
    const choices =
        value === null || props.choices.includes(value)
            ? props.choices
            : [...props.choices, value].sort((a, b) => a - b);

    return (
        <div className="flex flex-col gap-2 px-2 py-1 @xl:flex-row @xl:items-center @xl:justify-between @xl:gap-3">
            <label htmlFor={id} className="text-sm text-slate-300">
                {props.label}
            </label>
            <Select
                id={id}
                value={value === null ? NEVER : String(value)}
                containerClassName="w-full @xl:w-48"
                onChange={(event) => {
                    props.onChange(
                        event.target.value === NEVER
                            ? null
                            : Number(event.target.value),
                    );
                }}
            >
                {choices.map((minutes) => (
                    <option key={minutes} value={String(minutes)}>
                        {formatMinutes(minutes)}
                    </option>
                ))}
                <option value={NEVER}>Never</option>
            </Select>
        </div>
    );
}

/** One titled card of related preferences, so the page scans by topic. */
function PreferenceSection(props: {
    title: string;
    icon: React.ReactNode;
    children: React.ReactNode;
}) {
    return (
        <section
            aria-label={props.title}
            className="rounded-xl border border-slate-800 bg-surface p-4 @xl:p-6"
        >
            <h2 className="mb-3 flex items-center gap-2 text-base font-semibold text-slate-100">
                <span className="text-blue-300">{props.icon}</span>
                {props.title}
            </h2>
            <div className="flex flex-col gap-1">{props.children}</div>
        </section>
    );
}
