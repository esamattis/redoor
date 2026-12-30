import { expect, test } from "vitest";

import {
    formatEditorPosition,
    parseEditorPosition,
} from "#ui/utils/editor-position.ts";

test("reads and writes the positions GitHub links use", () => {
    const positions = {
        L10: { line: 10 },
        L10C5: { line: 10, column: 5 },
        "L10-L20": { line: 10, end: { line: 20 } },
        "L10C5-L20C3": { line: 10, column: 5, end: { line: 20, column: 3 } },
    };

    for (const [hash, position] of Object.entries(positions)) {
        expect(parseEditorPosition(hash)).toEqual(position);
        // A copied link must lead back to where it was made.
        expect(formatEditorPosition(position)).toBe(hash);
    }

    // GitLab leaves out the second L, which is just as clear.
    expect(parseEditorPosition("L10-20")).toEqual({
        line: 10,
        end: { line: 20 },
    });
});

test("leaves other fragments to the Markdown preview", () => {
    for (const hash of [
        "",
        "L",
        "L0",
        "L1C0",
        "l10",
        "L10-",
        "L10x",
        "Line-10",
        "getting-started",
        "L99999999999999999999",
    ]) {
        // A heading's anchor must not be taken for a place in the text.
        expect(parseEditorPosition(hash)).toBeNull();
    }
});
