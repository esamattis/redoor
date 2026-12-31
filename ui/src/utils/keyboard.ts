/** Identifies text controls where application shortcuts must not intercept typing. */
export function isTextEntryElement(
    target: EventTarget | null,
): target is HTMLInputElement | HTMLTextAreaElement {
    return (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement
    );
}

/** Treats the terminal session as text entry so file-browser keys stay out of the shell. */
export function isTerminalInputTarget(target: EventTarget | null): boolean {
    return (
        target instanceof Element &&
        target.closest("[data-terminal-input]") !== null
    );
}

/** Treats CodeMirror as text entry so Backspace cannot leave the page and drop a draft. */
export function isEditorInputTarget(target: EventTarget | null): boolean {
    return (
        target instanceof Element &&
        target.closest("[data-file-editor]") !== null
    );
}

/** Escape must reach Vim instead of blurring, otherwise visual and insert modes cannot exit. */
export function isVimEditorTarget(target: EventTarget | null): boolean {
    return (
        target instanceof Element &&
        target.closest("[data-vim-mode='true']") !== null
    );
}

/**
 * Identifies targets that consume ordinary typing: text controls, the terminal and the
 * editor. Unmodified application shortcuts must stay out of them.
 */
export function isTypingTarget(target: EventTarget | null): boolean {
    return (
        isTextEntryElement(target) ||
        isTerminalInputTarget(target) ||
        isEditorInputTarget(target)
    );
}

/** Matches a key pressed without any modifier, so browser and OS chords keep working. */
export function isPlainKey(event: KeyboardEvent, key: string): boolean {
    return (
        event.key === key &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey
    );
}

/** Keeps unmodified application shortcuts separate from browser and text-editing keys. */
export function shouldIgnoreKeyboardShortcut(
    event: KeyboardEvent,
    options?: { shift?: boolean },
) {
    return (
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        (options?.shift === true && event.shiftKey) ||
        isTypingTarget(event.target)
    );
}

/**
 * Apple keyboards label their modifiers ⌘ and ⌥ and the shortcuts use Command where
 * other systems use Ctrl, so shortcut hints must follow the user's platform to be right.
 */
export function isApplePlatform(): boolean {
    return (
        typeof navigator !== "undefined" &&
        /^(Mac|iPhone|iPad|iPod)/.test(navigator.platform)
    );
}

/**
 * A key chord described once and shown in each platform's own notation. `mod` is the
 * primary command modifier: Command on Apple platforms and Ctrl elsewhere. `key` is the
 * `KeyboardEvent.key` value, with letters in lower case.
 */
export type KeyChord = {
    key: string;
    mod?: boolean;
    alt?: boolean;
    shift?: boolean;
};

/** Keys that only modify others, so pressing one alone is not a chord yet. */
const modifierKeys = [
    "Shift",
    "Control",
    "Alt",
    "AltGraph",
    "Meta",
    "CapsLock",
    "Fn",
];

/** Tells letters, which have two cases, from digits and symbols, which do not. */
function isLetter(key: string): boolean {
    return key.length === 1 && key.toLowerCase() !== key.toUpperCase();
}

/**
 * Reads the letter or digit printed on the pressed key, for when Alt changed what it types:
 * on macOS Option+C types "ç". A Latin letter the layout did produce wins over the key's
 * position, so Alt shortcuts follow layouts such as Dvorak.
 */
function keyBehindAlt(event: KeyboardEvent): string | null {
    if (!event.altKey || /^[a-z0-9]$/i.test(event.key)) {
        return null;
    }

    return /^(?:Key|Digit)([A-Z0-9])$/.exec(event.code)?.[1] ?? null;
}

/**
 * Describes a key press as a chord, or null when it is not one, such as a modifier alone or a
 * dead key. Recording a shortcut and matching it later both read the press here, so whatever
 * was recorded is recognized again.
 */
export function chordOfEvent(event: KeyboardEvent): KeyChord | null {
    const behindAlt = keyBehindAlt(event);
    const key = behindAlt ?? event.key;

    if (
        event.isComposing ||
        modifierKeys.includes(key) ||
        ["Dead", "Unidentified", "Process", ""].includes(key)
    ) {
        return null;
    }

    // Shift is already part of a symbol such as "?", and layouts differ in which need it.
    const isShiftImplied =
        behindAlt === null && key.length === 1 && key !== " " && !isLetter(key);

    return {
        // Caps Lock changes the case of a letter without making it another shortcut.
        key: key.length === 1 ? key.toLowerCase() : key,
        mod: event.ctrlKey || event.metaKey,
        alt: event.altKey,
        shift: event.shiftKey && !isShiftImplied,
    };
}

/** Compares chords where a modifier may be left out instead of being false. */
export function isSameChord(left: KeyChord, right: KeyChord): boolean {
    return (
        left.key === right.key &&
        (left.mod ?? false) === (right.mod ?? false) &&
        (left.alt ?? false) === (right.alt ?? false) &&
        (left.shift ?? false) === (right.shift ?? false)
    );
}

/** Tells whether a text field would use the chord itself, by typing, deleting or moving. */
export function isTypingChord(chord: KeyChord): boolean {
    return (
        chord.mod !== true &&
        chord.alt !== true &&
        !/^F\d{1,2}$/.test(chord.key)
    );
}

/** Shorter or clearer names for keys whose `KeyboardEvent.key` reads badly in a hint. */
const keyLabels = new Map([
    [" ", "Space"],
    ["ArrowUp", "↑"],
    ["ArrowDown", "↓"],
    ["ArrowLeft", "←"],
    ["ArrowRight", "→"],
]);

/**
 * Formats a chord the way the platform's own menus do: `⌥⇧⌘C` on Apple platforms, where
 * modifiers are symbols in a fixed order without separators, and `Ctrl+Shift+C` elsewhere.
 * A letter pressed alone stays in lower case, so it does not read as if it needed Shift.
 */
export function formatKeyChord(
    chord: KeyChord,
    applePlatform: boolean = isApplePlatform(),
): string {
    const hasModifier =
        chord.mod === true || chord.alt === true || chord.shift === true;

    const key =
        keyLabels.get(chord.key) ??
        (hasModifier && chord.key.length === 1
            ? chord.key.toUpperCase()
            : chord.key);

    if (applePlatform) {
        return `${chord.alt ? "⌥" : ""}${chord.shift ? "⇧" : ""}${chord.mod ? "⌘" : ""}${key}`;
    }

    return [
        chord.mod ? "Ctrl" : null,
        chord.alt ? "Alt" : null,
        chord.shift ? "Shift" : null,
        key,
    ]
        .filter((part) => part !== null)
        .join("+");
}
