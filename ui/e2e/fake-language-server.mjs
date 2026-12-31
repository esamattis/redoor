/**
 * A scripted language server for `language-servers.spec.ts`. The real TypeScript server would
 * make the spec depend on its speed and wording, while redoor only passes messages through.
 *
 * The rules are plain text matches:
 * - the word `BROKEN` is reported as a problem
 * - hovering anything names the file and the server's process
 * - `fakeCompletion` is always completed
 * - a save is logged with the last line the server knew by then
 * - a `progress.fifo` in the project makes it index until a test writes to that FIFO; it
 *   finds nothing meanwhile, like a real server
 * - definitions follow a comment such as `// other -> /path/file.ts:3`
 * - references follow comments such as `// other used in /path/file.ts:3-9`, one per file, with
 *   a line or a range of lines; every question is logged, so tests can count them
 */
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Text of every open document by path. */
const documents = new Map();

/** Whether the held indexing is still going on. */
let isIndexing = false;

/** Writes one message with the protocol's length header. */
function send(message) {
    const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...message }));
    process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
    process.stdout.write(body);
}

/** Reports every `BROKEN` in a document. */
function publishDiagnostics(textDocument) {
    const lines = documents.get(fileURLToPath(textDocument.uri)).split("\n");

    const diagnostics = lines.flatMap((text, line) => {
        const character = text.indexOf("BROKEN");

        return character === -1
            ? []
            : [
                  {
                      range: {
                          start: { line, character },
                          end: { line, character: character + 6 },
                      },
                      severity: 1,
                      message: "Fake problem: BROKEN is not allowed",
                  },
              ];
    });

    send({
        method: "textDocument/publishDiagnostics",
        params: {
            uri: textDocument.uri,
            version: textDocument.version,
            diagnostics,
        },
    });
}

/** Reads the asked document and the word at the asked position. */
function wordAt({ textDocument, position }) {
    const text = documents.get(fileURLToPath(textDocument.uri)) ?? "";
    const line = text.split("\n")[position.line] ?? "";

    const word = [...line.matchAll(/\w+/g)].find(
        (match) =>
            match.index <= position.character &&
            position.character <= match.index + match[0].length,
    )?.[0];

    return { text, word };
}

/** Finds every use of a word in a line of a file, or the line's start when it has none. */
function usesInLine(path, word, line) {
    const text = documents.get(path) ?? readFileSync(path, "utf8");
    const found = [...(text.split("\n")[line] ?? "").matchAll(word)];
    const starts = found.length === 0 ? [0] : found.map(({ index }) => index);

    return starts.map((character) => ({
        uri: pathToFileURL(path).href,
        range: {
            start: { line, character },
            end: { line, character: character + word.length },
        },
    }));
}

/** Lists the uses in the lines the comments of the document name for the word at a position. */
function references(params) {
    const { text, word } = wordAt(params);

    send({
        method: "window/logMessage",
        params: { type: 3, message: `references of ${word}` },
    });

    const uses = new RegExp(
        `// ${word} used in (.+):(\\d+)(?:-(\\d+))?$`,
        "gm",
    );

    return [...text.matchAll(uses)].flatMap(([, path, first, last]) =>
        Array.from(
            { length: Number(last ?? first) - Number(first) + 1 },
            (_, index) => usesInLine(path, word, Number(first) - 1 + index),
        ).flat(),
    );
}

/** Finds the target the comments of the document name for the word at a position. */
function definition(params) {
    const { text, word } = wordAt(params);

    const target = new RegExp(`// ${word} -> (.+):(\\d+)$`, "m").exec(text);

    if (target === null) {
        return null;
    }

    const start = { line: Number(target[2]) - 1, character: 0 };

    return {
        uri: pathToFileURL(target[1]).href,
        range: { start, end: start },
    };
}

/** Indexes for as long as nobody writes to the FIFO, whose read only then returns. */
async function index() {
    isIndexing = existsSync("progress.fifo");

    if (!isIndexing) {
        return;
    }

    const token = "fake-indexing";
    send({
        id: "create-progress",
        method: "window/workDoneProgress/create",
        params: { token },
    });
    send({
        method: "$/progress",
        params: {
            token,
            value: {
                kind: "begin",
                title: "Indexing",
                message: "12/340",
                percentage: 3,
            },
        },
    });
    await readFile("progress.fifo");
    isIndexing = false;
    send({
        method: "$/progress",
        params: { token, value: { kind: "end" } },
    });
}

/** Answers one request; everything unknown gets null, which is valid for the used methods. */
function answer(method, params) {
    switch (method) {
        case "initialize":
            return {
                capabilities: {
                    textDocumentSync: 1,
                    hoverProvider: true,
                    definitionProvider: true,
                    referencesProvider: true,
                    completionProvider: { triggerCharacters: ["."] },
                },
                serverInfo: { name: "fake", version: "7.9.9-fake" },
            };
        case "textDocument/hover":
            return isIndexing
                ? null
                : {
                      contents: {
                          kind: "markdown",
                          value: `**Fake hover** in \`${fileURLToPath(params.textDocument.uri).split("/").at(-1)}\``,
                      },
                  };
        case "textDocument/completion":
            return [{ label: "fakeCompletion", kind: 3 }];
        case "textDocument/definition":
            return isIndexing ? null : definition(params);
        case "textDocument/references":
            return isIndexing ? null : references(params);
        default:
            return null;
    }
}

/** Handles one message from the agent. */
function receive({ id, method, params }) {
    if (method === "exit") {
        process.exit(0);
    }

    if (id !== undefined && method !== undefined) {
        send({ id, result: answer(method, params) });

        return;
    }

    if (method === "initialized") {
        void index();
    } else if (method === "textDocument/didOpen") {
        const document = params.textDocument;
        documents.set(fileURLToPath(document.uri), document.text);
        publishDiagnostics(document);
    } else if (method === "textDocument/didChange") {
        // Full sync, so the last change is the whole text.
        documents.set(
            fileURLToPath(params.textDocument.uri),
            params.contentChanges.at(-1).text,
        );
        publishDiagnostics(params.textDocument);
    } else if (method === "textDocument/didSave") {
        const saved = fileURLToPath(params.textDocument.uri);

        send({
            method: "window/logMessage",
            params: {
                type: 3,
                message: `saved ${saved.split("/").at(-1)} ending in ${documents.get(saved).split("\n").at(-1)}`,
            },
        });
    } else if (method === "textDocument/didClose") {
        const closed = fileURLToPath(params.textDocument.uri);
        documents.delete(closed);
        send({
            method: "window/logMessage",
            params: { type: 3, message: `closed ${closed.split("/").at(-1)}` },
        });
    }
}

let buffered = Buffer.alloc(0);

process.stdin.on("data", (chunk) => {
    buffered = Buffer.concat([buffered, chunk]);

    for (;;) {
        const headerEnd = buffered.indexOf("\r\n\r\n");

        if (headerEnd === -1) {
            return;
        }

        const length = Number(
            /Content-Length: (\d+)/i.exec(
                buffered.subarray(0, headerEnd).toString(),
            )[1],
        );

        const end = headerEnd + 4 + length;

        if (buffered.length < end) {
            return;
        }

        const body = buffered.subarray(headerEnd + 4, end).toString();
        buffered = buffered.subarray(end);
        receive(JSON.parse(body));
    }
});

process.stdin.on("end", () => process.exit(0));
process.stderr.write("fake server says hello on stderr\n");
