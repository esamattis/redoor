import { describe, expect, test } from "vitest";
import {
    highlightLines,
    languageForFileName,
} from "#ui/features/highlighting/code-highlight.ts";
import type { HighlightToken } from "#ui/features/highlighting/code-highlight.ts";
import {
    syntaxLanguageFromFileName,
    syntaxLanguageFromName,
} from "#ui/features/highlighting/syntax-language.ts";
import { loadHighlightLanguage } from "#ui/features/highlighting/use-code-highlight.ts";

/** Highlights Monkey C the way read-only views do, failing loudly without a grammar. */
async function highlightMonkeyC(code: string): Promise<HighlightToken[][]> {
    const language = await loadHighlightLanguage(
        languageForFileName("source/View.mc", code),
    );

    if (language === null) {
        throw new Error("No bundled grammar for Monkey C");
    }

    return highlightLines(code, language);
}

/** The text of every token of a given kind, to assert what the grammar recognised. */
function tokensOfKind(lines: HighlightToken[][], kind: string): string[] {
    return lines
        .flat()
        .filter((token) => token.kind === kind)
        .map((token) => token.text);
}

describe("Monkey C grammar", () => {
    test("is chosen by extension and fence label", () => {
        // Garmin projects keep their sources in .mc files.
        expect(syntaxLanguageFromFileName("source/EmfaceView.mc")).toBe(
            "monkeyc",
        );
        // Markdown fences use the language name or the extension.
        expect(syntaxLanguageFromName("monkeyc")).toBe("monkeyc");
        expect(syntaxLanguageFromName("mc")).toBe("monkeyc");
    });

    test("highlights a watch face", async () => {
        const lines = await highlightMonkeyC(`import Toybox.WatchUi;

class FaceView extends WatchUi.WatchFace {
    // Called every second.
    function onUpdate(dc as Dc) as Void {
        dc.setColor(Graphics.COLOR_BLACK, 0xFF00);
        me.draw("$1$", 1.5f, null);
    }
}`);

        // Declarations and the `as` type operator are keywords.
        expect(tokensOfKind(lines, "keyword")).toEqual([
            "import",
            "class",
            "extends",
            "function",
            "as",
            "as",
        ]);
        // Modules and classes are recognised by their capitalised names.
        expect(tokensOfKind(lines, "type")).toEqual([
            "Toybox",
            "WatchUi",
            "FaceView",
            "WatchUi",
            "WatchFace",
            "Dc",
            "Void",
            "Graphics",
        ]);
        // Definitions and calls are both functions.
        expect(tokensOfKind(lines, "function")).toEqual([
            "onUpdate",
            "setColor",
            "draw",
        ]);
        // API constants are upper case and share the colour of literals such as null.
        expect(tokensOfKind(lines, "constant")).toEqual([
            "COLOR_BLACK",
            "null",
        ]);
        // Hex and suffixed numbers are single tokens.
        expect(tokensOfKind(lines, "number")).toEqual(["0xFF00", "1.5f"]);
        expect(tokensOfKind(lines, "string")).toEqual(['"$1$"']);
        expect(tokensOfKind(lines, "comment")).toEqual([
            "// Called every second.",
        ]);
    });

    test("tells symbols from other colons", async () => {
        const lines = await highlightMonkeyC(`(:background)
function pick(on) {
    var options = { :color => on ? a :b };
    switch (on) {
        case :left: return method(:onTap);
    }
}`);

        // Annotations, dictionary keys and callbacks are symbols; the ternary's `:b` is not.
        expect(tokensOfKind(lines, "constant")).toEqual([
            ":background",
            ":color",
            ":left",
            ":onTap",
        ]);
    });
});
