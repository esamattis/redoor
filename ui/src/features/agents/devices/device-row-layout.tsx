import type * as React from "react";

/** Gives row buttons a finger-sized height on phones and a denser one in a wide column. */
export const deviceRowButtonClass = "h-10 py-0 @xl:h-9";

/**
 * Arranges a row of the Devices page, so devices, bare approvals and denied agents line up.
 * The name shares its line with the actions. In a phone-narrow column the secondary line gets
 * the full width below them, since it would otherwise wrap into a tall, thin block.
 */
export function DeviceRowLayout(props: {
    /** Names the row for assistive technology. */
    label: string;
    /** The dot or icon in front of the name. */
    status: React.ReactNode;
    name: React.ReactNode;
    meta: React.ReactNode;
    actions: React.ReactNode;
    /** Full-width lines below the row, such as problems. */
    children?: React.ReactNode;
}) {
    return (
        <li
            aria-label={props.label}
            className="px-3 py-2.5 transition-colors hover:bg-tint @xl:px-4 @xl:py-3"
        >
            <div className="relative grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3">
                <div className="flex min-w-0 items-center gap-2.5">
                    <span
                        className="flex w-3 shrink-0 justify-center"
                        aria-hidden="true"
                    >
                        {props.status}
                    </span>
                    {props.name}
                </div>
                {/* Above the link that is stretched over the row. */}
                <div className="z-10 flex min-h-10 items-center gap-1 @xl:row-span-2 @xl:min-h-9">
                    {props.actions}
                </div>
                <div className="col-span-2 pl-5.5 text-xs/5 text-slate-400 @xl:col-span-1">
                    {props.meta}
                </div>
            </div>
            <div className="pl-5.5 empty:hidden">{props.children}</div>
        </li>
    );
}
