import type { Diagnostic } from "@codemirror/lint";
import type { ChangeDesc, Text } from "@codemirror/state";
import { z } from "zod";

/** Counts lines and UTF-16 units from zero, like the editor's own offsets within a line. */
export const positionSchema = z.object({
    line: z.number().int().min(0),
    character: z.number().int().min(0),
});

type Position = z.infer<typeof positionSchema>;

/** Converts a server position to one a link can carry, which counts from 1. */
export function editorPositionOf(position: Position) {
    return { line: position.line + 1, column: position.character + 1 };
}

export const rangeSchema = z.object({
    start: positionSchema,
    end: positionSchema,
});

export type Range = z.infer<typeof rangeSchema>;

export const publishDiagnosticsSchema = z.object({
    uri: z.string(),
    version: z.number().nullish(),
    /** Set by the agent on an answer it asked for, as opposed to a report the server pushed. */
    pulled: z.boolean().optional().catch(undefined),
    diagnostics: z.array(
        z.object({
            range: rangeSchema,
            severity: z.number().optional().catch(undefined),
            message: z.string(),
            source: z.string().optional().catch(undefined),
        }),
    ),
});

type PublishedDiagnostics = z.infer<typeof publishDiagnosticsSchema>;

/**
 * How many earlier versions of a document reports can still be placed in exactly. Texts share
 * their unchanged parts, so this costs little and covers a long check during typing.
 */
export const MAX_HISTORY = 100;

const severities = ["error", "warning", "info", "hint"] as const;

/** Converts a server position, clamped because the server may know another text. */
export function offsetAt(doc: Text, position: Position) {
    if (position.line >= doc.lines) {
        return doc.length;
    }

    const line = doc.line(position.line + 1);

    return Math.min(line.from + position.character, line.to);
}

/** Moves problems along with an edit; one whose whole text was deleted is gone. */
export function mapDiagnostics(
    items: readonly Diagnostic[],
    changes: ChangeDesc,
): Diagnostic[] {
    return items.flatMap((item) => {
        const from = changes.mapPos(item.from, 1);
        const to = Math.max(from, changes.mapPos(item.to, -1));

        return from === to && item.from !== item.to
            ? []
            : [{ ...item, from, to }];
    });
}

/** The latest report of one kind, moved along with the edits made since. */
type Report = { items: Diagnostic[]; version: number };

const NO_REPORT: Report = { items: [], version: Number.NEGATIVE_INFINITY };

/** Tells whether two problems would look the same to the user. */
function isSameDiagnostic(a: Diagnostic, b: Diagnostic) {
    return (
        a.from === b.from &&
        a.to === b.to &&
        a.severity === b.severity &&
        a.message === b.message &&
        a.source === b.source
    );
}

/**
 * The problems a server reported for one open document, always placed in the text the server
 * was sent last. Servers check in the background, so reports often describe an earlier
 * version, and rust-analyzer does not repeat problems that stayed the same. Each report is
 * therefore moved forward through the edits made since instead of being dropped.
 *
 * A server can both push reports and answer the agent's questions, and neither contains the
 * other: rust-analyzer pushes what `cargo check` found but leaves it out of its answers. Each
 * kind of report therefore only replaces the previous one of its own kind.
 */
export class DocumentDiagnostics {
    private pushed = NO_REPORT;
    private pulled = NO_REPORT;
    /** The edits that led away from earlier versions, oldest first. */
    private history: { version: number; doc: Text; changes: ChangeDesc }[] = [];

    /** Reports about versions before `firstVersion` belong to an earlier opening. */
    constructor(private readonly firstVersion: number) {}

    /** Current problems, for a view that starts showing the document. */
    get items(): Diagnostic[] {
        return [
            ...this.pulled.items,
            // A server that reports a problem both ways means it only once.
            ...this.pushed.items.filter(
                (item) =>
                    !this.pulled.items.some((other) =>
                        isSameDiagnostic(item, other),
                    ),
            ),
        ];
    }

    /** Records the edit that replaced `version`, whose text was `doc`. */
    advance(version: number, doc: Text, changes: ChangeDesc) {
        this.history = [...this.history, { version, doc, changes }].slice(
            -MAX_HISTORY,
        );

        for (const kind of ["pushed", "pulled"] as const) {
            this[kind] = {
                ...this[kind],
                items: mapDiagnostics(this[kind].items, changes),
            };
        }
    }

    /**
     * Takes a report and tells whether it was used. One older than the last of its kind is
     * refused, since reports of different checks can overtake each other.
     */
    receive(
        report: PublishedDiagnostics,
        current: { version: number; doc: Text },
    ): boolean {
        const version = report.version ?? current.version;
        const kind = report.pulled === true ? "pulled" : "pushed";

        if (version < this[kind].version || version < this.firstVersion) {
            return false;
        }

        const start = this.history.findIndex(
            (entry) => entry.version === version,
        );
        const edits = start === -1 ? [] : this.history.slice(start);
        // A version too old for the history is placed in the current text as well as possible.
        const doc = edits[0]?.doc ?? current.doc;

        const items = edits.reduce(
            (items, edit) => mapDiagnostics(items, edit.changes),
            report.diagnostics.map((item): Diagnostic => {
                const from = offsetAt(doc, item.range.start);

                return {
                    from,
                    to: Math.max(from, offsetAt(doc, item.range.end)),
                    severity: severities[(item.severity ?? 1) - 1] ?? "error",
                    message: item.message,
                    source: item.source,
                };
            }),
        );

        this[kind] = { items, version };

        return true;
    }
}
