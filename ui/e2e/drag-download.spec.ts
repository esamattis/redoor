import { test, expect } from "./fixtures";
import fs from "node:fs/promises";
import path from "node:path";
import { $ } from "zx";
import type { Page } from "@playwright/test";
import { setupTestDir, teardownTestDir, WEB_BASE_URL } from "./helpers";
import type { TestContext } from "./helpers";

test.describe("Drag to download", () => {
    let ctx: TestContext;

    test.beforeAll(async () => {
        ctx = await setupTestDir("drag-download");
    });

    test.afterAll(async () => {
        await teardownTestDir(ctx.testDirPath);
    });

    /**
     * Starts dragging a listed entry and returns the `DownloadURL` it offers. Dropping
     * outside the browser is up to the operating system, so the test stops at the data the
     * browser would download from.
     */
    async function dragEntry(page: Page, name: string) {
        const dataTransfer = await page.evaluateHandle(
            () => new DataTransfer(),
        );

        await page
            .getByRole("link", { name, exact: true })
            .dispatchEvent("dragstart", { dataTransfer });

        const value = await dataTransfer.evaluate((data) =>
            data.getData("DownloadURL"),
        );

        const match = /^application\/octet-stream:([^:]+):(.+)$/.exec(value);

        return { fileName: match?.[1] ?? "", url: match?.[2] ?? "" };
    }

    test("drags one entry as itself and a selection as one archive", async ({
        page,
    }) => {
        await page.goto(
            `${WEB_BASE_URL}/agents/${ctx.agentName}/browser/${ctx.testDirUrlPath}`,
        );

        for (const row of ["File entry file1.txt", "Directory entry subdir1"]) {
            const checkbox = page
                .getByRole("row", { name: row, exact: true })
                .getByRole("checkbox");

            await checkbox.click();
            // The drag reads the selection, so it must have rendered first.
            await expect(checkbox).toBeChecked();
        }

        const single = await dragEntry(page, "file2.txt");
        // An unselected row is dragged alone even while others are selected.
        expect(single.fileName).toBe("file2.txt");
        expect(await (await page.request.get(single.url)).text()).toBe(
            "content2",
        );

        const selection = await dragEntry(page, "file1.txt");
        // Several entries can only be dropped as one file.
        expect(selection.fileName).toBe(
            `${path.basename(ctx.testDirPath)}-selection.tar.gz`,
        );

        // The browser session alone must authorize the download, as it does for a drop.
        const response = await page.request.get(selection.url);
        expect(response.status()).toBe(200);

        const archivePath = path.join(ctx.testDirPath, "dropped.tar.gz");
        await fs.writeFile(archivePath, await response.body());
        const { stdout } = await $`tar -tzf ${archivePath}`;

        // Exactly the selected rows are archived, directories with their contents.
        expect(stdout.trim().split("\n").sort()).toEqual([
            "file1.txt",
            "subdir1",
            "subdir1/nested1.txt",
            "subdir1/nested2.txt",
        ]);
    });
});
