import { expect, test } from "./fixtures";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { $ } from "zx";
import {
    encodeFilesystemPath,
    openEditorContextMenu,
    setupTestDir,
    teardownTestDir,
    WEB_BASE_URL,
} from "./helpers";
import type { TestContext } from "./helpers";

test.describe("Editor repository search", () => {
    let ctx: TestContext;

    // The test directory may itself sit inside a checkout, so the file that must be outside any
    // repository lives in the system temp directory instead.
    const outsidePath = path.join(
        os.tmpdir(),
        `redoor-search-repository-outside-${process.pid}`,
    );

    test.beforeAll(async () => {
        ctx = await setupTestDir("editor-search-repository");
    });

    test.afterAll(async () => {
        await teardownTestDir(ctx.testDirPath);
        await fs.rm(outsidePath, { force: true, recursive: true });
    });

    test("should search the selection from the repository root from both editor menus", async ({
        page,
    }) => {
        const repositoryPath = path.join(ctx.testDirPath, "repo");
        const filePath = path.join(repositoryPath, "src", "lib.txt");
        const siblingPath = path.join(repositoryPath, "docs", "use.txt");
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        await fs.mkdir(path.dirname(siblingPath), { recursive: true });
        await fs.writeFile(filePath, "repository-token");
        await fs.writeFile(siblingPath, "uses repository-token");
        await $`git -C ${repositoryPath} init --initial-branch=main`;

        const fileUrl = `${WEB_BASE_URL}/agents/${ctx.agentName}/browser/${encodeFilesystemPath(filePath)}`;
        const editor = page.getByLabel("File editor", { exact: true });
        const dialog = page.getByRole("dialog", { name: "Search device" });

        const siblingResult = dialog.getByRole("link", {
            name: `Open ${siblingPath} at line 1`,
        });

        await page.goto(fileUrl);
        await expect(editor).toHaveText("repository-token");

        let menu = await openEditorContextMenu(page, editor);
        // Without a selection there is no text to search for.
        await expect(
            menu.getByRole("button", { name: "Search in repository" }),
        ).toBeDisabled();
        await page.keyboard.press("Escape");
        await expect(menu).toHaveCount(0);

        await editor.focus();
        await page.keyboard.press("ControlOrMeta+a");
        await expect(page.getByLabel("Editor selected text")).toHaveText(
            "repository-token",
        );
        menu = await openEditorContextMenu(page, editor);
        await menu
            .getByRole("button", { name: "Search in repository" })
            .click();

        // The selection becomes the query of a content search.
        await expect(
            dialog.getByRole("searchbox", { name: "Search file contents" }),
        ).toHaveValue("repository-token");
        // A match outside the file's directory proves the search started from the root.
        await expect(siblingResult).toBeVisible();

        await page.goto(fileUrl);
        await expect(editor).toHaveText("repository-token");
        await editor.focus();
        await page.keyboard.press("ControlOrMeta+a");
        await expect(page.getByLabel("Editor selected text")).toHaveText(
            "repository-token",
        );
        await page.getByRole("button", { name: "Editor actions" }).click();
        // Phones reach the same search through this menu, without a right click.
        await page
            .getByRole("dialog", { name: "Editor actions" })
            .getByRole("button", { name: "Search selection in repository" })
            .click();
        await expect(siblingResult).toBeVisible();
    });

    test("should not offer the repository search outside a repository", async ({
        page,
    }) => {
        const filePath = path.join(outsidePath, "plain.txt");
        await fs.mkdir(outsidePath, { recursive: true });
        await fs.writeFile(filePath, "plain");
        await page.goto(
            `${WEB_BASE_URL}/agents/${ctx.agentName}/browser/${encodeFilesystemPath(filePath)}`,
        );

        const editor = page.getByLabel("File editor", { exact: true });
        await expect(editor).toHaveText("plain");
        const menu = await openEditorContextMenu(page, editor);

        // The directory search needs no repository, and shows that the menu has rendered.
        await expect(
            menu.getByRole("button", { name: "Search in file's directory" }),
        ).toBeVisible();
        // There is no repository root to search from.
        await expect(
            menu.getByRole("button", { name: "Search in repository" }),
        ).toHaveCount(0);
        await page.keyboard.press("Escape");
        await expect(menu).toHaveCount(0);

        await page.getByRole("button", { name: "Editor actions" }).click();
        const actions = page.getByRole("dialog", { name: "Editor actions" });
        await expect(
            actions.getByRole("button", {
                name: "Search selection in file's directory",
            }),
        ).toBeVisible();
        // The toolbar's menu hides it for the same reason.
        await expect(
            actions.getByRole("button", {
                name: "Search selection in repository",
            }),
        ).toHaveCount(0);
    });
});
