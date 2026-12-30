import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";

/** Copies a lane's output line by line with its name, so concurrent lanes stay readable. */
export async function forwardLines(
    input: Readable,
    output: Writable,
    lane: string,
): Promise<void> {
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
        output.write(`[${lane}] ${line}\n`);
    }
}
