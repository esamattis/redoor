import { constants } from "node:fs";
import { access, mkdir, open, writeFile, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { $ } from "zx";
import {
    afterAll,
    beforeAll,
    describe,
    expect,
    it,
    onTestFinished,
} from "vitest";
import type { Agent } from "#ui/api/api-client.ts";
import type { ErrorResponse } from "#bindings/ErrorResponse";
import type { GitContextResponse } from "#bindings/GitContextResponse";
import type { GitDiffResponse } from "#bindings/GitDiffResponse";
import type { GitFileDiff } from "#bindings/GitFileDiff";
import type { GitDiffMode } from "#bindings/GitDiffMode";
import type { GitStatusResponse } from "#bindings/GitStatusResponse";
import {
    ProcessManager,
    TempFileManager,
    startServerAndAgent,
} from "./test-utils";

const AGENT_NAME = "git-rest-test-agent";

describe("Git browser REST API", () => {
    const processManager = new ProcessManager();
    const tempFiles = new TempFileManager();
    let serverPort: number;
    let testAgent: Agent;

    beforeAll(async () => {
        const setup = await startServerAndAgent({
            processManager,
            agentName: AGENT_NAME,
            agentCwd: tempFiles.tempDirectory({ suffix: "-agent-cwd" }),
        });

        serverPort = setup.serverPort;
        testAgent = setup.testAgent;
    }, 30_000);

    afterAll(async () => {
        await processManager.killAll();
        tempFiles.cleanup();
    });

    /** Calls a Git endpoint directly so backend coverage does not add UI API-client surface. */
    async function gitRequest<ResponseBody>(
        domain: "context" | "status" | "diff",
        path: string,
        query = "",
    ): Promise<ResponseBody> {
        const encodedPath = path
            .split("/")
            .map((part) => encodeURIComponent(part))
            .join("/");

        const response = await fetch(
            `http://127.0.0.1:${serverPort}/api/v1/agents/${encodeURIComponent(testAgent.id)}/git/${domain}${encodedPath}${query}`,
            { headers: testAgent.getAuthHeaders() },
        );

        const body: ResponseBody & Partial<ErrorResponse> =
            await response.json();

        if (!response.ok) {
            throw new Error(`${response.status}: ${String(body.error)}`);
        }

        return body;
    }

    /** Fetches typed context while keeping production API-client changes out of backend scope. */
    async function gitContext(path: string): Promise<GitContextResponse> {
        return gitRequest<GitContextResponse>("context", path);
    }

    /** Fetches typed status while keeping production API-client changes out of backend scope. */
    async function gitStatus(path: string): Promise<GitStatusResponse> {
        return gitRequest<GitStatusResponse>("status", path);
    }

    /** Posts ordered files through the production client to cover the body-based diff API. */
    async function gitDiffFiles(
        files: string[],
        mode: GitDiffMode = "full",
    ): Promise<GitDiffResponse> {
        return testAgent.gitDiff(files, mode);
    }

    /** Keeps single-file assertions concise while the API remains batch-oriented. */
    async function gitDiff(path: string, query = ""): Promise<GitFileDiff> {
        const response = await gitDiffFiles(
            [path],
            query === "?mode=staged" ? "staged" : "full",
        );

        const diff = response.diffs[0];

        if (diff === undefined) {
            throw new Error("Git diff response omitted the requested file");
        }

        return diff;
    }

    /** Initializes deterministic local identity without relying on the host Git configuration. */
    async function initRepository(repo: string): Promise<void> {
        await $({ cwd: repo })`git init`;
        await $({
            cwd: repo,
        })`git config user.email redoor-tests@example.invalid`;
        await $({ cwd: repo })`git config user.name Redoor Tests`;
    }

    it("discovers and classifies tracked, untracked, ignored, and deleted paths", async () => {
        const repo = tempFiles.tempDirectory({ suffix: "-git-context" });
        await initRepository(repo);
        const tracked = join(repo, "tracked.txt");
        const untracked = join(repo, "untracked.txt");
        const ignored = join(repo, "ignored.log");
        await writeFile(tracked, "tracked\n");
        await writeFile(untracked, "untracked\n");
        await writeFile(ignored, "ignored\n");
        await writeFile(join(repo, ".gitignore"), "*.log\n");
        await $({ cwd: repo })`git add tracked.txt .gitignore`;
        await $({ cwd: repo })`git commit -m initial`;

        const trackedContext = await gitContext(tracked);
        // Repository roots let browser navigation retain context across nested paths.
        expect(trackedContext).toMatchObject({
            status: "inside_worktree",
            repository_root: repo,
        });
        // HEAD is reported with the context so every Git page can name the branch.
        expect(trackedContext).toMatchObject({
            // `git init` names the branch from the user's config, so ask Git for it.
            branch_name: (
                await $({ cwd: repo })`git symbolic-ref --short HEAD`
            ).stdout.trim(),
            head_commit_id: (
                await $({ cwd: repo })`git rev-parse HEAD`
            ).stdout.trim(),
        });
        // Clean index membership must still classify a file as tracked.
        expect(trackedContext).toMatchObject({ tracking_state: "tracked" });
        // Without a remote HEAD or a fetched upstream there is no main line to compare with.
        expect(trackedContext).toMatchObject({ default_remote_branch: null });
        // Status/exclude traversal distinguishes ordinary untracked content.
        expect(await gitContext(untracked)).toMatchObject({
            tracking_state: "untracked",
        });
        // Direct ignored-file inspection remains available even though status omits it.
        expect(await gitContext(ignored)).toMatchObject({
            tracking_state: "ignored",
        });
        const ignoredDiff = await gitDiff(ignored);
        // Ignored files have an explicit result instead of exposing their worktree content.
        expect(ignoredDiff.result.type).toBe("ignored");
        const untrackedDiff = await gitDiff(untracked);
        // Full-mode untracked files compare an empty source with their worktree content.
        expect(untrackedDiff.result).toMatchObject({
            type: "text",
            unified_diff: expect.stringContaining("+untracked"),
        });
        await $({ cwd: repo })`git add --intent-to-add untracked.txt`;
        // An intent-to-add index entry has no content yet, so the file still counts as
        // untracked although the index names it.
        expect(await gitContext(untracked)).toMatchObject({
            tracking_state: "untracked",
        });

        await rm(tracked);
        const deletedContext = await gitContext(tracked);
        // Discovery from the nearest existing parent keeps deleted tracked links useful.
        expect(deletedContext).toMatchObject({ tracking_state: "deleted" });
        await $({ cwd: repo })`git add tracked.txt`;
        const stagedDeletedContext = await gitContext(tracked);
        // A deletion remains deleted after it moves from the worktree side to the index side.
        expect(stagedDeletedContext).toMatchObject({
            tracking_state: "deleted",
        });
        const stagedDeletedDiff = await gitDiff(tracked, "?mode=staged");
        // Staged deletion compares the HEAD blob with a missing index entry.
        expect(stagedDeletedDiff.result).toMatchObject({
            type: "text",
            unified_diff: expect.stringContaining("-tracked"),
        });

        const outside = tempFiles.create("outside\n", { suffix: ".txt" });
        const outsideContext = await gitContext(outside);
        // Outside paths are a normal availability result rather than an API error.
        expect(outsideContext).toEqual({ status: "outside_worktree" });
    });

    it("names the remote-tracking default branch rather than local main", async () => {
        const upstream = tempFiles.tempDirectory({ suffix: "-git-upstream" });
        await initRepository(upstream);
        await $({ cwd: upstream })`git symbolic-ref HEAD refs/heads/main`;
        await writeFile(join(upstream, "file.txt"), "upstream\n");
        await $({ cwd: upstream })`git add file.txt`;
        await $({ cwd: upstream })`git commit -m upstream`;

        const upstreamTip = (
            await $({ cwd: upstream })`git rev-parse HEAD`
        ).stdout.trim();

        const clone = tempFiles.tempDirectory({ suffix: "-git-clone" });
        await rm(clone, { recursive: true });
        await $`git clone ${upstream} ${clone}`;
        await $({
            cwd: clone,
        })`git config user.email redoor-tests@example.invalid`;
        await $({ cwd: clone })`git config user.name Redoor Tests`;
        // Local main moves ahead with an unpushed commit.
        await $({ cwd: clone })`git commit --allow-empty -m unpushed`;
        const before = Math.floor(Date.now() / 1000) - 60;

        const context = await gitContext(clone);

        // The comparison target is origin/main as fetched, not local main, which is ahead.
        expect(context).toMatchObject({
            status: "inside_worktree",
            default_remote_branch: {
                full_name: "refs/remotes/origin/main",
                commit_id: upstreamTip,
            },
        });

        // The clone dates the remote branch, so the view can say how fresh it is.
        const fetchedAt =
            context.status === "inside_worktree"
                ? context.default_remote_branch?.fetched_at
                : null;

        expect(fetchedAt).toBeGreaterThanOrEqual(before);
    });

    it("supports linked worktrees and does not execute configured external diff commands", async () => {
        const repo = tempFiles.tempDirectory({ suffix: "-git-linked-main" });
        await initRepository(repo);
        const file = join(repo, "file.txt");
        await writeFile(file, "base\n");
        await $({ cwd: repo })`git add file.txt`;
        await $({ cwd: repo })`git commit -m initial`;
        const linked = tempFiles.tempDirectory({ suffix: "-git-linked" });
        await rm(linked, { recursive: true });
        await $({ cwd: repo })`git worktree add ${linked}`;
        const linkedFile = join(linked, "file.txt");

        const linkedContext = await gitContext(linkedFile);
        // A `.git` indirection file must discover the linked worktree as its own browser root.
        expect(linkedContext).toMatchObject({ repository_root: linked });
        // Linked worktree files retain ordinary tracked classification.
        expect(linkedContext).toMatchObject({ tracking_state: "tracked" });

        const marker = join(repo, "external-diff-ran");
        await writeFile(
            join(linked, ".gitattributes"),
            "*.txt diff=redoor-test\n",
        );
        await $({
            cwd: linked,
        })`git config diff.redoor-test.command ${`touch ${marker}`}`;
        await writeFile(linkedFile, "changed\n");
        const response = await gitDiff(linkedFile);
        // Internal bounded formatting still returns the expected changed line.
        expect(response.result).toMatchObject({
            type: "text",
            unified_diff: expect.stringContaining("+changed"),
        });
        // The absent marker proves repository-configured external diff was never executed.
        await expect(access(marker)).rejects.toThrow();

        await writeFile(join(linked, ".gitattributes"), "*.txt -diff\n");
        const binaryByAttribute = await gitDiff(linkedFile);
        // Git's built-in binary attribute is honored without running an external driver.
        expect(binaryByAttribute.result.type).toBe("binary");

        await writeFile(
            join(linked, ".gitattributes"),
            "*.txt diff=redoor-test\n",
        );

        const outsideTarget = tempFiles.create("outside worktree\n", {
            suffix: ".txt",
        });

        await rm(linkedFile);
        await symlink(outsideTarget, linkedFile);
        const symlinkDiff = await gitDiff(linkedFile);
        // Full diffs never follow a worktree symlink into content outside the repository.
        expect(symlinkDiff.result.type).toBe("unsupported_entry");
    });

    it("counts status lines only for files with a text diff", async () => {
        const repo = tempFiles.tempDirectory({ suffix: "-git-status-lines" });
        await initRepository(repo);
        await writeFile(join(repo, "gone.txt"), "one\ntwo\nthree\n");
        await writeFile(join(repo, "data.bin"), Buffer.from([0, 1, 2]));
        await mkdir(join(repo, "folder"));
        await writeFile(join(repo, "folder", "child.txt"), "child\n");
        await $({ cwd: repo })`git add .`;
        await $({ cwd: repo })`git commit -m initial`;
        await rm(join(repo, "gone.txt"));
        await writeFile(join(repo, "data.bin"), Buffer.from([0, 3, 4]));
        await rm(join(repo, "folder"), { recursive: true });
        await writeFile(join(repo, "folder"), "now a file\n");

        const status = await gitStatus(repo);

        const byPath = new Map(
            status.entries.map((entry) => [
                entry.repository_relative_path,
                entry.line_changes,
            ]),
        );

        // A deleted file removes every line it had at HEAD.
        expect(byPath.get("gone.txt")).toEqual({ added: 0, removed: 3 });
        // Binary files have no lines to count, matching their binary diff.
        expect(byPath.get("data.bin")).toBeNull();
        // A directory replaced by a file leaves its child deleted; reading the child through
        // the file must not fail the whole status.
        expect(byPath.get("folder/child.txt")).toEqual({ added: 0, removed: 1 });
        // The file now at the directory's path is untracked, so it counts as wholly added
        // like its diff shows, not as a change from the directory HEAD holds there.
        expect(byPath.get("folder")).toEqual({ added: 1, removed: 0 });
    });

    it("returns filtered deterministic status and separates full from staged diffs", async () => {
        const repo = tempFiles.tempDirectory({ suffix: "-git-status" });
        const nested = join(repo, "nested");
        await mkdir(nested);
        await initRepository(repo);
        const file = join(nested, "file with ünicode.txt");
        await writeFile(file, "base\n");
        await writeFile(join(repo, "root.txt"), "root\n");
        await $({ cwd: repo })`git add .`;
        await $({ cwd: repo })`git commit -m initial`;
        await writeFile(file, "staged\n");
        await $({ cwd: repo })`git add nested`;
        await writeFile(file, "worktree\n");
        await writeFile(join(nested, "new.txt"), "new\n");
        await writeFile(join(repo, "root.txt"), "changed root\n");
        await mkdir(join(repo, "nested-old"));
        await writeFile(join(repo, "nested-old", "sibling.txt"), "new");

        const nestedStatus = await gitStatus(nested);
        const entries = nestedStatus.entries;
        // The walk is scoped to the directory, so neither changed siblings at the repository root
        // nor a sibling directory sharing the name as a prefix leak into it.
        expect(entries.map((entry) => entry.repository_relative_path)).toEqual([
            "nested/file with ünicode.txt",
            "nested/new.txt",
        ]);
        // One path can simultaneously expose staged and unstaged modifications.
        expect(entries[0]).toMatchObject({
            index_state: "modified",
            worktree_state: "modified",
        });
        // Individual untracked files are explicit rather than collapsed directories.
        expect(entries[1]).toMatchObject({ worktree_state: "added" });
        // Line counts compare HEAD with the worktree, as the full diff does, so the staged
        // middle version of the file is not counted on its own.
        expect(entries[0]?.line_changes).toEqual({ added: 1, removed: 1 });
        // An untracked file counts every line as added.
        expect(entries[1]?.line_changes).toEqual({ added: 1, removed: 0 });

        const full = await gitDiff(file);
        const staged = await gitDiff(file, "?mode=staged");

        if (full.result.type !== "text" || staged.result.type !== "text") {
            throw new Error("modified text files should produce text diffs");
        }

        const fullPatch = full.result.unified_diff;
        const stagedPatch = staged.result.unified_diff;
        // Full mode compares HEAD directly with current worktree content.
        expect(fullPatch).toContain("+worktree");
        // Staged mode stops at the index and excludes later worktree edits.
        expect(stagedPatch).toContain("+staged");
        expect(stagedPatch).not.toContain("worktree");
        // Git-compatible labels retain Unicode and spaces without invoking external diff tools.
        expect(fullPatch).toContain("+++ b/nested/file with ünicode.txt");

        const ordered = await gitDiffFiles([join(nested, "new.txt"), file]);
        // Batch responses must preserve caller order so UI status rows and patches stay aligned.
        expect(ordered.diffs.map((diff) => diff.path)).toEqual([
            join(nested, "new.txt"),
            file,
        ]);
        // Untracked entries in a batch are rendered as pure additions rather than status messages.
        expect(ordered.diffs[0]?.result).toMatchObject({
            type: "text",
            unified_diff: expect.stringContaining("+new"),
        });
    });

    it("deduplicates ordered paths and rejects excessive distinct-file batches", async () => {
        const repo = tempFiles.tempDirectory({ suffix: "-git-batch-count" });
        await initRepository(repo);
        const first = join(repo, "first.txt");
        const second = join(repo, "second.txt");
        await writeFile(first, "first");
        await writeFile(second, "second");

        const response = await gitDiffFiles([
            ...Array.from({ length: 200 }, () => second),
            first,
            second,
        ]);

        // Repeated paths cannot amplify work, and the first occurrence determines order.
        expect(response.diffs.map((diff) => diff.path)).toEqual([second, first]);
        // Distinct-file rejection happens before invalid or missing paths reach repository reads.
        await expect(gitDiffFiles(Array.from({ length: 129 }, (_, index) =>
            join(repo, `missing-${index}.txt`),
        ))).rejects.toThrow(/at most 128 distinct files/);
    });

    it("caps aggregate patch text while retaining per-file results", async () => {
        const repo = tempFiles.tempDirectory({ suffix: "-git-batch-bytes" });
        await initRepository(repo);
        const files = Array.from({ length: 5 }, (_, index) => join(repo, `large-${index}.txt`));
        const content = "a".repeat(1792 * 1024);
        await Promise.all(files.map((path) => writeFile(path, content)));
        const small = join(repo, "small.txt");
        await writeFile(small, "small addition");
        const response = await gitDiffFiles([...files, small]);
        // Batches keep one result for every distinct path even when a patch does not fit.
        expect(response.diffs.map((diff) => diff.result.type)).toEqual([
            "text", "text", "text", "text", "too_large", "text",
        ]);

        const bytes = response.diffs.reduce((total, diff) => total + (
            diff.result.type === "text" ? Buffer.byteLength(diff.result.unified_diff) : 0
        ), 0);

        // The shared budget bounds the complete retained response, beyond the per-file ceiling.
        expect(bytes).toBeLessThanOrEqual(8 * 1024 * 1024);
        // Large patches really fill the batch; this is not merely a per-file rejection test.
        expect(bytes).toBeGreaterThan(7 * 1024 * 1024);
    });

    it("sends small files whole and large files with default context", async () => {
        const repo = tempFiles.tempDirectory({ suffix: "-git-full-context" });
        await initRepository(repo);
        const small = join(repo, "small.txt");
        const large = join(repo, "large.txt");

        /** Numbered lines with one of them edited, so context sizes are predictable. */
        const numbered = (count: number, changed: number | null) =>
            Array.from({ length: count }, (_, index) =>
                index + 1 === changed
                    ? `changed ${index + 1}\n`
                    : `line ${index + 1}\n`,
            ).join("");

        await writeFile(small, numbered(50, null));
        // Large enough that the whole patch exceeds the full-context cap.
        await writeFile(large, numbered(40_000, null));
        await $({ cwd: repo })`git add .`;
        await $({ cwd: repo })`git commit -m initial`;
        await writeFile(small, numbered(50, 25));
        await writeFile(large, numbered(40_000, 20_000));

        const response = await gitDiffFiles([small, large]);
        const [smallDiff, largeDiff] = response.diffs.map((diff) => diff.result);

        // A small file carries every unchanged line, so the UI can expand context locally.
        expect(smallDiff).toMatchObject({
            type: "text",
            full_context: true,
            unified_diff: expect.stringContaining("@@ -1,50 +1,50 @@"),
        });
        // Lines far from the change are part of the whole-file patch.
        expect(smallDiff).toMatchObject({
            unified_diff: expect.stringContaining(" line 1\n"),
        });
        // A large file still shows its change, with the context `git diff` would show.
        expect(largeDiff).toMatchObject({
            type: "text",
            full_context: false,
            unified_diff: expect.stringContaining("@@ -19997,7 +19997,7 @@"),
        });
        // The UI must not offer expansion for lines the patch left out.
        expect(largeDiff).not.toMatchObject({
            unified_diff: expect.stringContaining(" line 1\n"),
        });
    });

    it("handles unborn and detached HEAD plus bounded diff outcomes", async () => {
        const repo = tempFiles.tempDirectory({ suffix: "-git-edge" });
        await initRepository(repo);
        const added = join(repo, "added.txt");
        await writeFile(added, "added\n");
        await $({ cwd: repo })`git add added.txt`;

        const unbornStatus = await gitStatus(repo);
        // Unborn repositories report their intended branch without requiring a commit object.
        expect(unbornStatus.branch_name).toBeTruthy();
        const unbornDiff = await gitDiff(added, "?mode=staged");
        // An empty HEAD tree makes staged additions render as ordinary additions.
        expect(unbornDiff.result).toMatchObject({
            type: "text",
            unified_diff: expect.stringContaining("+added"),
        });

        await $({ cwd: repo })`git commit -m initial`;
        await $({ cwd: repo })`git checkout --detach`;
        const detachedStatus = await gitStatus(repo);
        // Detached context exposes an object ID instead of inventing a branch label.
        expect(detachedStatus.branch_name).toBeNull();
        expect(detachedStatus.detached_head_id).toMatch(/^[0-9a-f]{40}$/);

        const binary = join(repo, "binary.dat");
        await writeFile(binary, Buffer.from([0, 1, 2]));
        await $({ cwd: repo })`git add binary.dat`;
        const binaryDiff = await gitDiff(binary, "?mode=staged");
        // Binary classification prevents an empty textual patch from hiding changed bytes.
        expect(binaryDiff.result.type).toBe("binary");

        const oversized = join(repo, "oversized.txt");
        await writeFile(oversized, "x".repeat(2 * 1024 * 1024 + 1));
        await $({ cwd: repo })`git add oversized.txt`;
        const oversizedDiff = await gitDiff(oversized, "?mode=staged");
        // Object headers enforce the input bound before a large blob is decompressed.
        expect(oversizedDiff.result.type).toBe("too_large");
    });

    it("rejects invalid modes and bare repository status", async () => {
        const repo = tempFiles.tempDirectory({ suffix: "-git-invalid" });
        await initRepository(repo);

        const invalidModeResponse = await fetch(
            `http://127.0.0.1:${serverPort}/api/v1/agents/${encodeURIComponent(testAgent.id)}/git/diff`,
            {
                method: "POST",
                headers: {
                    ...testAgent.getAuthHeaders(),
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    files: [join(repo, "file.txt")],
                    mode: "unknown",
                }),
            },
        );

        // Axum rejects values outside the generated mode enum before dispatching an agent command.
        expect(invalidModeResponse.status).toBe(422);

        const bare = tempFiles.tempDirectory({ suffix: "-git-bare" });
        // Reinitialize the empty fixture as bare to exercise worktree rejection.
        await $({ cwd: bare })`git init --bare`;
        await expect(gitStatus(bare)).rejects.toThrow(/non-bare Git worktree/i);
    });

    it("reports conflicts, non-UTF-8 omissions, and deterministic truncation while control stays responsive", async () => {
        const repo = tempFiles.tempDirectory({ suffix: "-git-bounded" });
        await initRepository(repo);
        const conflict = join(repo, "conflict.txt");
        await writeFile(conflict, "base\n");
        await $({ cwd: repo })`git add conflict.txt`;
        await $({ cwd: repo })`git commit -m initial`;
        await $({ cwd: repo })`git checkout -b other`;
        await writeFile(conflict, "other\n");
        await $({ cwd: repo })`git commit -am other`;
        await $({ cwd: repo })`git checkout -`;
        await writeFile(conflict, "main\n");
        await $({ cwd: repo })`git commit -am main`;
        await expect($({ cwd: repo })`git merge other`).rejects.toBeInstanceOf(
            Error,
        );

        const conflictStatus = await gitStatus(repo);

        const conflictEntry = conflictStatus.entries.find(
            (entry) => entry.repository_relative_path === "conflict.txt",
        );

        // Unmerged index stages become an explicit conflict marker for grouping in clients.
        expect(conflictEntry?.conflict_state).toBe("conflicted");
        const conflictDiff = await gitDiff(conflict, "?mode=staged");
        // A multi-stage index has no unambiguous staged text source.
        expect(conflictDiff.result.type).toBe("unsupported_entry");
        await $({ cwd: repo })`git merge --abort`;

        const many = join(repo, "many");
        await mkdir(many);

        if (process.platform === "linux") {
            const invalidUtf8Path = Buffer.concat([
                Buffer.from(`${many}/invalid-`),
                Buffer.from([0xff]),
            ]);

            await writeFile(invalidUtf8Path, "not utf8\n");
        }

        await Promise.all(
            Array.from({ length: 5001 }, (_, index) =>
                writeFile(
                    join(many, `entry-${String(index).padStart(4, "0")}`),
                    "x",
                ),
            ),
        );
        // A status walk over these files takes only tens of milliseconds, so racing it against an
        // echo depends on machine load. Instead the repository's exclude file becomes a FIFO:
        // the status blocks opening it until this test opens the write end, which keeps the walk
        // running on the agent for exactly as long as the test needs.
        const excludeGate = join(repo, ".git", "info", "exclude");
        await rm(excludeGate, { force: true });
        await $`mkfifo ${excludeGate}`;

        const statusPromise = gitStatus(many);
        let statusSettled = false;
        void statusPromise.then(
            () => (statusSettled = true),
            () => (statusSettled = true),
        );

        // Opening the write end blocks until the agent opens the read end, so once it resolves the
        // status is in flight on the agent and cannot finish until the gate is closed.
        const gate = await Promise.race([
            open(excludeGate, constants.O_WRONLY),
            statusPromise.then(() => {
                throw new Error("Git status finished without reading the gated exclude file");
            }),
        ]);

        onTestFinished(() => gate.close());

        const echo = await testAgent.echo("control-lane");

        // The control command completed while the large status walk was still held on the agent.
        expect(statusSettled).toBe(false);

        // Closing the only writer gives the agent an empty exclude file and lets the walk finish.
        await gate.close();

        const boundedStatus = await statusPromise;

        // The status response never exceeds its named authoritative entry limit.
        expect(boundedStatus.entries).toHaveLength(5000);
        // Additional matching entries are represented explicitly rather than silently dropped.
        expect(boundedStatus.truncated).toBe(true);

        if (process.platform === "linux") {
            // Invalid UTF-8 paths are counted instead of being linked through lossy conversion.
            expect(
                Number(boundedStatus.omitted_non_utf8_entries),
            ).toBeGreaterThan(0);
        }

        // The echoed payload also confirms the concurrent command was routed successfully.
        expect(echo.message).toBe("control-lane");

        const paths = boundedStatus.entries.map((entry) =>
            String(entry.repository_relative_path),
        );

        // BTree ordering makes truncation stable across filesystem enumeration order.
        expect(paths).toEqual([...paths].sort());

        // A second walk would block on the FIFO gate again, so it goes back to a missing file.
        await rm(excludeGate, { force: true });

        const allStatus = await testAgent.gitStatus(many, { all: true });

        // Opting into all entries lifts the default limit so every changed file is listed.
        expect(allStatus.truncated).toBe(false);
        // All 5,001 created files are there, beyond the default limit of 5,000.
        expect(
            allStatus.entries.filter((entry) =>
                String(entry.repository_relative_path).startsWith(
                    "many/entry-",
                ),
            ),
        ).toHaveLength(5001);
    });
});
