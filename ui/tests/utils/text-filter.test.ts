import { expect, test } from "vitest";

import { TextFilter } from "#ui/utils/text-filter.ts";

const paths = [
    "src/server.ts",
    "src/server.test.ts",
    "src/my-test/helpers.ts",
    "docs/Read Me.md",
];

/** The paths a query keeps, so each case reads as query in, file list out. */
function filtered(query: string) {
    const filter = TextFilter.parse(query);

    return paths.filter((path) => filter.matches(path));
}

test("keeps paths containing every word, ignoring case", () => {
    // Words narrow the list together, wherever they appear in the path.
    expect(filtered("SRC server")).toEqual([
        "src/server.ts",
        "src/server.test.ts",
    ]);
});

test("drops paths containing a dashed word", () => {
    // `-test` hides every test file, including the directory that only contains "test".
    expect(filtered("-test")).toEqual(["src/server.ts", "docs/Read Me.md"]);
    // Includes and excludes combine.
    expect(filtered("src -helpers")).toEqual([
        "src/server.ts",
        "src/server.test.ts",
    ]);
});

test("keeps quoted words literal", () => {
    // A quoted dash is part of the word instead of negating it.
    expect(filtered('"-test"')).toEqual(["src/my-test/helpers.ts"]);
    // Quotes keep a space inside one word.
    expect(filtered('"read me"')).toEqual(["docs/Read Me.md"]);
    // A dash before quotes negates the quoted word.
    expect(filtered('-"-test"')).toEqual([
        "src/server.ts",
        "src/server.test.ts",
        "docs/Read Me.md",
    ]);
});

test("ignores words that are still being typed", () => {
    // A lone dash, empty quotes and blank queries filter nothing, so the list does not jump.
    expect(TextFilter.parse("-").isActive).toBe(false);
    expect(TextFilter.parse('""').isActive).toBe(false);
    expect(TextFilter.parse('-"').isActive).toBe(false);
    // Neither does a lone dash after a word that is already typed.
    expect(TextFilter.parse("src -").include).toEqual(["src"]);
    expect(TextFilter.parse("   ").isActive).toBe(false);
    // An unclosed quote still filters by what was typed after it.
    expect(filtered('"my-')).toEqual(["src/my-test/helpers.ts"]);
});

test("keeps a dash that does not start a word literal", () => {
    const matches = (query: string, text: string) =>
        TextFilter.parse(query).matches(text);

    // An operator is looked for, instead of hiding every text that contains `>`.
    expect(matches("->", "fn len(&self) -> usize")).toBe(true);
    expect(matches("->", "if a > b")).toBe(false);
    // The same goes for a second dash, as in a decrement or a command line option.
    expect(matches("--locked", "cargo test --locked")).toBe(true);
    expect(matches("--locked", "cargo test locked")).toBe(false);
});

test("excludes words starting with any character of a name or path", () => {
    // Each of these starts a name a reader may want to hide, in any alphabet.
    for (const word of ["test", "2024", "_private", ".md", "/dist", "äiti"]) {
        // The dash hides texts with the word and keeps the ones without it.
        expect(TextFilter.parse(`-${word}`).exclude).toEqual([word]);
        expect(TextFilter.parse(`-${word}`).include).toEqual([]);
    }
});

test("matches words anywhere in a text of several lines", () => {
    const text = "src/server.ts\nfunction listen(port: number) {";

    // One text can hold a path and code, and each word may be in another part of it.
    expect(TextFilter.parse("server PORT").matches(text)).toBe(true);
    expect(TextFilter.parse("server -listen").matches(text)).toBe(false);
});
