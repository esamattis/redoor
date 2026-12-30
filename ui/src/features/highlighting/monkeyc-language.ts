import { clike } from "@codemirror/legacy-modes/mode/clike";
import type { StringStream } from "@codemirror/language";

/** The part of the C-like tokenizer's state the hooks below read. */
type ClikeState = {
    /** Style or punctuation of the previous token, or null at the start of the file. */
    prevToken: string | null;
};

/** Token style of a function name; the highlighters colour it apart from variables. */
const FUNCTION_STYLE = "variableName.function";

/**
 * Previous tokens that end a value. A `:` after one closes a `case` label or splits a
 * ternary, while anywhere else it starts a symbol such as `:onTap`.
 */
const OPERAND_TOKENS = new Set([
    "variable",
    "def",
    FUNCTION_STYLE,
    "type",
    "atom",
    "self",
    "number",
    "string",
    ")",
    "]",
]);

/** Builds the word lookup the C-like tokenizer expects from a readable list. */
function words(list: string): Record<string, true> {
    return Object.fromEntries(
        list
            .trim()
            .split(/\s+/)
            .map((word) => [word, true]),
    );
}

/** Tells a symbol from a plain colon, which the tokenizer handles itself on `false`. */
function tokenColon(stream: StringStream, state: ClikeState): string | false {
    if (state.prevToken !== null && OPERAND_TOKENS.has(state.prevToken)) {
        return false;
    }

    return stream.match(/^[A-Za-z_]\w*/) ? "atom" : false;
}

/**
 * Refines names by Monkey C's naming conventions. The API has too many modules and classes
 * to list, but types are always capitalised and constants are always upper case.
 */
function refineToken(
    stream: StringStream,
    _state: ClikeState,
    style: string | null,
): string | undefined {
    if (style !== "variable" && style !== "def") {
        return undefined;
    }

    const name = stream.current();

    if (name === "me" || name === "self") {
        return "self";
    }

    if (/^[A-Z][A-Z\d]*_[A-Z\d_]*$|^[A-Z][A-Z\d]+$/.test(name)) {
        return "atom";
    }

    if (/^[A-Z]/.test(name)) {
        return "type";
    }

    return stream.match(/^\s*\(/, false) ? FUNCTION_STYLE : undefined;
}

/**
 * Monkey C, the language of Garmin Connect IQ watch apps. CodeMirror has no grammar for it,
 * but its syntax is close enough to Java for the generic C-like tokenizer.
 */
export const monkeyc = clike({
    name: "monkeyc",
    keywords: words(`
        and as break case catch class const continue default do else enum extends
        finally for function has hidden if import instanceof interface module native
        new not or private protected public return static switch throw try typedef
        using var while
    `),
    blockKeywords: words("catch do else finally for if switch try while"),
    atoms: words("true false null NaN"),
    // The fraction needs a digit, so `5.toString()` stays a method call. `d` marks a Double.
    number: /^(?:0x[a-f\d]+|(?:\d+(?:\.\d+)?|\.\d+)(?:e[-+]?\d+)?)[lfd]?/i,
    isOperatorChar: /[+\-*&%=<>!?|/^~]/,
    hooks: {
        ":": tokenColon,
        token: refineToken,
    },
});
