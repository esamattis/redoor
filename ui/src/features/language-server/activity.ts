import type { LanguageServerActivity } from "#bindings/LanguageServerActivity";

/**
 * How long a server must work before the editor shows it. Checks run after nearly every pause
 * in typing and mostly finish sooner, which would only make the toolbar flicker.
 */
export const ACTIVITY_DELAY_MS = 500;

/**
 * Decides when a server's work is shown: not until it lasted for the delay, then every change
 * at once, and its end at once as well, so the indicator never claims more than is true.
 */
export class DelayedActivity {
    private current: LanguageServerActivity | null = null;
    private isShown = false;
    private timer: ReturnType<typeof setTimeout> | null = null;

    /** `onChange` hears what to show, null for nothing. */
    constructor(
        private readonly onChange: (
            activity: LanguageServerActivity | null,
        ) => void,
    ) {}

    /** What the server does right now, shown or not. */
    get latest(): LanguageServerActivity | null {
        return this.current;
    }

    /** Takes the server's newest report. */
    set(activity: LanguageServerActivity | null) {
        this.current = activity;

        if (activity === null) {
            this.stopTimer();

            if (this.isShown) {
                this.isShown = false;
                this.onChange(null);
            }

            return;
        }

        if (this.isShown) {
            this.onChange(activity);
        } else {
            // One countdown from the start of the work; later reports must not extend it.
            this.timer ??= setTimeout(() => {
                this.timer = null;
                this.isShown = true;
                this.onChange(this.current);
            }, ACTIVITY_DELAY_MS);
        }
    }

    /** Forgets everything without telling, for a connection that is over. */
    clear() {
        this.stopTimer();
        this.current = null;
        this.isShown = false;
    }

    /** Cancels a pending first showing. */
    private stopTimer() {
        if (this.timer !== null) {
            clearTimeout(this.timer);
            this.timer = null;
        }
    }
}

/** Describes work in full, such as "Indexing 12/340 (3%)". */
export function activityText(activity: LanguageServerActivity): string {
    return [
        activity.title,
        activity.message,
        activity.percentage === null
            ? null
            : `(${String(activity.percentage)}%)`,
    ]
        .filter((part) => part !== null && part !== "")
        .join(" ");
}

/** A short form such as "Indexing 3%", for a toolbar without room for the whole text. */
export function shortActivityText(activity: LanguageServerActivity): string {
    return activity.percentage === null
        ? activity.title
        : `${activity.title} ${String(activity.percentage)}%`;
}

/**
 * Explains an empty answer given while the server still works, when it may only mean that the
 * server has not got that far. Titles such as "Indexing" read as part of the sentence.
 */
export function incompleteResultText(
    serverName: string,
    activity: LanguageServerActivity,
): string {
    const doing = /^\w+ing\b/.test(activity.title)
        ? activity.title.charAt(0).toLowerCase() + activity.title.slice(1)
        : `working (${activity.title})`;

    return `${serverName} is still ${doing}, results may be incomplete`;
}
