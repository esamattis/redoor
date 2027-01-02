import { expect, test } from "vitest";
import {
    highlightLines,
    languageForFileName,
    languageForName,
} from "#ui/features/highlighting/code-highlight.ts";
import type { HighlightToken } from "#ui/features/highlighting/code-highlight.ts";
import { loadHighlightLanguage } from "#ui/features/highlighting/use-code-highlight.ts";

/** Highlights code with a bundled grammar, failing loudly when none is found. */
async function highlight(
    fileName: string,
    code: string,
): Promise<HighlightToken[][]> {
    const language = await loadHighlightLanguage(
        languageForFileName(fileName, code),
    );

    if (language === null) {
        throw new Error(`No bundled grammar for ${fileName}`);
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

test("splits highlighted code into lines that spell the source exactly", async () => {
    const code = `const a = 1;
/* spans
lines */ let b = "x";`;

    const lines = await highlight("app.ts", code);

    // Diff rows cut tokens by character offset, so the tokens must rebuild each line.
    expect(
        lines.map((tokens) => tokens.map((token) => token.text).join("")),
    ).toEqual(code.split("\n"));
    // Highlighting the block at once keeps the second line of the comment a comment.
    expect(tokensOfKind(lines, "comment")).toEqual(["/* spans", "lines */"]);
    expect(tokensOfKind(lines, "keyword")).toEqual(["const", "let"]);
});

test("highlights legacy stream modes such as shell and TOML", async () => {
    const shell = await highlight("deploy.sh", `echo "hi" # say hi`);
    const toml = await highlight("Cargo.toml", `name = "redoor" # crate`);

    // StreamLanguage grammars parse outside an editor, so their files keep colours too.
    expect(tokensOfKind(shell, "string")).toEqual(['"hi"']);
    expect(tokensOfKind(shell, "comment")).toEqual(["# say hi"]);
    expect(tokensOfKind(toml, "string")).toEqual(['"redoor"']);
    expect(tokensOfKind(toml, "comment")).toEqual(["# crate"]);
});

test("detects an extensionless script by its shebang", async () => {
    const lines = await highlight(
        "deploy",
        `#!/usr/bin/env python3
def main(): pass`,
    );

    // Scripts without an extension highlight like the editor shows them.
    expect(tokensOfKind(lines, "keyword")).toContain("def");
});

test("resolves fence labels to the editor's grammars or the language data", () => {
    // Short labels and full names both reach the grammar the editor uses.
    expect(languageForName("ts")).toBe(languageForFileName("a.ts", ""));
    expect(languageForName("bash")).toBe(languageForFileName("a.sh", ""));
    expect(languageForName("Python")).toBe(languageForFileName("a.py", ""));
    // Other known languages come from the language data instead.
    expect(languageForName("haskell")?.name).toBe("Haskell");
    // Unknown labels get no grammar, so the fence stays plain.
    expect(languageForName("unknown-language")).toBeNull();
});

test("parses JSX in .tsx and .jsx files but not in .ts files", async () => {
    const element = `const el = <h3 className="flex min-w-0">{name}</h3>;`;
    const tsx = await highlight("view.tsx", element);
    const jsx = await highlight("view.jsx", element);

    // Without JSX parsing the attribute's class list is read as code, splitting it
    // into identifiers, operators and numbers instead of colouring it as one string.
    expect(tokensOfKind(tsx, "string")).toEqual(['"flex min-w-0"']);
    expect(tokensOfKind(tsx, "tag")).toEqual(["h3", "h3"]);
    expect(tokensOfKind(jsx, "string")).toEqual(['"flex min-w-0"']);

    // Plain TypeScript must keep `<Type>value` as a type assertion, not an element.
    const ts = await highlight("cast.ts", `const n = <number>value;`);

    expect(tokensOfKind(ts, "type")).toEqual(["number"]);
    expect(tokensOfKind(ts, "tag")).toEqual([]);
});

test("resolves tsx and jsx fence labels to JSX-aware grammars", async () => {
    const element = `<a href="x">y</a>`;
    const tsx = await loadHighlightLanguage(languageForName("tsx"));

    if (tsx === null) {
        throw new Error("No grammar for tsx");
    }

    // Markdown fences labelled tsx highlight JSX the same way .tsx files do.
    expect(tokensOfKind(highlightLines(element, tsx), "tag")).toEqual([
        "a",
        "a",
    ]);
});

test("highlights PHP files together with the HTML around the code", async () => {
    const lines = await highlight(
        "view.phtml",
        `<h1 class="title"><?= $title ?></h1>
<?php
// greet
function greet() { return "hi"; }`,
    );

    // Markup outside the PHP tags is parsed as HTML.
    expect(tokensOfKind(lines, "tag")).toEqual(["h1", "h1"]);
    // Code inside them is parsed as PHP.
    expect(tokensOfKind(lines, "keyword")).toEqual(["function", "return"]);
    expect(tokensOfKind(lines, "comment")).toEqual(["// greet"]);
});

test("highlights PHP fragments that lack an opening tag", async () => {
    // Diff hunks and Markdown fences are often cut from the middle of a file.
    const code = await highlight("app.php", `return "x"; // done`);

    expect(tokensOfKind(code, "keyword")).toEqual(["return"]);
    expect(tokensOfKind(code, "comment")).toEqual(["// done"]);

    // A fragment that leaves PHP starts in code and continues as HTML.
    const leaving = await highlight(
        "view.phtml",
        `return "x"; ?>
<p>hi</p>`,
    );

    expect(tokensOfKind(leaving, "keyword")).toEqual(["return"]);
    expect(tokensOfKind(leaving, "tag")).toEqual(["p", "p"]);

    // A fragment of a template's markup must not be read as PHP operators.
    const markup = await highlight("view.phtml", "<p>return</p>");

    expect(tokensOfKind(markup, "tag")).toEqual(["p", "p"]);
    expect(tokensOfKind(markup, "keyword")).toEqual([]);
});
