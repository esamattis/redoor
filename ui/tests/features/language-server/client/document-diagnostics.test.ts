import { ChangeSet, Text } from "@codemirror/state";
import { expect, test } from "vitest";

import { DocumentDiagnostics } from "#ui/features/language-server/client/document-diagnostics.ts";

/** One problem on the first line, as a server reports it. */
function problem(message: string, from: number, to: number) {
    return {
        range: {
            start: { line: 0, character: from },
            end: { line: 0, character: to },
        },
        severity: 1,
        message,
    };
}

/** What the editor marks, in a form that is easy to compare. */
function shown(diagnostics: DocumentDiagnostics) {
    return diagnostics.items
        .map((item) => `${item.message}@${item.from}-${item.to}`)
        .sort();
}

test("pushed problems and answered ones do not replace each other", () => {
    const uri = "file:///app/main.rs";
    const before = { version: 1, doc: Text.of(["one two"]) };
    const after = { version: 2, doc: Text.of(["xone two"]) };
    const diagnostics = new DocumentDiagnostics(1);

    diagnostics.receive(
        { uri, version: 1, pulled: true, diagnostics: [problem("own", 0, 3)] },
        before,
    );
    diagnostics.receive(
        { uri, version: 1, diagnostics: [problem("cargo check", 4, 7)] },
        before,
    );
    // What cargo check found comes in addition to rust-analyzer's own problems.
    expect(shown(diagnostics)).toEqual(["cargo check@4-7", "own@0-3"]);

    diagnostics.advance(
        1,
        before.doc,
        ChangeSet.of({ from: 0, insert: "x" }, before.doc.length),
    );
    diagnostics.receive(
        { uri, version: 2, pulled: true, diagnostics: [] },
        after,
    );
    // The answer after an edit never mentions cargo check, whose problem only moves along.
    expect(shown(diagnostics)).toEqual(["cargo check@5-8"]);

    diagnostics.receive(
        {
            uri,
            version: 2,
            pulled: true,
            diagnostics: [problem("cargo check", 5, 8)],
        },
        after,
    );
    // Reported both ways, it is still one problem.
    expect(shown(diagnostics)).toEqual(["cargo check@5-8"]);

    for (const pulled of [true, false]) {
        diagnostics.receive(
            { uri, version: 2, pulled, diagnostics: [] },
            after,
        );
    }

    // Each kind of report still clears its own problems.
    expect(shown(diagnostics)).toEqual([]);
});
