import { Check, Copy } from "lucide-react";

import { useCopyFeedback } from "#ui/components/copyable-code-row.tsx";
import { IconButton } from "#ui/components/icon-button.tsx";
import { cn } from "#ui/utils/cn.ts";

/**
 * Shows a key fingerprint for comparing by eye. It wraps instead of scrolling, because a
 * fingerprint is only worth comparing when all of it is visible.
 */
export function KeyFingerprint(props: {
    value: string;
    /** Names the fingerprint for assistive technology, such as "Fingerprint of laptop". */
    label: string;
    className?: string;
}) {
    const { isCopied, copy } = useCopyFeedback(props.value);

    return (
        <span
            className={cn(
                "flex min-w-0 items-center gap-1 text-xs",
                props.className,
            )}
        >
            <code
                aria-label={props.label}
                className="min-w-0 break-all font-mono tracking-tight text-slate-200"
            >
                {props.value}
            </code>
            <IconButton
                type="button"
                label={isCopied ? "Copied!" : "Copy fingerprint"}
                variant="ghost"
                size="lg"
                tooltipClassName="-my-1 shrink-0"
                onClick={() => {
                    void copy();
                }}
                className={cn(isCopied && "text-emerald-300")}
            >
                {isCopied ? (
                    <Check className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                )}
            </IconButton>
        </span>
    );
}
