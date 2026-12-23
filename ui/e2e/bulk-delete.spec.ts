import fs from "node:fs/promises";
import path from "node:path";
import { expect, test } from "./fixtures";
import {
    encodeFilesystemPath,
    setupTestDir,
    teardownTestDir,
    WEB_BASE_URL,
} from "./helpers";
import type { TestContext } from "./helpers";

const supportsMoveToTrash =
    process.platform === "linux" || process.platform === "darwin";

test.describe.serial("Bulk delete", () => {
    let ctx: TestContext;

    test.beforeAll(async () => {
        ctx = await setupTestDir("bulk-delete");
    });

    test.afterAll(async () => {
        await teardownTestDir(ctx.testDirPath);
    });

    test("should require typed confirmation only for permanent bulk deletes", async ({
        page,
    }) => {
        const directoryPath = path.join(ctx.testDirPath, "subdir3");
        const names = ["bulk-first.txt", "bulk-second.txt"];

        for (const name of names) {
            await fs.writeFile(path.join(directoryPath, name), "temporary");
        }

        await page.goto(
            `${WEB_BASE_URL}/agents/${ctx.agentName}/browser/${encodeFilesystemPath(directoryPath)}`,
        );

        for (const name of names) {
            await page
                .getByRole("checkbox", { name: `Select file ${name}` })
                .click();
        }

        await page
            .getByRole("button", { name: "Delete selected items" })
            .click();

        const dialog = page.getByRole("dialog", {
            name: "Delete these selected items?",
        });

        const confirmation = dialog.getByRole("textbox", {
            name: "Type DELETE to confirm",
        });

        if (supportsMoveToTrash) {
            // Trashing can be undone, so several items need no typed confirmation.
            await expect(
                dialog.getByRole("button", {
                    name: "Move 2 selected items to trash",
                }),
            ).toBeEnabled();
            await expect(confirmation).toHaveCount(0);

            await dialog
                .getByRole("checkbox", { name: "Delete permanently" })
                .click();
        }

        const deleteButton = dialog.getByRole("button", {
            name: "Delete 2 selected items",
        });

        // Irreversible bulk deletion needs the exact, case-sensitive text.
        await expect(deleteButton).toBeDisabled();
        await confirmation.fill("delete");
        await expect(deleteButton).toBeDisabled();
        await confirmation.fill("DELETE");
        await deleteButton.click();

        // The confirmed delete must remove every selected file from disk.
        await expect
            .poll(async () => {
                const remaining = await fs.readdir(directoryPath);

                return remaining.filter((name) => names.includes(name));
            })
            .toEqual([]);
    });
});
