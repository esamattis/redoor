/**
 * What makes a leading dash exclude a word: something a name or a quoted phrase starts with.
 * Before anything else the dash belongs to the word, since code is full of operators such as
 * `->` and `-=`, and typing one must not hide every text that contains `>` or `=`.
 */
const EXCLUDING_DASH = /^-(?=[\p{L}\p{N}_./"])/u;

/**
 * A free-text query as typed into the filter field of a list, such as the file names of a
 * diff list. Every word must appear in a text for it to stay listed, and a word with a
 * leading dash must not appear, so `-test` hides the test files of a change set. Quotes keep
 * a word literal, so `"-test"` looks for texts that contain a dash and `"two words"` keeps
 * its space. Matching ignores case, because naming conventions mix it and a filter is typed
 * quickly.
 */
export class TextFilter {
    /** Lowercased words every listed text must contain. */
    readonly include: readonly string[];
    /** Lowercased words no listed text may contain. */
    readonly exclude: readonly string[];

    private constructor(include: string[], exclude: string[]) {
        this.include = include;
        this.exclude = exclude;
    }

    /**
     * Reads a query into its words. A lone dash or empty quotes add nothing, so the list does
     * not jump while `-test` or `"…"` is still being typed, and an unclosed quote runs to the
     * end of the query for the same reason.
     */
    static parse(query: string): TextFilter {
        const include: string[] = [];
        const exclude: string[] = [];
        let index = 0;

        while (index < query.length) {
            if (/\s/.test(query.charAt(index))) {
                index += 1;
                continue;
            }

            const negated = EXCLUDING_DASH.test(query.slice(index));

            if (negated) {
                index += 1;
            }

            let word: string;

            if (query.charAt(index) === '"') {
                const closing = query.indexOf('"', index + 1);
                const end = closing === -1 ? query.length : closing;
                word = query.slice(index + 1, end);
                index = end + 1;
            } else {
                const start = index;

                while (
                    index < query.length &&
                    !/\s/.test(query.charAt(index))
                ) {
                    index += 1;
                }

                word = query.slice(start, index);

                if (word === "-") {
                    continue;
                }
            }

            if (word === "") {
                continue;
            }

            (negated ? exclude : include).push(word.toLowerCase());
        }

        return new TextFilter(include, exclude);
    }

    /** Whether the query has any word, so views can tell a filtered list from a full one. */
    get isActive(): boolean {
        return this.include.length > 0 || this.exclude.length > 0;
    }

    /** Whether a text contains every included word and none of the excluded ones. */
    matches(text: string): boolean {
        return this.matchesLowercase(text.toLowerCase());
    }

    /** Like `matches`, for lists long enough to prepare their lowercase texts only once. */
    matchesLowercase(lowerText: string): boolean {
        return (
            this.include.every((word) => lowerText.includes(word)) &&
            !this.exclude.some((word) => lowerText.includes(word))
        );
    }
}
