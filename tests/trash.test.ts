import {
    afterAll,
    beforeAll,
    describe,
    expect,
    it,
    onTestFinished,
} from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import type { Agent } from "#ui/api/api-client.ts";
import {
    ProcessManager,
    TempFileManager,
    startServerAndAgent,
    waitForValue,
} from "./test-utils";

const AGENT_NAME = "trash-test-agent";

const AGENT_LOG_PATH = path.join(
    import.meta.dirname,
    "../log",
    `${AGENT_NAME}.log`,
);

describe.skipIf(process.platform !== "linux")("Trash API", () => {
    const processManager = new ProcessManager();
    const tempFiles = new TempFileManager();
    let testAgent: Agent;
    let root: string;
    let trashRoot: string;

    beforeAll(async () => {
        root = tempFiles.tempDirectory({ suffix: "-trash-suite" });
        trashRoot = path.join(root, "trash-root");

        const setup = await startServerAndAgent({
            processManager,
            agentName: AGENT_NAME,
            agentCwd: root,
            agentEnv: { REDOOR_AGENT_TRASH_DIRECTORY: trashRoot },
        });

        testAgent = setup.testAgent;
    }, 30_000);

    afterAll(async () => {
        await processManager.killAll();
        tempFiles.cleanup();
    });

    it("moves files, populated directories, and symlinks without changing inode identity", async () => {
        await testAgent.updateLoggingLevel("debug");
        onTestFinished(async () => {
            await testAgent.updateLoggingLevel("info");
        });
        const file = path.join(root, "inode-file.txt");
        const directory = path.join(root, "populated-directory");
        const symlink = path.join(root, "source-link");
        await fs.writeFile(file, "file contents");
        await fs.mkdir(directory);
        await fs.writeFile(path.join(directory, "child.txt"), "child contents");
        await fs.symlink(file, symlink);
        const before = await fs.lstat(file);

        const response = await testAgent.deleteFile(file, { trash: true });
        await testAgent.deleteFile(directory, { trash: true });
        await testAgent.deleteFile(symlink, { trash: true });
        const listing = await testAgent.listTrash();
        const items = listing.locations.flatMap((location) => location.items);
        const fileItem = items.find((item) => item.original_path === file);

        const symlinkItem = items.find(
            (item) => item.original_path === symlink,
        );

        // The unchanged response model keeps permanent and trash deletion API-compatible.
        expect(response.path).toBe(file);
        // Listing all entry types proves trash uses a metadata move rather than file-only copying.
        expect(items.map((item) => item.original_path)).toEqual(
            expect.arrayContaining([file, directory, symlink]),
        );
        expect(fileItem).toBeDefined();

        if (!fileItem) {
            throw new Error("Trashed file was not listed");
        }

        if (!symlinkItem) {
            throw new Error("Trashed symlink was not listed");
        }

        const payload = path.join(trashRoot, "files", fileItem.name);
        // Device and inode continuity prove publication used rename semantics.
        expect((await fs.lstat(payload)).dev).toBe(before.dev);
        expect((await fs.lstat(payload)).ino).toBe(before.ino);
        // The regular file payload remains readable after its metadata-only move.
        await expect(fs.readFile(payload, "utf8")).resolves.toBe(
            "file contents",
        );
        // Symlink metadata proves trash moved the link itself instead of following its target.
        expect(
            (
                await fs.lstat(path.join(trashRoot, "files", symlinkItem.name))
            ).isSymbolicLink(),
        ).toBe(true);

        const logs = await waitForValue({
            predicate: async () => {
                const contents = await fs.readFile(AGENT_LOG_PATH, "utf8");

                return contents.includes(
                    `Trash operation completed: path=${symlink}`,
                )
                    ? contents
                    : undefined;
            },
            description: "detailed trash debug lifecycle",
        });

        // Request logging provides the original operator-selected path before normalization.
        expect(logs).toContain(`Trash operation requested: path=${file}`);
        // Provider selection identifies the exact trash root chosen for diagnosis.
        expect(logs).toContain(
            `Trash location selected: source=${file}, location_id=`,
        );
        // Metadata publication records both provider artifacts before the filesystem rename.
        expect(logs).toContain(`Trash metadata published: source=${file}`);
        // The selected operation must remain a rename with no hidden copy/delete fallback.
        expect(logs).toContain(
            `Trash payload rename started: source=${file}, payload=`,
        );
        expect(logs).toContain("copy_fallback=false");
        // Payload movement confirms which stage completed the filesystem mutation.
        expect(logs).toContain(`Trash payload moved: source=${file}`);
        // Completion logging closes the shared operation lifecycle after provider success.
        expect(logs).toContain(`Trash operation completed: path=${file}`);
    });

    it("uses collision-safe names for duplicate basenames and concurrent requests", async () => {
        const firstDirectory = path.join(root, "duplicate-a");
        const secondDirectory = path.join(root, "duplicate-b");
        await fs.mkdir(firstDirectory);
        await fs.mkdir(secondDirectory);
        const first = path.join(firstDirectory, "same.txt");
        const second = path.join(secondDirectory, "same.txt");
        await fs.writeFile(first, "first");
        await fs.writeFile(second, "second");

        await Promise.all([
            testAgent.deleteFile(first, { trash: true }),
            testAgent.deleteFile(second, { trash: true }),
        ]);

        const items = (await testAgent.listTrash()).locations.flatMap(
            (location) => location.items,
        );

        const duplicates = items.filter(
            (item) =>
                item.original_path === first || item.original_path === second,
        );

        // Unique payload names prove concurrent metadata reservations do not overwrite either item.
        expect(new Set(duplicates.map((item) => item.name)).size).toBe(2);
    });

    it("does not replace an orphaned payload when selecting a trash name", async () => {
        const source = path.join(root, "orphan-collision.txt");
        const orphan = path.join(trashRoot, "files", "orphan-collision.txt");
        await fs.writeFile(source, "new contents");
        await fs.writeFile(orphan, "existing orphan contents");

        await testAgent.deleteFile(source, { trash: true });

        const item = (await testAgent.listTrash()).locations
            .flatMap((location) => location.items)
            .find((entry) => entry.original_path === source);

        if (!item) {
            throw new Error("Trashed collision source was not listed");
        }

        // An unpaired payload must not be overwritten by ordinary rename semantics.
        await expect(fs.readFile(orphan, "utf8")).resolves.toBe(
            "existing orphan contents",
        );
        // Selecting another name proves the source was still moved without copy/delete fallback.
        expect(item.name).toBe("orphan-collision.txt.1");
        await expect(
            fs.readFile(path.join(trashRoot, "files", item.name), "utf8"),
        ).resolves.toBe("new contents");
    });

    it("restores to the original path and removes metadata after publication", async () => {
        const source = path.join(root, "restore-me.txt");
        await fs.writeFile(source, "restore contents");
        const before = await fs.lstat(source);
        await testAgent.deleteFile(source, { trash: true });
        const listing = await testAgent.listTrash();

        const location = listing.locations.find((entry) =>
            entry.items.some((item) => item.original_path === source),
        );

        const item = location?.items.find(
            (entry) => entry.original_path === source,
        );

        if (!location || !item) {
            throw new Error("Restore item was not listed");
        }

        const response = await testAgent.restoreTrashItem({
            location_id: location.id,
            item_id: item.id,
            destination_path: source,
        });

        // Returning the destination confirms restore used the metadata-selected original path.
        expect(response.path).toBe(source);
        await expect(fs.readFile(source, "utf8")).resolves.toBe(
            "restore contents",
        );
        // Inode continuity proves restore also used atomic rename rather than copy/delete.
        expect((await fs.lstat(source)).ino).toBe(before.ino);
        await expect(
            fs.access(path.join(trashRoot, "info", `${item.name}.trashinfo`)),
        ).rejects.toThrow();
    });

    it("preserves payload and metadata when the restore destination is occupied", async () => {
        const source = path.join(root, "restore-conflict.txt");
        await fs.writeFile(source, "trashed contents");
        await testAgent.deleteFile(source, { trash: true });
        const listing = await testAgent.listTrash();

        const location = listing.locations.find((entry) =>
            entry.items.some((item) => item.original_path === source),
        );

        const item = location?.items.find(
            (entry) => entry.original_path === source,
        );

        if (!location || !item) {
            throw new Error("Conflict item was not listed");
        }

        await fs.writeFile(source, "occupied");

        const restore = testAgent.restoreTrashItem({
            location_id: location.id,
            item_id: item.id,
            destination_path: source,
        });

        // HTTP conflict communicates that no replacement was performed.
        await expect(restore).rejects.toMatchObject({ status: 409 });
        await expect(fs.readFile(source, "utf8")).resolves.toBe("occupied");
        await expect(
            fs.readFile(path.join(trashRoot, "files", item.name), "utf8"),
        ).resolves.toBe("trashed contents");
        await expect(
            fs.access(path.join(trashRoot, "info", `${item.name}.trashinfo`)),
        ).resolves.toBeUndefined();
    });

    it("returns null for unsafe original metadata and ignores malformed timestamps and orphans", async () => {
        const files = path.join(trashRoot, "files");
        const info = path.join(trashRoot, "info");
        await fs.writeFile(path.join(files, "unsafe"), "unsafe");
        await fs.writeFile(
            path.join(info, "unsafe.trashinfo"),
            `[Trash Info]
Path=relative/path
DeletionDate=2020-01-01T00:00:00
`,
        );
        await fs.writeFile(path.join(files, "malformed"), "malformed");
        await fs.writeFile(
            path.join(info, "malformed.trashinfo"),
            `[Trash Info]
Path=/tmp/file
DeletionDate=not-a-date
`,
        );
        await fs.writeFile(
            path.join(info, "orphan.trashinfo"),
            `[Trash Info]
Path=/tmp/orphan
DeletionDate=2020-01-01T00:00:00
`,
        );

        const items = (await testAgent.listTrash()).locations.flatMap(
            (location) => location.items,
        );

        // A trustworthy timestamp keeps the payload visible even when its original path is unsafe.
        expect(
            items.find((item) => item.name === "unsafe")?.original_path,
        ).toBeNull();
        // Missing trustworthy timestamps must never leak partially valid records into the API.
        expect(items.some((item) => item.name === "malformed")).toBe(false);
        // Metadata without a payload cannot produce a list item.
        expect(items.some((item) => item.name === "orphan")).toBe(false);
    });

    it("rejects missing sources and identifiers that were not returned by listing", async () => {
        const missing = path.join(root, "missing.txt");

        // Missing source errors must be immediate and must not reserve orphan metadata.
        await expect(
            testAgent.deleteFile(missing, { trash: true }),
        ).rejects.toMatchObject({ status: 404 });
        await expect(
            testAgent.restoreTrashItem({
                location_id: "../trash",
                item_id: "../payload",
                destination_path: missing,
            }),
        ).rejects.toMatchObject({ status: 400 });
    });

    it("restores to an explicit destination instead of the metadata path", async () => {
        const source = path.join(root, "restore-to-custom-source.txt");
        const destination = path.join(root, "restore-to-custom-target.txt");
        await fs.writeFile(source, "custom destination contents");
        await testAgent.deleteFile(source, { trash: true });
        const listing = await testAgent.listTrash();

        const location = listing.locations.find((entry) =>
            entry.items.some((item) => item.original_path === source),
        );

        const item = location?.items.find(
            (entry) => entry.original_path === source,
        );

        if (!location || !item) {
            throw new Error("Custom-destination item was not listed");
        }

        const response = await testAgent.restoreTrashItem({
            location_id: location.id,
            item_id: item.id,
            destination_path: destination,
        });

        // The response proves the agent honored the submitted path rather than metadata.
        expect(response.path).toBe(destination);
        // Reading only the selected destination proves the payload was published there.
        await expect(fs.readFile(destination, "utf8")).resolves.toBe(
            "custom destination contents",
        );
        // The original path must stay absent after choosing a different restore location.
        await expect(fs.access(source)).rejects.toThrow();
    });

    it("restores across devices through the existing transfer path", async () => {
        const sharedMemory = "/dev/shm";
        let sharedMemoryStats: Awaited<ReturnType<typeof fs.stat>>;

        try {
            sharedMemoryStats = await fs.stat(sharedMemory);
            await fs.access(sharedMemory, fs.constants.W_OK);
        } catch {
            return;
        }

        const rootStats = await fs.stat(root);

        if (sharedMemoryStats.dev === rootStats.dev) {
            return;
        }

        const source = path.join(root, "cross-device-restore-directory");

        const destination = path.join(
            sharedMemory,
            `redoor-trash-restore-${process.pid}`,
        );

        await fs.mkdir(source);
        await fs.writeFile(path.join(source, "value.txt"), "restored contents");
        await fs.symlink("value.txt", path.join(source, "value-link"));
        onTestFinished(async () => {
            await fs.rm(destination, { recursive: true, force: true });
        });
        await testAgent.deleteFile(source, { trash: true });
        const listing = await testAgent.listTrash();

        const location = listing.locations.find((entry) =>
            entry.items.some((item) => item.original_path === source),
        );

        const item = location?.items.find(
            (entry) => entry.original_path === source,
        );

        if (!location || !item) {
            throw new Error("Cross-device restore item was not listed");
        }

        const response = await testAgent.restoreTrashItem({
            location_id: location.id,
            item_id: item.id,
            destination_path: destination,
        });

        // Success across different devices proves restore reused transfer copy/delete semantics.
        expect(response.path).toBe(destination);
        await expect(
            fs.readFile(path.join(destination, "value.txt"), "utf8"),
        ).resolves.toBe("restored contents");
        // Nested links must remain links instead of being dereferenced during streamed traversal.
        await expect(
            fs.readlink(path.join(destination, "value-link")),
        ).resolves.toBe("value.txt");
        // Removing metadata only after transfer completion prevents the item from remaining listed.
        await expect(
            fs.access(path.join(trashRoot, "info", `${item.name}.trashinfo`)),
        ).rejects.toThrow();
    });

    it("explains and logs a trash root that others can write to", async () => {
        const source = path.join(root, "loose-trash-root.txt");
        await fs.writeFile(source, "must remain");
        await fs.chmod(trashRoot, 0o777);
        onTestFinished(async () => {
            await fs.chmod(trashRoot, 0o700);
            await fs.rm(source, { force: true });
        });

        const operation = testAgent.deleteFile(source, { trash: true });

        // Naming the root and its mode tells the operator exactly which chmod fixes trashing.
        await expect(operation).rejects.toMatchObject({
            status: 403,
            message: expect.stringContaining(
                `Trash directory ${trashRoot} must be a real directory owned by the agent user and not writable by others: its mode is 0777`,
            ),
        });
        // Validation runs before the rename, so the source must stay where it was.
        await expect(fs.readFile(source, "utf8")).resolves.toBe("must remain");

        const errorLine = await waitForValue({
            predicate: async () => {
                const contents = await fs.readFile(AGENT_LOG_PATH, "utf8");

                return contents
                    .split("\n")
                    .find(
                        (line) =>
                            line.includes("[ERROR] Command failed:") &&
                            line.includes(`Trash directory ${trashRoot}`),
                    );
            },
            description: "error-level log for the rejected trash root",
        });

        // Operator faults must reach error level so they show up with the default log level.
        expect(errorLine).toContain("kind=PermissionDenied");
    });

    it("rejects a forced trash root on another device without copying", async () => {
        const sharedMemory = "/dev/shm";
        let sharedMemoryStats: Awaited<ReturnType<typeof fs.stat>>;

        try {
            sharedMemoryStats = await fs.stat(sharedMemory);
            await fs.access(sharedMemory, fs.constants.W_OK);
        } catch {
            return;
        }

        const rootStats = await fs.stat(root);

        if (sharedMemoryStats.dev === rootStats.dev) {
            return;
        }

        const source = path.join(
            sharedMemory,
            `redoor-trash-cross-device-${process.pid}`,
        );

        await fs.writeFile(source, "must remain");
        onTestFinished(async () => {
            await fs.rm(source, { force: true });
        });

        const operation = testAgent.deleteFile(source, { trash: true });

        // A different device must fail rather than silently degrading to copy/delete.
        await expect(operation).rejects.toMatchObject({ status: 400 });
        // Source preservation proves the failed operation did not perform destructive cleanup.
        await expect(fs.readFile(source, "utf8")).resolves.toBe("must remain");
    });

    it("empties payloads and metadata while preserving provider directories", async () => {
        const files = path.join(trashRoot, "files");
        const info = path.join(trashRoot, "info");
        const payloadCount = (await fs.readdir(files)).length;

        const response = await testAgent.emptyTrash();

        // Counting payload roots communicates exactly how many user-visible entries were removed.
        expect(response.deleted_items).toBe(payloadCount);
        // Empty inventory proves no valid payload/metadata pair survived the purge.
        await expect(testAgent.listTrash()).resolves.toEqual({ locations: [] });
        // Retaining empty provider directories keeps subsequent trash operations ready to publish.
        await expect(fs.readdir(files)).resolves.toEqual([]);
        await expect(fs.readdir(info)).resolves.toEqual([]);
    });
});
