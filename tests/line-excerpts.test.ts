import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { ContentGrepEvent } from "#bindings/ContentGrepEvent";
import type { LineExcerptsRequest } from "#bindings/LineExcerptsRequest";
import type { Agent, ApiClient } from "#ui/api/api-client.ts";
import {
    ProcessManager,
    TempFileManager,
    startServerAndAgent,
    waitForValue,
} from "./test-utils";

const AGENT_NAME = "line-excerpts-agent";

describe("line excerpts", () => {
    const processes = new ProcessManager();
    const tempFiles = new TempFileManager();
    let api: ApiClient;
    let agent: Agent;
    let agentPid: number;
    let root: string;

    beforeAll(async () => {
        const started = await startServerAndAgent({
            processManager: processes,
            agentName: AGENT_NAME,
            agentCwd: tempFiles.tempDirectory({ suffix: "-line-excerpts" }),
        });

        api = started.apiClient;
        agent = started.testAgent;
        agentPid = started.agentPid;
        root = tempFiles.tempDirectory({ suffix: "-line-excerpts-root" });

        await fs.writeFile(path.join(root, "a.txt"), "a1\na2\na3\na4\n");
        await fs.writeFile(path.join(root, "b.txt"), "b1\nb2\n");
    }, 30_000);

    afterAll(async () => {
        await processes.killAll();
        tempFiles.cleanup();
    });

    /** Collects every event the client yields for a request. */
    async function read(
        request: LineExcerptsRequest,
    ): Promise<ContentGrepEvent[]> {
        const events: ContentGrepEvent[] = [];

        for await (const batch of agent.streamLineExcerpts(request, {})) {
            events.push(...batch);
        }

        return events;
    }

    it("streams the wanted lines of several files with their context", async () => {
        const events = await read({
            files: [
                { path: path.join(root, "b.txt"), lines: [2] },
                { path: path.join(root, "missing.txt"), lines: [1] },
                { path: path.join(root, "a.txt"), lines: [3, 1, 3] },
            ],
            context: 1,
        });

        // The missing file is left out instead of failing the others.
        expect(
            events.map((event) =>
                event.type === "match"
                    ? {
                          file: path.relative(root, event.entry.path),
                          before: event.entry.before_context.map(
                              (line) => line.line,
                          ),
                          line: [event.entry.line_number, event.entry.line],
                          after: event.entry.after_context.map(
                              (line) => line.line,
                          ),
                      }
                    : event.type,
            ),
        ).toEqual([
            { file: "b.txt", before: ["b1"], line: [2, "b2"], after: [] },
            // Repeated and unsorted lines are answered once, in line order.
            { file: "a.txt", before: [], line: [1, "a1"], after: ["a2"] },
            { file: "a.txt", before: ["a2"], line: [3, "a3"], after: ["a4"] },
            "done",
        ]);
        // Skipped files do not make the answer incomplete.
        expect(events.at(-1)).toMatchObject({
            timed_out: false,
            cancelled: false,
            truncated: false,
            omitted_long_lines: 0,
        });
    });

    it.each<[string, LineExcerptsRequest, RegExp]>([
        ["no files", { files: [], context: 0 }, /at least one file/],
        [
            "a relative path",
            { files: [{ path: "a.txt", lines: [1] }], context: 0 },
            /absolute/,
        ],
        [
            "line 0",
            { files: [{ path: "/a.txt", lines: [0] }], context: 0 },
            /start at 1/,
        ],
        [
            "too many lines over all files",
            {
                files: [
                    {
                        path: "/a.txt",
                        lines: Array.from({ length: 1000 }, (_, i) => i + 1),
                    },
                    { path: "/b.txt", lines: [1] },
                ],
                context: 0,
            },
            /1000 lines/,
        ],
        [
            "too much context",
            { files: [{ path: "/a.txt", lines: [1] }], context: 21 },
            /context/,
        ],
    ])("rejects %s", async (_name, request, message) => {
        // Bad input is an HTTP error before any data, so it never looks like an empty answer.
        await expect(read(request)).rejects.toMatchObject({
            status: 400,
            message: expect.stringMatching(message),
        });
    });

    // Runs last, because it takes the file's agent away.
    it("fails for a disconnected device", async () => {
        await processes.killAndWait(agentPid);
        await waitForValue({
            description: "agent to become disconnected",
            predicate: async () =>
                (await api.listAgents()).find(
                    (candidate) =>
                        candidate.id === agent.id &&
                        candidate.status === "disconnected",
                ),
        });

        await expect(
            read({
                files: [{ path: path.join(root, "a.txt"), lines: [1] }],
                context: 0,
            }),
            // The caller learns that the device is away instead of getting an empty answer.
        ).rejects.toMatchObject({ status: 404 });
        // Bad input is found by the server itself, without asking the device.
        await expect(read({ files: [], context: 0 })).rejects.toMatchObject({
            status: 400,
        });
    });
});
