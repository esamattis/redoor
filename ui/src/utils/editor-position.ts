import { z } from "zod";

/**
 * A place in a file's text, counted from 1 like in GitHub's links. A column is the caret
 * position before that UTF-16 unit, so column 1 is the line's start.
 */
const textPointSchema = z.object({
    line: z.number().int().min(1),
    column: z.number().int().min(1).optional(),
});

type TextPoint = z.infer<typeof textPointSchema>;

/**
 * Where a link or a request asks the editor to go. Without an `end` the caret is put there and
 * nothing is selected, so typing after a jump cannot replace the text. With an `end` the text
 * up to it is selected; an end without a column takes the rest of its line.
 */
export const editorPositionSchema = textPointSchema.extend({
    end: textPointSchema.optional(),
});

export type EditorPosition = z.infer<typeof editorPositionSchema>;

/** Limits numbers to nine digits, which stay exact and exceed any editable file. */
const POSITION_PATTERN =
    /^L([1-9]\d{0,8})(?:C([1-9]\d{0,8}))?(?:-L?([1-9]\d{0,8})(?:C([1-9]\d{0,8}))?)?$/;

/** Builds a point from the matched digits, leaving out a column that was not given. */
function pointOf(line: string, column: string | undefined): TextPoint {
    return column === undefined
        ? { line: Number(line) }
        : { line: Number(line), column: Number(column) };
}

/**
 * Reads a URL fragment without its `#`. The syntax is GitHub's (`L10`, `L10C5`, `L10-L20`,
 * `L10C5-L20C3`), so links in Markdown files written for GitHub lead to the same lines here.
 * Anything else, such as a heading's anchor, is null.
 */
export function parseEditorPosition(hash: string): EditorPosition | null {
    const match = POSITION_PATTERN.exec(hash);
    const line = match?.[1];

    if (match === null || line === undefined) {
        return null;
    }

    const start = pointOf(line, match[2]);

    return match[3] === undefined
        ? start
        : { ...start, end: pointOf(match[3], match[4]) };
}

/**
 * The visited URL's fragment, which may name a position, and the history entry it belongs to,
 * so the position is gone to once per visit. They travel together, because a fragment paired
 * with another entry would be followed again and take the reader from their place.
 */
export type EditorLink = { hash: string; entry: string };

/** Writes one end of a position the way `parseEditorPosition` reads it. */
function formatPoint(point: TextPoint) {
    const column = point.column === undefined ? "" : `C${String(point.column)}`;

    return `L${String(point.line)}${column}`;
}

/** Writes the URL fragment of a position, without the `#`. */
export function formatEditorPosition(position: EditorPosition): string {
    return position.end === undefined
        ? formatPoint(position)
        : `${formatPoint(position)}-${formatPoint(position.end)}`;
}
