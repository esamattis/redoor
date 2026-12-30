import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { $ } from "zx";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Agent } from "#ui/api/api-client.ts";
import {
    ProcessManager,
    TempFileManager,
    startServerAndAgent,
} from "./test-utils";

/** Reserved in query strings and in the archive's name list. */
const ODD_NAME = "a&b +ä.txt";

describe("Selection archive download API", () => {
    const processManager = new ProcessManager();
    const tempFiles = new TempFileManager();
    let testAgent: Agent;
    let repo: string;

    beforeAll(async () => {
        const setup = await startServerAndAgent({
            processManager,
            agentName: "selection-download-agent",
            agentCwd: tempFiles.tempDirectory({ suffix: "-agent-cwd" }),
        });

        testAgent = setup.testAgent;
        repo = tempFiles.tempDirectory({ suffix: "-selection" });
        await mkdir(join(repo, "docs", "nested"), { recursive: true });
        await writeFile(join(repo, "docs", "nested", "deep.txt"), "committed");
        await writeFile(join(repo, ODD_NAME), "committed");
        await writeFile(join(repo, "unselected.txt"), "unselected");
        await symlink(ODD_NAME, join(repo, "link"));
        await $({ cwd: repo })`git init -b main`;
        await $({
            cwd: repo,
        })`git config user.email redoor-tests@example.invalid`;
        await $({ cwd: repo })`git config user.name Redoor Tests`;
        await $({ cwd: repo })`git add .`;
        await $({ cwd: repo })`git commit -m ${"First commit"}`;
        await writeFile(join(repo, "docs", "nested", "deep.txt"), "worktree");
        await writeFile(join(repo, ODD_NAME), "worktree");
    }, 30_000);

    afterAll(async () => {
        await processManager.killAll();
        tempFiles.cleanup();
    });

    /** Requests the named entries of the repository. */
    async function download(names: string[], rev?: string) {
        return fetch(testAgent.getSelectionDownloadUrl(repo, names, rev), {
            headers: testAgent.getAuthHeaders(),
        });
    }

    /** Unpacks a downloaded archive and returns the directory it was unpacked into. */
    async function extract(response: Response) {
        const archive = tempFiles.create(
            Buffer.from(await response.arrayBuffer()),
            { suffix: ".tar.gz" },
        );

        const directory = tempFiles.tempDirectory({ suffix: "-extracted" });
        await $`tar -xzf ${archive} -C ${directory}`;

        return directory;
    }

    it.each([
        ["the working tree", undefined, "worktree"],
        ["a revision", "HEAD", "committed"],
    ])("archives selected entries of %s", async (_label, rev, content) => {
        const response = await download(["docs", ODD_NAME], rev);

        // The selection is one attachment, named apart from the whole directory's archive.
        expect(response.status).toBe(200);
        expect(response.headers.get("content-disposition")).toContain(
            `filename="${basename(repo)}-selection.tar.gz"`,
        );

        const directory = await extract(response);

        // Directories arrive with their contents, read from the requested version.
        expect(
            await readFile(join(directory, "docs/nested/deep.txt"), "utf8"),
        ).toBe(content);
        // Names with reserved characters survive the URL and the archive.
        expect(await readFile(join(directory, ODD_NAME), "utf8")).toBe(content);
        // Entries that were not selected must not leak into the archive.
        expect((await $`ls -A ${directory}`).stdout).not.toContain(
            "unselected.txt",
        );
    });

    it("archives the file a selected symlink points to", async () => {
        const directory = await extract(await download(["link", "docs"]));

        // Matches downloading the symlink alone, which also sends its target's content.
        expect(await readFile(join(directory, "link"), "utf8")).toBe(
            "worktree",
        );
    });

    it("fails before streaming when a selected entry is gone", async () => {
        const removed = join(repo, "removed.txt");
        await writeFile(removed, "soon gone");
        await rm(removed);

        // A real error status keeps the browser from saving a partial archive.
        expect((await download(["docs", "removed.txt"])).status).toBe(404);
        expect((await download(["docs", "removed.txt"], "HEAD")).status).toBe(
            404,
        );
    });

    it("refuses committed symlinks", async () => {
        // Git downloads carry only files and directories, so this cannot succeed silently.
        expect((await download(["docs", "link"], "HEAD")).status).toBe(400);
    });

    it.each([[[".."]], [["docs", ""]], [["."]]])(
        "rejects the entry names %j",
        async (names) => {
            // Names must stay inside the listed directory.
            expect((await download(names)).status).toBe(400);
        },
    );
});
