import { Text } from "@codemirror/state";
import { expect, test } from "vitest";

import type { ContentGrepMatch } from "#bindings/ContentGrepMatch";
import { TextFilter } from "#ui/utils/text-filter.ts";
import {
    collectReferences,
    MAX_REFERENCES,
    missingCodeRequest,
    referenceRows,
} from "#ui/features/language-server/references/references.ts";

/** A place as a server reports it, with a line counted from zero. */
const at = (uri: string, line: number, character = 0) => ({
    uri,
    range: {
        start: { line, character },
        end: { line, character: character + 2 },
    },
});

/** Knows the text of no file, as when only other files refer to the symbol. */
const nothingOpen = () => null;

test("lists every line once, the searched file first and the rest by path and line", () => {
    const { references, total, omitted } = collectReferences(
        [
            at("file:///app/z.ts", 4),
            at("file:///app/b.ts", 10),
            at("file:///app/b.ts", 2, 8),
            at("file:///app/%40lib/a.ts", 0),
            at("bundled:///lib.d.ts", 0),
            // A second use on the same line, which only needs another mark.
            at("file:///app/b.ts", 2, 4),
            at("file:///app/m.ts", 9),
            at("file:///app/m.ts", 1),
        ],
        { path: "/app/m.ts", openText: nothingOpen },
    );

    // Servers answer in any order; lines are counted from 1 like in the browser's URLs.
    expect(references.map(({ path, line }) => [path, line])).toEqual([
        ["/app/m.ts", 2],
        ["/app/m.ts", 10],
        ["/app/@lib/a.ts", 1],
        ["/app/b.ts", 3],
        ["/app/b.ts", 11],
        ["/app/z.ts", 5],
    ]);
    // Every use in the line is marked, and the first is where the result leads.
    expect(references[3]?.uses).toEqual([
        { from: 4, to: 6 },
        { from: 8, to: 10 },
    ]);
    expect(total).toBe(6);
    // The reader should know that a place they cannot open was found.
    expect(omitted).toBe(1);
});

test("takes the code of open files from their text, with context and cut lines", () => {
    const doc = Text.of(["one", "two", "x".repeat(600), "four", "five", "six"]);

    const { references } = collectReferences(
        [
            at("file:///open.ts", 0),
            at("file:///open.ts", 2),
            at("file:///open.ts", 5),
            at("file:///closed.ts", 1),
            // Past the end of the known text, which only the device can clear up.
            at("file:///open.ts", 90),
        ],
        {
            path: "/open.ts",
            openText: (path) => (path === "/open.ts" ? doc : null),
        },
    );

    const [first, middle, last] = references;
    // The context stops at the start and the end of the file.
    expect(first?.code).toMatchObject({
        path: "/open.ts",
        line_number: 1,
        line: "one",
        before_context: [],
        after_context: [{ line: "two" }, { line_number: 3 }],
    });
    expect(last?.code).toMatchObject({
        line: "six",
        before_context: [{ line: "four" }, { line: "five" }],
        after_context: [],
    });
    // A minified line would otherwise slow down the whole list.
    expect(middle?.code?.line).toHaveLength(500);
    expect(middle?.code?.line_truncated).toBe(true);
    // Only what is not known yet is read from the device.
    expect(missingCodeRequest(references)).toEqual({
        files: [
            { path: "/open.ts", lines: [91] },
            { path: "/closed.ts", lines: [2] },
        ],
        context: 2,
    });
});

test("keeps the first references of a common symbol and tells how many there were", () => {
    const { references, total } = collectReferences(
        Array.from({ length: MAX_REFERENCES + 5 }, (_, line) =>
            at("file:///a.ts", line),
        ),
        { path: "/a.ts", openText: nothingOpen },
    );

    // The device refuses to read more lines than this at once.
    expect(references).toHaveLength(MAX_REFERENCES);
    expect(total).toBe(MAX_REFERENCES + 5);
});

test("rows are found by their path, their line and the lines around it", () => {
    const loaded: ContentGrepMatch = {
        path: "/app/src/Main.ts",
        line_number: 7,
        line: "node->Next();",
        line_truncated: false,
        before_context: [
            { line_number: 6, line: "// before", line_truncated: false },
        ],
        after_context: [
            { line_number: 8, line: "// after", line_truncated: false },
        ],
    };

    const rows = referenceRows(
        [
            { path: "/app/src/Main.ts", line: 7, uses: [], code: null },
            { path: "/app/top.ts", line: 1, uses: [], code: null },
            { path: "/application/lib.ts", line: 3, uses: [], code: null },
        ],
        { projectRoot: "/app", loaded: [loaded] },
    );

    // A folder that only starts like the project is outside of it and stays absolute.
    expect(rows.map((row) => row.folder)).toEqual(["src", "", "/application"]);
    expect(rows.map((row) => row.code)).toEqual([loaded, undefined, undefined]);

    const listed = (query: string) =>
        rows
            .filter((row) =>
                TextFilter.parse(query).matchesLowercase(row.searchText),
            )
            .map((row) => row.line);

    expect(listed("src/main next")).toEqual([7]);
    expect(listed("BEFORE after")).toEqual([7]);
    // An operator is code to look for, not a request to hide what contains ">".
    expect(listed("->")).toEqual([7]);
    expect(listed("-main")).toEqual([1, 3]);
    // The project's own path is the same for all rows, so it must not match any.
    expect(listed("app/")).toEqual([]);
});
