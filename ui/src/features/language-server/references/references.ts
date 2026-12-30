import type { Text } from "@codemirror/state";

import type { ContentGrepMatch } from "#bindings/ContentGrepMatch";
import type { LineExcerptsRequest } from "#bindings/LineExcerptsRequest";
import { editorPositionOf } from "#ui/features/language-server/client/document-diagnostics.ts";
import type { Range } from "#ui/features/language-server/client/document-diagnostics.ts";
import { pathFromFileUri } from "#ui/features/language-server/client/files.ts";
import type { LanguageServerTarget } from "#ui/features/language-server/selection.ts";
import { getParentPath } from "#ui/utils/path.ts";

/** How many references are kept, which is also how many lines one excerpt request may name. */
export const MAX_REFERENCES = 1000;

/** Lines shown on both sides of a reference, as many as a content search shows by default. */
const CONTEXT_LINES = 2;

/** Where the agent cuts lines of search results, so code from the editor looks the same. */
const MAX_LINE_LENGTH = 500;

/**
 * A part of a line in UTF-16 units from zero, as `slice` takes it. The end may lie past the
 * line's text, when that was cut or what is marked goes on in the next line.
 */
export type LineSpan = { from: number; to: number };

/** A line that refers to the symbol, counted from 1. */
export type FoundReference = {
    path: string;
    line: number;
    /** Every use in the line, from the first on, which is where the result leads. */
    uses: LineSpan[];
    /**
     * The code when the file was open in the language server, which then answered about unsaved
     * text the device does not have. Null for files whose code is read from the device.
     */
    code: ContentGrepMatch | null;
};

/** The references one server found. */
export type References = {
    /** The server that found them, which the files opened from the list stay on. */
    target: LanguageServerTarget;
    references: FoundReference[];
    /** How many lines there are, which is more than are kept for a very common symbol. */
    total: number;
    /** Places without a file on the device, such as libraries built into the server. */
    omitted: number;
};

/** What came of a search. `hint` says why the result may be incomplete. */
export type ReferenceAnswer =
    | (References & { type: "found"; hint: string | null })
    | { type: "failed"; message: string };

/** A search the user asked for, ready to run. */
export type ReferenceRequest = {
    agentId: string;
    /** The file the search started in. */
    path: string;
    /** The word at the caret, or an empty string beside any. */
    symbol: string;
    /**
     * Asks the servers, and cancels that when the signal aborts. Resolves to null when the file
     * or the server went away before the answer.
     */
    ask: (signal: AbortSignal) => Promise<ReferenceAnswer | null>;
};

/** Cuts a line of the editor the way the agent cuts the lines it reads. */
function codeLine(doc: Text, lineNumber: number) {
    const { text } = doc.line(lineNumber);

    return {
        line_number: lineNumber,
        line: text.slice(0, MAX_LINE_LENGTH),
        line_truncated: text.length > MAX_LINE_LENGTH,
    };
}

/** Takes a line with its context from a text; null when the text has no such line. */
function codeAround(
    path: string,
    doc: Text,
    line: number,
): ContentGrepMatch | null {
    if (line > doc.lines) {
        return null;
    }

    const context = (first: number, last: number) =>
        Array.from({ length: Math.max(0, last - first + 1) }, (_, index) =>
            codeLine(doc, first + index),
        );

    return {
        path,
        ...codeLine(doc, line),
        before_context: context(Math.max(1, line - CONTEXT_LINES), line - 1),
        after_context: context(
            line + 1,
            Math.min(doc.lines, line + CONTEXT_LINES),
        ),
    };
}

/**
 * Turns a server's answer into the listed lines: each once, those of the file the search
 * started in first, since they are the closest, and the others by path. `openText` gives the
 * text the server knows of a file, or null for a file it reads itself.
 */
export function collectReferences(
    locations: readonly { uri: string; range: Range }[],
    options: { path: string; openText: (path: string) => Text | null },
): Omit<References, "target"> {
    const lines = new Map<string, Omit<FoundReference, "code">>();
    let omitted = 0;

    for (const { uri, range } of locations) {
        const path = pathFromFileUri(uri);

        if (path === null) {
            omitted += 1;
        } else {
            const { line } = editorPositionOf(range.start);
            const key = `${String(line)}:${path}`;
            const found = lines.get(key) ?? { path, line, uses: [] };
            found.uses.push({
                from: range.start.character,
                to:
                    range.end.line > range.start.line
                        ? Number.POSITIVE_INFINITY
                        : range.end.character,
            });
            lines.set(key, found);
        }
    }

    const rank = (path: string) => (path === options.path ? 0 : 1);

    const sorted = [...lines.values()].sort(
        (a, b) =>
            rank(a.path) - rank(b.path) ||
            (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line),
    );

    return {
        references: sorted
            .slice(0, MAX_REFERENCES)
            .map(({ path, line, uses }) => {
                const doc = options.openText(path);

                return {
                    path,
                    line,
                    uses: uses.sort((a, b) => a.from - b.from),
                    code: doc === null ? null : codeAround(path, doc, line),
                };
            }),
        total: sorted.length,
        omitted,
    };
}

/** Builds the request for the code that did not come with the references. */
export function missingCodeRequest(
    references: readonly FoundReference[],
): LineExcerptsRequest {
    const files = new Map<string, number[]>();

    for (const { path, line, code } of references) {
        if (code === null) {
            const lines = files.get(path) ?? [];
            lines.push(line);
            files.set(path, lines);
        }
    }

    return {
        files: [...files].map(([path, lines]) => ({ path, lines })),
        context: CONTEXT_LINES,
    };
}

/** One listed reference, with everything the filter and the row need. */
export type ReferenceRow = {
    path: string;
    line: number;
    uses: LineSpan[];
    /** The folder within the project, or the absolute one of a file outside of it. */
    folder: string;
    /** Missing while the code loads, and when the device could not read it. */
    code: ContentGrepMatch | undefined;
    /** The shown path and the code in lowercase, prepared once since every key press filters. */
    searchText: string;
};

/** Completes references with their loaded code, in the same order. */
export function referenceRows(
    references: readonly FoundReference[],
    options: { projectRoot: string; loaded: readonly ContentGrepMatch[] },
): ReferenceRow[] {
    const prefix = `${options.projectRoot.replace(/\/+$/, "")}/`;

    const loaded = new Map(
        options.loaded.map((match) => [
            `${String(match.line_number)}:${match.path}`,
            match,
        ]),
    );

    return references.map(({ path, line, uses, code: ownCode }) => {
        const shownPath = path.startsWith(prefix)
            ? path.slice(prefix.length)
            : path;

        const code = ownCode ?? loaded.get(`${String(line)}:${path}`);

        return {
            path,
            line,
            uses,
            folder: shownPath.startsWith("/")
                ? (getParentPath(shownPath) ?? "/")
                : shownPath.slice(0, Math.max(0, shownPath.lastIndexOf("/"))),
            code,
            searchText: [
                shownPath,
                ...(code?.before_context ?? []).map((entry) => entry.line),
                code?.line ?? "",
                ...(code?.after_context ?? []).map((entry) => entry.line),
            ]
                .join("\n")
                .toLowerCase(),
        };
    });
}
