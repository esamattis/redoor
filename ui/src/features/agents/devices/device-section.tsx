import * as React from "react";

import { cn } from "#ui/utils/cn.ts";

/**
 * One titled group of the Devices page with its count. An empty group renders nothing, so
 * the page only shows the sections there is something to say about.
 */
export function DeviceSection(props: {
    title: string;
    count: number;
    /** Warm headings mark the groups that wait for the user. */
    tone?: "default" | "attention";
    description?: React.ReactNode;
    children: React.ReactNode;
}) {
    const headingId = React.useId();

    if (props.count === 0) {
        return null;
    }

    return (
        <section aria-labelledby={headingId} className="mt-6">
            <div className="mb-2 flex items-baseline gap-2">
                <h2
                    id={headingId}
                    className={cn(
                        "text-sm font-semibold",
                        props.tone === "attention"
                            ? "text-amber-300"
                            : "text-slate-300",
                    )}
                >
                    {props.title}
                </h2>
                {/* Outside the heading, so the section's name does not change with it. */}
                <span className="text-xs tabular-nums text-slate-500">
                    {props.count}
                </span>
            </div>
            {props.description ? (
                <p className="mb-3 max-w-3xl text-sm text-slate-400">
                    {props.description}
                </p>
            ) : null}
            <ul
                aria-labelledby={headingId}
                className="divide-y divide-slate-800 overflow-hidden rounded-lg border border-slate-800 bg-surface"
            >
                {props.children}
            </ul>
        </section>
    );
}
