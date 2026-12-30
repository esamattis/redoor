import { expect, test } from "./fixtures";
import type { Page } from "./fixtures";
import fs from "node:fs/promises";
import path from "node:path";
import { $ } from "zx";
import {
    deviceBrowserUrl,
    encodeFilesystemPath,
    setupTestDir,
    teardownTestDir,
    WEB_BASE_URL,
} from "./helpers";

/**
 * 60 numbered lines with line 30 edited and `needle` written on one unchanged line, so the
 * needle sits in a fold the patch carries, which the search never covers.
 */
function fileWithNeedle(needleLine: number, edited: boolean) {
    return Array.from({ length: 60 }, (_, index) => {
        const number = index + 1;

        if (number === needleLine) {
            return `needle ${String(number)}\n`;
        }

        return edited && number === 30
            ? `edited ${String(number)}\n`
            : `line ${String(number)}\n`;
    }).join("");
}

/** The text of every range a named CSS highlight holds, or null when it is not registered. */
async function highlightTexts(page: Page, name: string) {
    return page.evaluate((highlight) => {
        const ranges = CSS.highlights.get(highlight);

        return ranges === undefined
            ? null
            : [...ranges].map((range) =>
                  // Only static ranges lack text, and the search only adds live ones.
                  range instanceof Range ? range.toString() : "",
              );
    }, name);
}

/** How many ranges a named CSS highlight holds, or null when it is not registered. */
async function highlightSize(page: Page, name: string) {
    return page.evaluate(
        (highlight) => CSS.highlights.get(highlight)?.size ?? null,
        name,
    );
}

/** 200 numbered lines with `word` on the given ones, tall enough for the page to scroll. */
function tallFile(word: string, wordLines: number[]) {
    return Array.from({ length: 200 }, (_, index) => {
        const number = index + 1;

        return `${wordLines.includes(number) ? word : "line"} ${String(number)}\n`;
    }).join("");
}

/** The new line number of the row the current match is marked on, or null without a mark. */
async function currentMatchLine(page: Page) {
    return page.evaluate(() => {
        const [range] = CSS.highlights.get("diff-search-current") ?? [];

        return (
            range?.startContainer.parentElement
                ?.closest("tr")
                ?.getAttribute("data-line-new") ?? null
        );
    });
}

/** Scrolls the page to an offset and returns the one it ended at. */
async function scrollPageTo(page: Page, scrollTop: number) {
    return page.getByRole("main").evaluate((element, top) => {
        element.scrollTop = top;

        return element.scrollTop;
    }, scrollTop);
}

/** How far the page is scrolled. */
async function pageScrollTop(page: Page) {
    return page.getByRole("main").evaluate((element) => element.scrollTop);
}

test.describe("Diff search", () => {
    let testDirPath = "";

    test.afterEach(async () => {
        await teardownTestDir(testDirPath);
    });

    test("finds text in collapsed files, skipping folded lines, and steps between them", async ({
        page,
    }) => {
        const ctx = await setupTestDir("diff-search");
        testDirPath = ctx.testDirPath;
        const repositoryPath = path.join(ctx.testDirPath, "repository");
        await fs.mkdir(repositoryPath);

        // Each needle sits on an unchanged line far from the edit, so it is folded away.
        const needles = { "alpha.txt": 10, "beta.txt": 50 };

        for (const [name, line] of Object.entries(needles)) {
            await fs.writeFile(
                path.join(repositoryPath, name),
                fileWithNeedle(line, false),
            );
        }

        await $`git -C ${repositoryPath} init`;
        await $`git -C ${repositoryPath} config user.email playwright@redoor.test`;
        await $`git -C ${repositoryPath} config user.name Playwright`;
        await $`git -C ${repositoryPath} add .`;
        await $`git -C ${repositoryPath} commit -m baseline`;

        for (const [name, line] of Object.entries(needles)) {
            await fs.writeFile(
                path.join(repositoryPath, name),
                fileWithNeedle(line, true),
            );
        }

        await page.goto(
            `${WEB_BASE_URL}/agents/${ctx.agentName}/browser/${encodeFilesystemPath(repositoryPath)}?view=git`,
        );

        const region = (name: string) =>
            page.getByRole("region", {
                name: `Git diff for ${path.join(repositoryPath, name)}`,
            });

        // The worktree list starts collapsed, so no patch is on the page to find in.
        await expect(
            page.getByRole("button", { name: "Expand diff for alpha.txt" }),
        ).toBeVisible();
        await expect(page.locator("tr[data-line-new]")).toHaveCount(0);

        await page.keyboard.press("Control+f");

        const input = page.getByRole("searchbox", { name: "Search in diffs" });
        const status = page.getByRole("status", { name: "Diff search status" });

        // Ctrl+F opens the diff search instead of the browser's find in page.
        await expect(input).toBeFocused();

        await input.fill("edited");

        // Both collapsed files were loaded and searched, and the first match became current.
        await expect(status).toHaveText("1 of 2");

        // Stepping to the match expands its file and shows the row it is on.
        await expect(
            region("alpha.txt").locator('tr[data-line-new="30"]'),
        ).toBeVisible();
        await expect(
            page.getByRole("button", { name: "Collapse diff for alpha.txt" }),
        ).toBeVisible();

        // Only the current match's file expands; the other one only says it has a match.
        await expect(
            page.getByRole("button", { name: "Expand diff for beta.txt" }),
        ).toBeVisible();
        await expect(region("beta.txt")).toContainText("1 match");

        // The match is marked on the page as the current one.
        await expect
            .poll(() => highlightTexts(page, "diff-search-current"))
            .toEqual(["edited"]);

        await input.press("Enter");

        // Enter steps to the next file's match.
        await expect(status).toHaveText("2 of 2");
        await expect(
            region("beta.txt").locator('tr[data-line-new="30"]'),
        ).toBeVisible();

        // Both matches are rendered now, so both are marked.
        await expect.poll(() => highlightSize(page, "diff-search")).toBe(2);

        await input.fill("needle");

        // The needles are only on folded unchanged lines, which are not changes, so they are
        // not matches and no fold opens for them.
        await expect(status).toHaveText("No matches");
        await expect(
            region("alpha.txt").locator('tr[data-line-new="10"]'),
        ).toHaveCount(0);

        await region("alpha.txt")
            .getByRole("button", { name: "Show whole file alpha.txt" })
            .click();

        // Even with every line of the file shown, the search covers only the changed hunks.
        await expect(
            region("alpha.txt").locator('tr[data-line-new="10"]'),
        ).toBeVisible();
        await expect(status).toHaveText("No matches");

        await input.fill("edited");

        // The query is searched before the bar closes, so reopening does not jump to it.
        await expect(status).toHaveText(/^[12] of 2$/);
        await input.press("Escape");

        // Closing removes the marks, so no stale highlight outlives the search.
        await expect(input).toHaveCount(0);
        await expect.poll(() => highlightSize(page, "diff-search")).toBeNull();

        await page.getByRole("button", { name: "Search in diffs" }).click();

        // The floating button reopens the search with the query kept, for phones without
        // a keyboard shortcut.
        await expect(input).toHaveValue("edited");
        await expect(status).toHaveText("2 matches");
    });

    test("continues from the current match when coming back from a file", async ({
        page,
    }) => {
        const ctx = await setupTestDir("diff-search-return");
        testDirPath = ctx.testDirPath;
        const repositoryPath = path.join(ctx.testDirPath, "repository");
        await fs.mkdir(repositoryPath);

        for (const name of ["alpha.txt", "beta.txt"]) {
            await fs.writeFile(path.join(repositoryPath, name), "base\n");
        }

        await $`git -C ${repositoryPath} init`;
        await $`git -C ${repositoryPath} config user.email playwright@redoor.test`;
        await $`git -C ${repositoryPath} config user.name Playwright`;
        await $`git -C ${repositoryPath} add .`;
        await $`git -C ${repositoryPath} commit -m baseline`;

        // Every match is on another line number, so the marked line tells which one it is.
        await fs.writeFile(
            path.join(repositoryPath, "alpha.txt"),
            tallFile("needle", [50]),
        );
        await fs.writeFile(
            path.join(repositoryPath, "beta.txt"),
            tallFile("needle", [100, 150]),
        );

        await page.goto(
            `${deviceBrowserUrl(ctx.agentName, repositoryPath)}?view=git`,
        );

        const input = page.getByRole("searchbox", { name: "Search in diffs" });
        const status = page.getByRole("status", { name: "Diff search status" });

        await page.getByRole("button", { name: "Search in diffs" }).click();
        await input.fill("needle");
        await expect(status).toHaveText("1 of 3");
        await input.press("Enter");
        await expect(status).toHaveText("2 of 3");

        // The step scrolls when it marks the match, so the page is at the match from here on.
        await expect.poll(() => currentMatchLine(page)).toBe("100");

        // Away from where stepping to the match puts the page, so stepping to it again when
        // coming back could not go unnoticed.
        const matchScrollTop = await pageScrollTop(page);
        const scrollTop = await scrollPageTo(page, matchScrollTop + 200);
        // The page had room to scroll, or the comparison below would prove nothing.
        expect(scrollTop).toBe(matchScrollTop + 200);

        // The sticky header keeps the link on screen, so clicking it does not scroll.
        await page
            .getByRole("region", {
                name: `Git diff for ${path.join(repositoryPath, "beta.txt")}`,
            })
            .getByRole("link", { name: "beta.txt" })
            .click();

        // Opening the file unmounts the diff list and its search.
        await expect(
            page.getByLabel("File editor", { exact: true }),
        ).toBeVisible();
        await expect(input).toHaveCount(0);

        await page.goBack();

        // The match stepped to is the current one again, by its place and by its mark.
        await expect(status).toHaveText("2 of 3");
        await expect.poll(() => currentMatchLine(page)).toBe("100");
        // Marking it did not scroll to it, so the reader is where they left the list.
        await expect.poll(() => pageScrollTop(page)).toBe(scrollTop);
        // Focusing the input would open a phone's keyboard.
        await expect(input).not.toBeFocused();

        await page.getByRole("button", { name: "Next match" }).click();

        // Stepping goes on from the restored match instead of starting from the screen.
        await expect(status).toHaveText("3 of 3");
        await expect.poll(() => currentMatchLine(page)).toBe("150");
    });

    test("does not jump to a query that back or forward restores", async ({
        page,
    }) => {
        const ctx = await setupTestDir("diff-search-history");
        testDirPath = ctx.testDirPath;
        const repositoryPath = path.join(ctx.testDirPath, "repository");
        await fs.mkdir(repositoryPath);
        await $`git -C ${repositoryPath} init`;
        await $`git -C ${repositoryPath} config user.email playwright@redoor.test`;
        await $`git -C ${repositoryPath} config user.name Playwright`;

        // Each commit adds its own file, so a match in one is never a match in the other. The
        // matches are far down in tall files, so a jump to one would scroll the page.
        await fs.writeFile(
            path.join(repositoryPath, "alpha.txt"),
            tallFile("needle", [80]),
        );
        await $`git -C ${repositoryPath} add alpha.txt`;
        await $`git -C ${repositoryPath} commit -m ${"Add alpha"}`;
        await fs.writeFile(
            path.join(repositoryPath, "beta.txt"),
            tallFile("edited", [120]),
        );
        await $`git -C ${repositoryPath} add beta.txt`;
        await $`git -C ${repositoryPath} commit -m ${"Add beta"}`;

        const head = (
            await $`git -C ${repositoryPath} rev-parse HEAD`
        ).stdout.trim();

        await page.goto(
            `${deviceBrowserUrl(ctx.agentName, repositoryPath)}?view=git&rev=${head}`,
        );

        const input = page.getByRole("searchbox", { name: "Search in diffs" });
        const status = page.getByRole("status", { name: "Diff search status" });

        await page.getByRole("button", { name: "Search in diffs" }).click();
        await input.fill("edited");

        // Typing jumps to the match, and scrolls to it when it marks it.
        await expect(status).toHaveText("1 of 1");
        await expect.poll(() => currentMatchLine(page)).toBe("120");
        // The top of the page is far from the match, so a jump on Back would show.
        expect(await pageScrollTop(page)).toBeGreaterThan(500);
        await scrollPageTo(page, 0);

        const olderCommit = page
            .getByRole("navigation", { name: "Commit navigation" })
            .getByRole("link", { name: "Previous commit: Add alpha" });

        // Scrolled to before the offset is read, since clicking would scroll to it otherwise.
        await olderCommit.scrollIntoViewIfNeeded();
        const newerScrollTop = await pageScrollTop(page);
        expect(newerScrollTop).toBeLessThan(200);
        await olderCommit.click();

        // Typing before the older commit shows would type into the newer one's entry.
        await expect(
            page.getByRole("region", { name: "Commit diff for alpha.txt" }),
        ).toBeVisible();
        await input.fill("needle");

        // The bar stays open on the older commit, and typing there jumps too.
        await expect(status).toHaveText("1 of 1");
        await expect.poll(() => currentMatchLine(page)).toBe("80");

        const matchScrollTop = await pageScrollTop(page);
        const olderScrollTop = await scrollPageTo(page, matchScrollTop + 200);
        // The page had room to scroll away from the match, so a jump on Forward would show.
        expect(olderScrollTop).toBe(matchScrollTop + 200);

        await page.goBack();

        // Back restores the newer commit with its own query, and searches it again.
        await expect(input).toHaveValue("edited");
        await expect
            .poll(() => highlightTexts(page, "diff-search"))
            .toEqual(["edited"]);
        // Its match is the current one again.
        await expect(status).toHaveText("1 of 1");
        await expect.poll(() => currentMatchLine(page)).toBe("120");
        // A jump would have scrolled when it marked the match.
        await expect.poll(() => pageScrollTop(page)).toBe(newerScrollTop);

        await page.goForward();

        await expect(input).toHaveValue("needle");
        await expect
            .poll(() => highlightTexts(page, "diff-search"))
            .toEqual(["needle"]);
        // Forward restores the current match in the same way, and does not scroll either.
        await expect(status).toHaveText("1 of 1");
        await expect.poll(() => currentMatchLine(page)).toBe("80");
        await expect.poll(() => pageScrollTop(page)).toBe(olderScrollTop);
    });
});
