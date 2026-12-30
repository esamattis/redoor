/** Formats the complete minute-level age used by modification-time tooltips. */
export function formatModifiedAge(modifiedAt: number, now: number): string {
    const totalMinutes = Math.max(
        0,
        Math.floor((now - modifiedAt * 1000) / 60_000),
    );

    if (totalMinutes === 0) return "less than a minute ago";

    const days = Math.floor(totalMinutes / (24 * 60));
    const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
    const minutes = totalMinutes % 60;

    const parts = [
        days > 0 ? `${days} ${days === 1 ? "day" : "days"}` : null,
        hours > 0 ? `${hours} ${hours === 1 ? "hour" : "hours"}` : null,
        minutes > 0
            ? `${minutes} ${minutes === 1 ? "minute" : "minutes"}`
            : null,
    ].filter((part): part is string => part !== null);

    return `${parts.join(" ")} ago`;
}
