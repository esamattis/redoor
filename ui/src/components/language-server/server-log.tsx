import * as React from "react";
import { useQuery } from "@tanstack/react-query";

import type { LanguageServerInfo } from "#bindings/LanguageServerInfo";
import type { LanguageServerLogLine } from "#bindings/LanguageServerLogLine";
import type { LanguageServerLogSource } from "#bindings/LanguageServerLogSource";
import type { Agent } from "#ui/api-client";
import { Checkbox } from "#ui/components/checkbox";
import { languageServerNames } from "#ui/language-server/files";
import { languageServerLogsQueryOptions } from "#ui/language-server/queries";
import { cn } from "#ui/utils/cn";
import { getErrorMessage } from "#ui/utils/error";

/** How close to the end, in pixels, still counts as reading the newest lines. */
const BOTTOM_SLACK_PX = 24;

/** Formats log times in the reader's locale, with seconds, since lines come in bursts. */
const timeFormat = new Intl.DateTimeFormat(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
});

/** Tells redoor's own lifecycle lines apart from what the server printed or reported. */
const sourceTones = {
    redoor: "text-sky-300/80",
    stderr: "text-amber-300/80",
    server: "text-slate-400",
} satisfies Record<LanguageServerLogSource, string>;

/** One line, memoized because every poll that adds a line renders the whole log. */
const LogLine = React.memo(function LogLine(props: {
    line: LanguageServerLogLine;
    wrap: boolean;
}) {
    const at = new Date(props.line.at);

    return (
        <div className="flex flex-col gap-x-3 px-2 py-0.5 @xl:flex-row">
            <span className="flex shrink-0 gap-x-3">
                <time dateTime={at.toISOString()} className="text-slate-500">
                    {timeFormat.format(at)}
                </time>
                <span className={cn("w-12", sourceTones[props.line.source])}>
                    {props.line.source}
                </span>
            </span>
            <span
                className={
                    props.wrap
                        ? "min-w-0 whitespace-pre-wrap wrap-break-word"
                        : "whitespace-pre"
                }
            >
                {props.line.text}
            </span>
        </div>
    );
});

/**
 * Shows and follows one server's log. Following stops when the reader scrolls up, so new
 * lines never pull the text away, and goes on once they return to the end or turn it back on.
 */
export function LanguageServerLog(props: {
    agent: Agent;
    server: LanguageServerInfo;
}) {
    const logs = useQuery(
        languageServerLogsQueryOptions(props.agent, props.server.id),
    );

    const [follow, setFollow] = React.useState(true);
    const [wrap, setWrap] = React.useState(true);
    const containerRef = React.useRef<HTMLDivElement>(null);
    const lines = logs.data ?? [];
    const lastSeq = lines.at(-1)?.seq;

    React.useLayoutEffect(() => {
        const container = containerRef.current;

        if (follow && container !== null) {
            container.scrollTop = container.scrollHeight;
        }
    }, [follow, lastSeq, wrap]);

    return (
        <section
            aria-label="Language server log"
            className="mt-6 flex flex-col gap-2"
        >
            <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="min-w-0 font-semibold wrap-break-word text-slate-100">
                    {languageServerNames[props.server.kind]} log
                </h2>
                <div className="flex items-center gap-2">
                    <Checkbox
                        role="checkbox"
                        checked={follow}
                        title="Keep the newest lines in view"
                        className="py-2"
                        onCheckedChange={setFollow}
                    >
                        Follow
                    </Checkbox>
                    <Checkbox
                        role="checkbox"
                        checked={wrap}
                        title={false}
                        className="py-2"
                        onCheckedChange={setWrap}
                    >
                        Wrap lines
                    </Checkbox>
                </div>
            </div>
            {logs.isError ? (
                <p role="alert" className="text-sm text-red-300">
                    {getErrorMessage(logs.error, "The log could not be read")}
                </p>
            ) : null}
            <div
                ref={containerRef}
                role="log"
                aria-label="Log lines"
                aria-live="off"
                tabIndex={0}
                onScroll={(event) => {
                    const container = event.currentTarget;
                    setFollow(
                        container.scrollHeight -
                            container.scrollTop -
                            container.clientHeight <=
                            BOTTOM_SLACK_PX,
                    );
                }}
                className="h-[min(32rem,65vh)] overflow-auto rounded-lg border border-slate-800 bg-surface-code py-1 font-mono text-[11px] leading-4 text-slate-300"
            >
                {lines.length === 0 && !logs.isError ? (
                    <p className="px-3 py-2 text-slate-500">
                        {logs.isPending
                            ? "Loading log..."
                            : "No log lines yet."}
                    </p>
                ) : null}
                {lines.map((line) => (
                    <LogLine key={line.seq} line={line} wrap={wrap} />
                ))}
            </div>
        </section>
    );
}
