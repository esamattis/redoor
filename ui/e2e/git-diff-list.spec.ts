import { expect, test } from "./fixtures";
import type { Locator } from "./fixtures";
import fs from "node:fs/promises";
import path from "node:path";
import { $ } from "zx";
import {
    encodeFilesystemPath,
    setupTestDir,
    teardownTestDir,
    WEB_BASE_URL,
} from "./helpers";

/** Whether the diff table is wider than its box, so the reader would scroll it sideways. */
async function scrollsSideways(table: Locator) {
    return table.evaluate((element) => {
        const box = element.parentElement;

        return box !== null && box.scrollWidth > box.clientWidth;
    });
}

/** The worktree files the tests edit, so each test sees the same mixed change set. */
const files = ["src/server.ts", "src/server.test.ts", "src/my-test/helpers.ts"];

test.describe("Git diff list", () => {
    let testDirPath = "";
    let repositoryPath = "";
    let agentName = "";

    test.beforeEach(async () => {
        const ctx = await setupTestDir("git-diff-list");
        testDirPath = ctx.testDirPath;
        agentName = ctx.agentName;
        repositoryPath = path.join(ctx.testDirPath, "repository");
        await fs.mkdir(path.join(repositoryPath, "src", "my-test"), {
            recursive: true,
        });

        for (const file of files) {
            await fs.writeFile(
                path.join(repositoryPath, file),
                'export const mode = "committed";\n',
            );
        }

        await $`git -C ${repositoryPath} init`;
        await $`git -C ${repositoryPath} config user.email playwright@redoor.test`;
        await $`git -C ${repositoryPath} config user.name Playwright`;
        await $`git -C ${repositoryPath} add .`;
        await $`git -C ${repositoryPath} commit -m baseline`;

        for (const file of files) {
            await fs.writeFile(
                path.join(repositoryPath, file),
                'export const mode = "edited";\n',
            );
        }
    });

    test.afterEach(async () => {
        await teardownTestDir(testDirPath);
    });

    test("switches the diff layout of one file without changing the others", async ({
        page,
    }) => {
        await page.goto(
            `${WEB_BASE_URL}/agents/${agentName}/browser/${encodeFilesystemPath(repositoryPath)}?view=git`,
        );

        await page.getByRole("button", { name: "Expand all" }).click();

        const server = page.getByRole("region", {
            name: `Git diff for ${path.join(repositoryPath, "src/server.ts")}`,
        });

        const serverTest = page.getByRole("region", {
            name: `Git diff for ${path.join(repositoryPath, "src/server.test.ts")}`,
        });

        // Each file carries its own layout switch, starting from the separate lines default.
        await expect(
            serverTest
                .getByRole("group", {
                    name: "Diff layout for src/server.test.ts",
                })
                .getByRole("button", { name: "Separate lines" }),
        ).toHaveAttribute("aria-pressed", "true");
        await expect(
            serverTest.locator('tr[data-line-kind="delete"]'),
        ).toHaveCount(1);

        const serverLayout = server.getByRole("group", {
            name: "Diff layout for src/server.ts",
        });

        await serverLayout
            .getByRole("button", { name: "Inline changes" })
            .click();

        // The switched file shows its edited line as one row marking the changed words.
        await expect(
            serverLayout.getByRole("button", { name: "Inline changes" }),
        ).toHaveAttribute("aria-pressed", "true");
        await expect(
            server.locator('tr[data-line-kind="modified"]'),
        ).toHaveCount(1);
        await expect(server.locator('tr[data-line-kind="delete"]')).toHaveCount(
            0,
        );

        // The other file keeps its separate rows, so the choice was only for one file.
        await expect(
            serverTest.locator('tr[data-line-kind="delete"]'),
        ).toHaveCount(1);
        await expect(
            serverTest.locator('tr[data-line-kind="modified"]'),
        ).toHaveCount(0);
    });

    test("wraps the long lines of one file without changing the others", async ({
        page,
    }) => {
        const longValue = "word ".repeat(200);

        // Both files get a line too long for the view, so either could scroll sideways.
        for (const file of ["src/server.ts", "src/server.test.ts"]) {
            await fs.writeFile(
                path.join(repositoryPath, file),
                `export const mode = "${longValue}";\n`,
            );
        }

        await page.goto(
            `${WEB_BASE_URL}/agents/${agentName}/browser/${encodeFilesystemPath(repositoryPath)}?view=git`,
        );

        await page.getByRole("button", { name: "Expand all" }).click();

        const server = page.getByRole("region", {
            name: `Git diff for ${path.join(repositoryPath, "src/server.ts")}`,
        });

        const serverTest = page.getByRole("region", {
            name: `Git diff for ${path.join(repositoryPath, "src/server.test.ts")}`,
        });

        const serverTable = server.getByRole("table");
        const serverTestTable = serverTest.getByRole("table");

        const serverWrap = server.getByRole("button", {
            name: "Wrap diff lines for src/server.ts",
        });

        const serverTestWrap = serverTest.getByRole("button", {
            name: "Wrap diff lines for src/server.test.ts",
        });

        // Every file starts unwrapped, so long lines scroll sideways.
        await expect(serverWrap).toHaveAttribute("aria-pressed", "false");
        await expect(serverTestWrap).toHaveAttribute("aria-pressed", "false");
        await expect(serverTable).toBeVisible();
        await expect(serverTestTable).toBeVisible();
        expect(await scrollsSideways(serverTable)).toBe(true);
        expect(await scrollsSideways(serverTestTable)).toBe(true);

        await serverWrap.click();

        // The switched file fits its long line inside its box.
        await expect(serverWrap).toHaveAttribute("aria-pressed", "true");
        await expect.poll(() => scrollsSideways(serverTable)).toBe(false);

        // The other file still scrolls, so the choice was only for one file.
        await expect(serverTestWrap).toHaveAttribute("aria-pressed", "false");
        expect(await scrollsSideways(serverTestTable)).toBe(true);
    });

    test("filters files by name and excludes dashed words", async ({
        page,
    }) => {
        await page.goto(
            `${WEB_BASE_URL}/agents/${agentName}/browser/${encodeFilesystemPath(repositoryPath)}?view=git`,
        );

        const headers = page.getByRole("button", { name: /^Expand diff for/ });

        const filter = page.getByRole("textbox", {
            name: "Filter files by name",
        });

        // Without a filter every changed file is listed.
        await expect(headers).toHaveCount(3);

        await filter.fill("-test");

        // A dashed word hides every path containing it, test files and directories alike.
        await expect(headers).toHaveCount(1);
        await expect(
            page.getByRole("button", { name: "Expand diff for src/server.ts" }),
        ).toBeVisible();
        // The count tells that files are hidden rather than unchanged.
        await expect(page.getByText("Showing 1 of 3 files")).toBeVisible();

        await filter.fill('"-test"');

        // Quotes make the dash part of the word, so only the dashed directory matches.
        await expect(headers).toHaveCount(1);
        await expect(
            page.getByRole("button", {
                name: "Expand diff for src/my-test/helpers.ts",
            }),
        ).toBeVisible();

        await filter.fill("server -nothing");

        // Plain words must all appear, and an exclusion that matches nothing hides nothing.
        await expect(headers).toHaveCount(2);

        await filter.fill("missing");

        // An unmatched filter says so instead of looking like a clean worktree.
        await expect(headers).toHaveCount(0);
        await expect(page.getByText("No files match the filter")).toBeVisible();

        await page.getByRole("button", { name: "Clear file filter" }).click();

        // Clearing the filter lists every file again.
        await expect(headers).toHaveCount(3);
    });

    test("lists changed files in the side menu and reveals a picked file's diff", async ({
        page,
    }) => {
        // A tall first patch pushes the later files below the fold once it is expanded.
        await fs.writeFile(
            path.join(repositoryPath, "src/my-test/helpers.ts"),
            Array.from(
                { length: 400 },
                (_, index) => `export const line${String(index)} = 1;`,
            ).join("\n"),
        );

        await page.goto(
            `${WEB_BASE_URL}/agents/${agentName}/browser/${encodeFilesystemPath(repositoryPath)}?view=git`,
        );

        const changedFiles = page.getByRole("region", {
            name: "Changed files",
        });

        // Directory rows are fold toggles, so the remaining rows are the files.
        const fileRows = changedFiles
            .getByRole("listitem")
            .filter({ hasNot: page.locator("[aria-expanded]") });

        // The side menu names every file of the diff on screen.
        await expect(fileRows).toHaveCount(3);

        const myTest = changedFiles.getByRole("button", {
            name: "my-test",
            exact: true,
        });

        await myTest.click();

        // Folding a directory hides its files but leaves the others.
        await expect(myTest).toHaveAttribute("aria-expanded", "false");
        await expect(fileRows).toHaveCount(2);

        await myTest.click();

        // Unfolding brings its files back.
        await expect(fileRows).toHaveCount(3);

        await changedFiles
            .getByRole("button", {
                name: "Fold all directories",
                exact: true,
            })
            .click();

        // Folding all hides every file, since each one is inside a directory.
        await expect(fileRows).toHaveCount(0);

        await changedFiles
            .getByRole("button", { name: "Unfold all directories" })
            .click();

        // Unfolding all brings back every file, including those in nested directories.
        await expect(fileRows).toHaveCount(3);

        await changedFiles
            .getByRole("button", { name: "Fold directories inside src" })
            .click();

        // Folding inside a directory hides only its subdirectories' files and keeps its own.
        await expect(myTest).toHaveAttribute("aria-expanded", "false");
        await expect(fileRows).toHaveCount(2);

        await changedFiles
            .getByRole("button", { name: "Unfold everything inside src" })
            .click();

        // Unfolding inside a directory brings back the files of its subdirectories.
        await expect(fileRows).toHaveCount(3);

        const filter = changedFiles.getByRole("textbox", {
            name: "Filter changed files",
        });

        await filter.fill("HELPERS");

        // The filter narrows the list by path, ignoring case.
        await expect(fileRows).toHaveCount(1);
        await expect(
            changedFiles.getByRole("button", {
                name: "src/my-test/helpers.ts",
            }),
        ).toBeVisible();

        await changedFiles
            .getByRole("button", { name: "Clear changed files filter" })
            .click();

        // Clearing the filter brings every file back.
        await expect(filter).toHaveValue("");
        await expect(fileRows).toHaveCount(3);

        await changedFiles
            .getByRole("button", { name: "src/my-test/helpers.ts" })
            .click();

        // Picking a collapsed file expands its diff.
        await expect(
            page.getByRole("button", {
                name: "Collapse diff for src/my-test/helpers.ts",
            }),
        ).toBeVisible();

        const server = page.getByRole("region", {
            name: `Git diff for ${path.join(repositoryPath, "src/server.ts")}`,
        });

        // The tall patch above leaves the last file out of view before it is picked.
        await expect(server).not.toBeInViewport();

        await changedFiles
            .getByRole("button", { name: "src/server.ts" })
            .click();

        // Picking a file below the fold scrolls to it and expands it.
        await expect(server).toBeInViewport();
        await expect(server).toContainText("edited");

        await page
            .getByRole("textbox", { name: "Filter files by name" })
            .fill("-test");

        // Files the filter hides in the list are left out of the side menu too.
        await expect(fileRows).toHaveCount(1);

        await page
            .getByRole("main")
            .getByRole("link", { name: "server.ts", exact: true })
            .click();

        // A file view has no diff list, so the side menu stops listing changed files.
        await expect(changedFiles).toHaveCount(0);
    });

    test("resizes the split between open files and changed files", async ({
        page,
    }) => {
        await page.goto(
            `${WEB_BASE_URL}/agents/${agentName}/browser/${encodeFilesystemPath(repositoryPath)}?view=git`,
        );

        const separator = page.getByRole("separator", {
            name: "Resize open files",
        });

        // Until dragged, the open files size themselves, so no stored share is reported.
        await expect(separator).not.toHaveAttribute("aria-valuenow");

        for (let step = 0; step < 20; step += 1) {
            await separator.press("ArrowUp");
        }

        // Shrinking stops while the open files still show a sliver of their list.
        await expect(separator).toHaveAttribute("aria-valuenow", "10");

        await separator.press("ArrowDown");

        // Each key press moves the split by a fixed step.
        await expect(separator).toHaveAttribute("aria-valuenow", "15");

        await page.reload();

        // The dragged split survives a reload instead of snapping back.
        await expect(separator).toHaveAttribute("aria-valuenow", "15");

        await separator.dblclick();

        // Double-clicking returns to sizing the open files by their rows.
        await expect(separator).not.toHaveAttribute("aria-valuenow");
    });

    test("brings filtered-out files back expanded when the filter is widened", async ({
        page,
    }) => {
        // The request bodies name the files whose patches were fetched.
        const diffRequests: string[] = [];

        page.on("request", (request) => {
            if (request.url().endsWith("/git/diff")) {
                diffRequests.push(request.postData() ?? "");
            }
        });

        await page.goto(
            `${WEB_BASE_URL}/agents/${agentName}/browser/${encodeFilesystemPath(repositoryPath)}?view=git`,
        );

        const filter = page.getByRole("textbox", {
            name: "Filter files by name",
        });

        const serverTest = page.getByRole("region", {
            name: `Git diff for ${path.join(repositoryPath, "src/server.test.ts")}`,
        });

        const helpers = page.getByRole("region", {
            name: `Git diff for ${path.join(repositoryPath, "src/my-test/helpers.ts")}`,
        });

        await page
            .getByRole("button", { name: "Expand diff for src/server.test.ts" })
            .click();
        // The patch is on screen before the filter hides it.
        await expect(serverTest).toContainText("edited");

        await filter.fill("server -test");

        // The excluded file leaves the list, patch and all.
        await expect(serverTest).toBeHidden();
        await expect(page.getByText("Showing 1 of 3 files")).toBeVisible();

        await page.getByRole("button", { name: "Expand all" }).click();
        await expect(
            page.getByRole("region", {
                name: `Git diff for ${path.join(repositoryPath, "src/server.ts")}`,
            }),
        ).toContainText("edited");

        // Deleting the exclusion one key at a time widens the filter like a reader would.
        // Focusing the field from outside puts the caret at its start, so move it to the end.
        await filter.press("End");

        for (const _ of " -test") {
            await filter.press("Backspace");
        }

        await expect(filter).toHaveValue("server");
        // The file comes back as it was left: expanded, with its patch.
        await expect(
            page.getByRole("button", {
                name: "Collapse diff for src/server.test.ts",
            }),
        ).toHaveAttribute("aria-expanded", "true");
        await expect(serverTest).toContainText("edited");
        // The widened filter still leaves out a file without the word.
        await expect(helpers).toBeHidden();
        await expect(page.getByText("Showing 2 of 3 files")).toBeVisible();
        // Expanding all under a filter must not fetch the patches the filter hides.
        expect(
            diffRequests.some((body) => body.includes("my-test/helpers.ts")),
        ).toBe(false);

        await page.getByRole("button", { name: "Clear file filter" }).click();

        // A file first shown after expanding all loads its patch once the filter lets it in.
        await expect(helpers).toContainText("edited");
    });

    test("copies the file name, repository path or absolute path of a diff", async ({
        page,
        context,
    }) => {
        await context.grantPermissions(["clipboard-read", "clipboard-write"], {
            origin: WEB_BASE_URL,
        });
        await page.goto(
            `${WEB_BASE_URL}/agents/${agentName}/browser/${encodeFilesystemPath(repositoryPath)}?view=git`,
        );

        const absolutePath = path.join(
            repositoryPath,
            "src/my-test/helpers.ts",
        );

        // The trigger reads "Copied!" for a moment after each pick. Matching both labels lets
        // the next pick start right away instead of waiting out that feedback.
        const trigger = page.getByRole("button", {
            name: /^(Copy path of src\/my-test\/helpers\.ts|Copied!)$/,
        });

        const options = [
            { name: "Copy file name", value: "helpers.ts" },
            { name: "Copy repository path", value: "src/my-test/helpers.ts" },
            { name: "Copy absolute path", value: absolutePath },
        ];

        for (const option of options) {
            // The menu is on the header, so a collapsed file can be copied without its patch.
            await trigger.click();
            await page
                .getByRole("dialog", { name: "Copy path" })
                .getByRole("button", { name: option.name })
                .click();

            // Each option puts its own form of the path on the clipboard, which also confirms
            // each copy on its own.
            await expect
                .poll(() => page.evaluate(() => navigator.clipboard.readText()))
                .toBe(option.value);
            // The menu closes on a pick, so the trigger confirms the async copy finished.
            await expect(
                page.getByRole("button", { name: "Copied!" }),
            ).toBeVisible();
        }
    });

    test("restores expanded files, choices, filter and scroll when coming back from a file", async ({
        page,
    }) => {
        // A tall patch makes the list scroll, so a wrong height would move the restored offset.
        await fs.writeFile(
            path.join(repositoryPath, "src/server.ts"),
            Array.from(
                { length: 300 },
                (_, index) => `export const line${String(index)} = "edited";`,
            ).join("\n") + "\n",
        );

        await page.goto(
            `${WEB_BASE_URL}/agents/${agentName}/browser/${encodeFilesystemPath(repositoryPath)}?view=git`,
        );

        const main = page.getByRole("main");

        const filter = page.getByRole("textbox", {
            name: "Filter files by name",
        });

        await filter.fill("server");
        await page
            .getByRole("button", { name: "Expand diff for src/server.ts" })
            .click();

        const server = page.getByRole("region", {
            name: `Git diff for ${path.join(repositoryPath, "src/server.ts")}`,
        });

        await server
            .getByRole("group", { name: "Diff layout for src/server.ts" })
            .getByRole("button", { name: "Separate lines" })
            .click();
        await server
            .getByRole("button", { name: "Wrap diff lines for src/server.ts" })
            .click();
        // The patch must be on screen before scrolling into it, or the offset would clamp.
        await expect(server).toContainText("line299");

        await main.evaluate((element) => {
            element.scrollTop = 1500;
        });

        // The sticky header keeps the file link on screen while its patch scrolls under it.
        const fileLink = server.getByRole("link", { name: "server.ts" });
        await fileLink.scrollIntoViewIfNeeded();
        const scrollTop = await main.evaluate((element) => element.scrollTop);

        // The offset must be inside the patch, so restoring it depends on the patch's height.
        expect(scrollTop).toBeGreaterThan(500);

        await fileLink.click();

        // Opening the file leaves the diff list, which unmounts it with all its state.
        await expect(page).not.toHaveURL(/\bview=git\b/);
        await expect(
            page.getByLabel("File editor", { exact: true }),
        ).toBeVisible();

        await page.goBack();

        // The filter comes back, so the same files are listed.
        await expect(filter).toHaveValue("server");
        // The expanded file is expanded again and the collapsed one stays collapsed.
        await expect(
            page.getByRole("button", {
                name: "Collapse diff for src/server.ts",
            }),
        ).toHaveAttribute("aria-expanded", "true");
        await expect(
            page.getByRole("button", {
                name: "Expand diff for src/server.test.ts",
            }),
        ).toHaveAttribute("aria-expanded", "false");
        // The file's own layout and wrapping choices come back with it.
        await expect(
            server
                .getByRole("group", { name: "Diff layout for src/server.ts" })
                .getByRole("button", { name: "Separate lines" }),
        ).toHaveAttribute("aria-pressed", "true");
        await expect(
            server.getByRole("button", {
                name: "Wrap diff lines for src/server.ts",
            }),
        ).toHaveAttribute("aria-pressed", "true");
        // With the same list height the router puts the reader back at the same offset.
        await expect
            .poll(() => main.evaluate((element) => element.scrollTop))
            .toBe(scrollTop);
    });

    test("shows a file's new edits when coming back to its expanded diff", async ({
        page,
    }) => {
        await page.goto(
            `${WEB_BASE_URL}/agents/${agentName}/browser/${encodeFilesystemPath(repositoryPath)}?view=git`,
        );

        await page
            .getByRole("button", { name: "Expand diff for src/server.ts" })
            .click();

        const server = page.getByRole("region", {
            name: `Git diff for ${path.join(repositoryPath, "src/server.ts")}`,
        });

        await expect(server).toContainText("edited");

        await server.getByRole("link", { name: "server.ts" }).click();
        await expect(
            page.getByLabel("File editor", { exact: true }),
        ).toBeVisible();

        // The file changes while the reader is away, like after saving it in the editor.
        await fs.writeFile(
            path.join(repositoryPath, "src/server.ts"),
            'export const mode = "rewritten";\n',
        );

        await page.goBack();

        // The cached patch is refetched on the way back instead of showing the old edit.
        await expect(server).toContainText("rewritten");
    });
});
