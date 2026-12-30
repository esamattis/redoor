import { expect, test, vi } from "vitest";

import {
    encodeNdjsonFrames,
    LanguageServerTransport,
    MAX_FRAME_BYTES,
    NdjsonDecoder,
    replaceLoneSurrogates,
} from "#ui/features/language-server/client/transport.ts";
import { FakeSocket } from "../../../helpers/fake-socket.ts";

/** Encodes text the way a server's byte stream carries it. */
function bytes(text: string) {
    return new TextEncoder().encode(text);
}

/** One message per line, as the stream carries them. */
const twoMessages = `{"a":"ä€😀"}
{"b":2}
`;

test("messages survive any split of the byte stream", () => {
    const stream = bytes(twoMessages);

    for (let size = 1; size <= stream.length; size += 1) {
        const decoder = new NdjsonDecoder();
        const messages: string[] = [];

        for (let start = 0; start < stream.length; start += size) {
            messages.push(
                ...decoder.push(stream.subarray(start, start + size)),
            );
        }

        // Frame boundaries mean nothing, also inside a multi-byte character.
        expect(messages).toEqual(['{"a":"ä€😀"}', '{"b":2}']);
    }
});

test("a message without its line end is held back", () => {
    const decoder = new NdjsonDecoder();
    // Half a message must not reach the JSON parser.
    expect(decoder.push(bytes('{"a":'))).toEqual([]);
    expect(
        decoder.push(
            bytes(`1}
`),
        ),
    ).toEqual(['{"a":1}']);
});

test("long messages are cut into frames the server relays and join to the same text", () => {
    // Three-byte characters never align with the frame size, so some are cut in half.
    const message = JSON.stringify({ text: "€".repeat(MAX_FRAME_BYTES) });
    const frames = encodeNdjsonFrames(message);
    const decoder = new NdjsonDecoder();

    expect(frames.length).toBeGreaterThan(2);
    // The server closes the socket on a larger frame.
    expect(frames.every((frame) => frame.length <= MAX_FRAME_BYTES)).toBe(true);
    // Nothing is lost or doubled at the cuts.
    expect(frames.flatMap((frame) => decoder.push(frame))).toEqual([message]);
});

test("nothing is sent before the server is ready or after the end", () => {
    const socket = new FakeSocket();
    const onEnd = vi.fn();

    const transport = new LanguageServerTransport(socket, {
        onReady: () => undefined,
        onActivity: () => undefined,
        onEnd,
    });

    // The server only accepts messages after its ready event.
    expect(() => transport.send("{}")).toThrow();
    socket.event({ type: "ready" });
    transport.send("{}");
    expect(socket.sent).toHaveLength(1);

    socket.event({ type: "stopped", reason: "idle", message: "unused" });
    socket.drop();
    // The final event explains the end; the close that follows it must not hide it.
    expect(onEnd.mock.calls).toEqual([
        [{ type: "stopped", reason: "idle", message: "unused" }],
    ]);
    expect(() => transport.send("{}")).toThrow();
});

test("a close without a final event counts as a lost connection", () => {
    const socket = new FakeSocket();
    const onEnd = vi.fn();

    new LanguageServerTransport(socket, {
        onReady: () => undefined,
        onActivity: () => undefined,
        onEnd,
    });
    socket.drop();
    // Lost means the server may still run, which allows attaching again.
    expect(onEnd).toHaveBeenCalledExactlyOnceWith({ type: "lost" });
});

test("a close for a finished sign-in is told apart from a lost connection", () => {
    const socket = new FakeSocket();
    const onEnd = vi.fn();

    new LanguageServerTransport(socket, {
        onReady: () => undefined,
        onActivity: () => undefined,
        onEnd,
    });
    socket.drop(4401);
    // Reconnecting would only be refused, so the owner must go to the login page.
    expect(onEnd).toHaveBeenCalledExactlyOnceWith({ type: "session_ended" });
});

test("halves of characters are replaced, but not source code that spells one", () => {
    // A document can hold half a character, which rust-analyzer cannot read.
    expect(replaceLoneSurrogates(JSON.stringify("a\ud83db\udfe2"))).toBe(
        '"a\\ufffdb\\ufffd"',
    );
    const intact = JSON.stringify(String.raw`🟢 "\ud83d" \\ud83d
`);
    // The same characters written as an escape in the user's code are ordinary text.
    expect(replaceLoneSurrogates(intact)).toBe(intact);
});
