/**
 * A scripted language server for the integration tests, started as a custom command.
 *
 * It answers with what it saw instead of real language features: `test/received` returns the
 * messages it got, and other `test/*` requests make it crash or report progress on demand, so
 * a test decides when something happens.
 */

/** Every message received since the start, oldest first. */
const received = [];

/** Bytes of messages that are not complete yet. */
let buffer = Buffer.alloc(0);

/** Writes one message with its header. */
function send(message) {
    const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...message }));

    process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
    process.stdout.write(body);
}

/** Reports work-done progress for token 1. */
function progress(value) {
    send({ method: "$/progress", params: { token: 1, value } });
}

/** Results of requests by method; anything else is echoed. */
const handlers = {
    initialize: (params) => ({
        capabilities: { hoverProvider: true },
        serverInfo: { name: "fake", version: "1.2.3" },
        initializationOptions: params.initializationOptions ?? null,
    }),
    shutdown: () => null,
    "test/received": () => received,
    "test/environment": () => ({
        cwd: process.cwd(),
        value: process.env.FAKE_VALUE ?? null,
        token: process.env.REDOOR_AGENT_TOKEN ?? null,
    }),
    "test/progress": (params) => {
        progress(params);

        return null;
    },
    "test/crash": () => {
        process.stderr.write("fake server panicked\n");
        process.exit(3);
    },
};

/** Handles one complete message. */
function handle(message) {
    received.push({ method: message.method, params: message.params ?? null });

    if (message.method === "exit") {
        process.exit(0);
    }

    if (message.id === undefined || message.method === undefined) {
        return;
    }

    const handler =
        handlers[message.method] ??
        ((params) => ({ method: message.method, params }));

    send({ id: message.id, result: handler(message.params) });
}

process.stderr.write("fake server started\n");
send({
    method: "window/logMessage",
    params: { type: 3, message: "hello log" },
});

process.stdin.on("data", (data) => {
    buffer = Buffer.concat([buffer, data]);

    for (;;) {
        const headerEnd = buffer.indexOf("\r\n\r\n");

        if (headerEnd < 0) {
            return;
        }

        const header = buffer.subarray(0, headerEnd).toString();
        const length = Number(/content-length: *(\d+)/i.exec(header)?.[1]);
        const end = headerEnd + 4 + length;

        if (buffer.length < end) {
            return;
        }

        const body = buffer.subarray(headerEnd + 4, end).toString();
        buffer = buffer.subarray(end);
        handle(JSON.parse(body));
    }
});
