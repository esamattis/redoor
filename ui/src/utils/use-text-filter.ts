import React from "react";
import { TextFilter } from "#ui/utils/text-filter";

/**
 * Parses the query of a filter field for the list it narrows. The filter follows the query
 * through `useDeferredValue`, because narrowing a long list is slow: typing must not wait for
 * it, and React can drop a list render that a newer keystroke made stale.
 *
 * `source` names what the query belongs to, such as a history entry, when one mounted field
 * shows the queries of several. Another source's query applies at once: it was not typed, and
 * one render of the new source's rows through the old source's filter would hide the wrong
 * ones.
 */
export function useTextFilter(query: string, source?: unknown): TextFilter {
    const latest = React.useMemo(() => ({ query, source }), [query, source]);
    const deferred = React.useDeferredValue(latest);
    const shownQuery = deferred.source === source ? deferred.query : query;

    return React.useMemo(() => TextFilter.parse(shownQuery), [shownQuery]);
}
