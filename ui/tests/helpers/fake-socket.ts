import type { LanguageServerEvent } from "#bindings/LanguageServerEvent";
import type { LanguageServerSocket } from "#ui/features/language-server/client/transport.ts";
import { NdjsonDecoder } from "#ui/features/language-server/client/transport.ts";

/** A websocket for unit tests that is driven by hand from the server's side. */
export class FakeSocket extends EventTarget implements LanguageServerSocket {
    binaryType: BinaryType = "blob";
    isClosed = false;
    /** Every message the page sent, already reassembled from its frames. */
    readonly sent: string[] = [];
    private readonly decoder = new NdjsonDecoder();

    /** Records what the page sends. */
    send(data: string | BufferSource | Blob) {
        // Not `instanceof`, because jsdom has a `Uint8Array` other than the encoder's.
        if (ArrayBuffer.isView(data)) {
            this.sent.push(
                ...this.decoder.push(
                    new Uint8Array(
                        data.buffer,
                        data.byteOffset,
                        data.byteLength,
                    ),
                ),
            );
        }
    }

    /** Notes that the page detached. */
    close() {
        this.isClosed = true;
    }

    /** Delivers a lifecycle event. */
    event(event: LanguageServerEvent) {
        this.dispatchEvent(
            new MessageEvent("message", { data: JSON.stringify(event) }),
        );
    }

    /** Delivers one LSP message. */
    message(message: unknown) {
        const text = `${JSON.stringify(message)}
`;

        this.dispatchEvent(
            new MessageEvent("message", {
                // Copied into a buffer of the page's realm, like a browser delivers it.
                data: Uint8Array.from(new TextEncoder().encode(text)).buffer,
            }),
        );
    }

    /** Closes the connection from the server's side, by default without a reason. */
    drop(code = 1006) {
        this.dispatchEvent(Object.assign(new Event("close"), { code }));
    }
}
