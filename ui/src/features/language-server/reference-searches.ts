import type { ContentGrepResponse } from "#bindings/ContentGrepResponse";
import type { ResultPlace } from "#ui/features/search/use-restored-results.ts";
import { HistoryEntryStore } from "#ui/state/history-entry-state.ts";
import type { ReferenceAnswer, ReferenceRequest } from "./references.ts";
import { getErrorMessage } from "#ui/utils/error.ts";
import { ExternalStore } from "#ui/utils/external-store.ts";

/** How many searches Back can return to; each may hold the code around 1000 lines. */
export const MAX_SEARCHES = 10;

/** How many rows are drawn at first and added by "Show more", as drawing them is slow. */
export const ROWS_PER_PAGE = 200;

/** What the reader changed in the list, kept so that Back shows it the same way. */
type ReferenceSearchView = {
    filter: string;
    /** How many of the rows that match the filter are drawn. */
    drawnRows: number;
    /** Where the reader was when they opened a result. */
    place: ResultPlace | undefined;
    /**
     * The code read from the device, once it is complete and a result was opened. The query
     * cache drops it after a few minutes in which no dialog shows it.
     */
    code: ContentGrepResponse | undefined;
};

/** One search for references and the state of its list. */
export type ReferenceSearch = ReferenceSearchView & {
    /** Names the search in the query cache, which must not mix the code of two searches. */
    id: string;
    agentId: string;
    /** The file the search started in. */
    path: string;
    symbol: string;
    status: { type: "searching" } | ReferenceAnswer;
};

/**
 * The searches for references of this page, by the history entry they were started on. Results
 * open as new entries, so the list closes by itself when one is opened and Back finds it again
 * as it was left, without asking the server. It is not in the URL, since a search needs a live
 * server and unsaved text, and since replacing the entry would lose the editor's place in it.
 *
 * The snapshot only counts changes. Readers take the search of one entry with `get`, whose
 * identity changes with its content.
 */
export class ReferenceSearches extends ExternalStore<number> {
    private readonly searches = new HistoryEntryStore<ReferenceSearch>(
        MAX_SEARCHES,
    );

    /** The searches still waiting for an answer. Only the one listed for an entry may set it. */
    private readonly running = new Map<string, AbortController>();
    private nextId = 1;

    constructor() {
        super(0);
    }

    /** The search shown on a history entry, if it has one that was not closed. */
    get(entry: string): ReferenceSearch | undefined {
        return this.searches.get(entry);
    }

    /** Starts a search on a history entry in place of the one it had. */
    start(entry: string, request: ReferenceRequest) {
        this.running.get(entry)?.abort();
        const controller = new AbortController();
        this.running.set(entry, controller);

        this.set(entry, {
            id: String(this.nextId),
            agentId: request.agentId,
            path: request.path,
            symbol: request.symbol,
            status: { type: "searching" },
            filter: "",
            drawnRows: ROWS_PER_PAGE,
            place: undefined,
            code: undefined,
        });
        this.nextId += 1;
        void this.run(entry, controller, request);
    }

    /** Changes how the list of an entry looks; does nothing once it is closed. */
    update(entry: string, changes: Partial<ReferenceSearchView>) {
        const search = this.searches.get(entry);

        if (search !== undefined) {
            this.set(entry, { ...search, ...changes });
        }
    }

    /** Ends the search of an entry, so Back does not open it again. */
    close(entry: string) {
        this.running.get(entry)?.abort();
        this.running.delete(entry);
        this.searches.delete(entry);
        this.publish(this.getSnapshot() + 1);
    }

    /** Waits for the answer and keeps it, unless the search was closed or replaced meanwhile. */
    private async run(
        entry: string,
        controller: AbortController,
        request: ReferenceRequest,
    ) {
        let answer: ReferenceAnswer | null;

        try {
            answer = await request.ask(controller.signal);
        } catch (error) {
            answer = {
                type: "failed",
                message: getErrorMessage(error, "Could not find references"),
            };
        }

        const search = this.searches.get(entry);

        if (this.running.get(entry) !== controller || search === undefined) {
            return;
        }

        this.running.delete(entry);
        this.set(entry, {
            ...search,
            status: answer ?? {
                type: "failed",
                message:
                    "The file or its language server changed before the answer. Try again.",
            },
        });
    }

    /** Stores a search and stops those the store dropped for it, as nobody can see them. */
    private set(entry: string, search: ReferenceSearch) {
        this.searches.set(entry, search);

        for (const [other, controller] of this.running) {
            if (this.searches.get(other) === undefined) {
                controller.abort();
                this.running.delete(other);
            }
        }

        this.publish(this.getSnapshot() + 1);
    }
}
