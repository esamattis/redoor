// Serial: replaces the shared user settings to seed open files and asserts on the saved list.
import fs from "node:fs/promises";
import path from "node:path";
import { expect, test } from "../fixtures";
import type { Page } from "../fixtures";
import {
    dragReorderRow,
    keyboardReorder,
    waitForKeyboardSensor,
} from "../reorder";

import { ApiClient } from "#ui/api/api-client.ts";
import { parseStoredBuffer } from "#ui/features/editor/open-files/stored-buffer.ts";
import { defaultUserState, userStateSchema } from "#ui/state/user-state.ts";
import { BackgroundTabs } from "../background-tabs";
import {
    API_BASE_URL,
    WEB_BASE_URL,
    encodeFilesystemPath,
    setupTestDir,
    teardownTestDir,
} from "../helpers";
import type { TestContext } from "../helpers";

/** Matches a URL literally inside a pattern, since paths contain regex characters. */
function escapeRegExp(text: string) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

test.describe.serial("Open files", () => {
    let ctx: TestContext;

    test.beforeAll(async () => {
        ctx = await setupTestDir("open-files");
    });

    test.afterAll(async () => {
        await teardownTestDir(ctx.testDirPath);
    });

    test.beforeEach(async () => {
        await resetOpenFileState();
    });

    test.afterEach(async () => {
        await resetOpenFileState();
    });

    async function resetOpenFileState() {
        const api = new ApiClient(API_BASE_URL);
        await api.login("test-user", "test-password");
        // Editor tests open files on first edit, so this file must not inherit that shared list.
        await api.updateUserState({
            state: {
                showHiddenFiles: true,
                theme: "system",
                bookmarks: [],
                openFiles: [],
                vimMode: false,
                wrapEditorLines: false,
                recursiveSearchTimeoutSeconds: 5,
                recursiveSearchIncludeHidden: false,
                recursiveSearchRespectGitignore: true,
                deviceOrder: [],
            },
        });
    }

    /**
     * Keeps the shown file open with a double click in the editor and waits for the background
     * user-state write, because a following page.goto() aborts a write still in flight and the
     * reloaded page would miss it.
     */
    async function keepOpen(page: Page) {
        const openPersisted = page.waitForResponse((response) => {
            if (
                response.request().method() !== "PUT" ||
                !response.url().includes("/api/v1/user/state")
            ) {
                return false;
            }

            const raw: unknown = response.request().postDataJSON();
            const parsed =
                typeof raw === "object" && raw !== null && "state" in raw
                    ? userStateSchema.safeParse(raw.state)
                    : null;
            const last = parsed?.success
                ? parsed.data.openFiles.at(-1)
                : undefined;

            // Wait for the promoted (non-preview) write, not the initial preview write on mount.
            return last !== undefined && last.preview !== true;
        });

        await page.getByRole("region", { name: "Editor viewport" }).dblclick();
        await openPersisted;
    }

    test("keeps editor files open beside the navigation rail with newer files at the bottom", async ({
        page,
        browser,
    }) => {
        const firstName = "file1.txt";
        const secondName = "file2.txt";
        const firstPath = path.join(ctx.testDirPath, firstName);
        const secondPath = path.join(ctx.testDirPath, secondName);

        const applicationNavigation = page.getByRole("navigation", {
            name: "Application",
        });

        await page.goto(
            `${WEB_BASE_URL}/agents/${ctx.agentName}/browser/${encodeFilesystemPath(firstPath)}`,
        );

        await page.getByRole("region", { name: "Editor viewport" }).dblclick();

        const openFiles = applicationNavigation.getByRole("list", {
            name: "Open files",
        });

        const firstItem = openFiles.getByRole("listitem").filter({
            hasText: firstName,
        });

        // The left menu must show the open file beside the destinations, not in the device sidebar.
        await expect(
            firstItem.getByRole("link", { name: firstName, exact: true }),
        ).toBeVisible();

        const transfersBox = await applicationNavigation
            .getByRole("link", { name: "Transfers" })
            .boundingBox();

        const firstLinkBox = await firstItem
            .getByRole("link", { name: firstName, exact: true })
            .boundingBox();

        // Open files own the column to the right of the icon rail, so they start above its last icons.
        expect(firstLinkBox?.x ?? 0).toBeGreaterThan(
            (transfersBox?.x ?? 1) + (transfersBox?.width ?? 0),
        );
        expect(firstLinkBox?.y ?? 1).toBeLessThan(transfersBox?.y ?? 0);

        const deviceLabel = firstItem.getByText(ctx.agentName, { exact: true });
        // Operators need the owning device under the file name.
        await expect(deviceLabel).toBeVisible();
        const deviceBox = await deviceLabel.boundingBox();
        expect(deviceBox?.y ?? 0).toBeGreaterThan(firstLinkBox?.y ?? 1);

        await page.goto(
            `${WEB_BASE_URL}/agents/${ctx.agentName}/browser/${encodeFilesystemPath(secondPath)}`,
        );
        await page.getByRole("region", { name: "Editor viewport" }).dblclick();

        const secondItem = openFiles.getByRole("listitem").filter({
            hasText: secondName,
        });

        const secondLinkBox = await secondItem
            .getByRole("link", { name: secondName, exact: true })
            .boundingBox();

        // A newly opened file must append, not jump above files opened earlier.
        expect(secondLinkBox?.y ?? 0).toBeGreaterThan(
            (
                await firstItem
                    .getByRole("link", { name: firstName, exact: true })
                    .boundingBox()
            )?.y ?? 1,
        );

        const api = new ApiClient(API_BASE_URL);
        await api.login("test-user", "test-password");
        // Server readback proves order lives in user state rather than local storage.
        await expect
            .poll(async () => (await api.getUserState()).state)
            .toMatchObject({
                openFiles: [
                    {
                        agentId: ctx.agentId,
                        path: firstPath,
                        name: firstName,
                        agentName: ctx.agentName,
                    },
                    {
                        agentId: ctx.agentId,
                        path: secondPath,
                        name: secondName,
                        agentName: ctx.agentName,
                    },
                ],
            });

        const backgroundTabs = await BackgroundTabs.watch(browser);
        await firstItem
            .getByRole("link", { name: firstName, exact: true })
            .click({ button: "middle" });
        // Middle-click must open the destination while preserving both open files and the current page.
        await expect
            .poll(() => backgroundTabs.urls())
            .toEqual([
                `${WEB_BASE_URL}/agents/${ctx.agentName}/browser/${encodeFilesystemPath(firstPath)}`,
            ]);
        await backgroundTabs.close();
        await expect(
            openFiles.getByRole("link", { name: firstName, exact: true }),
        ).toBeVisible();
        await expect(page).toHaveURL(
            `${WEB_BASE_URL}/agents/${ctx.agentName}/browser/${encodeFilesystemPath(secondPath)}`,
        );
        await expect
            .poll(async () => (await api.getUserState()).state)
            .toMatchObject({
                openFiles: [{ path: firstPath }, { path: secondPath }],
            });

        await secondItem
            .getByRole("link", { name: secondName, exact: true })
            .click();
        // The sidebar entry must open that exact open path.
        await expect(page).toHaveURL(
            `${WEB_BASE_URL}/agents/${ctx.agentName}/browser/${encodeFilesystemPath(secondPath)}`,
        );

        // Clear keeps the file on screen, so leave it for the whole list to go.
        await page.goto(
            `${WEB_BASE_URL}/agents/${ctx.agentName}/browser/${encodeFilesystemPath(ctx.testDirPath)}`,
        );
        await applicationNavigation
            .getByRole("button", { name: "Close other open files" })
            .click();
        // With no file on screen, Clear must remove the whole list.
        await expect(openFiles).toHaveCount(0);
        // The emptied section stays and says how to open files again, since they are the column's content.
        await expect(
            applicationNavigation.getByText(
                "No open files — open a file in the editor to list it here",
            ),
        ).toBeVisible();
    });

    test("opens the application menu over the full-window editor to switch open files", async ({
        page,
    }) => {
        const firstUrl = `${WEB_BASE_URL}/agents/${ctx.agentName}/browser/${encodeFilesystemPath(path.join(ctx.testDirPath, "file1.txt"))}`;
        const secondUrl = `${WEB_BASE_URL}/agents/${ctx.agentName}/browser/${encodeFilesystemPath(path.join(ctx.testDirPath, "file2.txt"))}`;
        await page.goto(firstUrl);
        await keepOpen(page);
        await page.goto(secondUrl);
        await keepOpen(page);
        await page
            .getByRole("button", { name: "Expand editor to full window" })
            .click();

        const panel = page.getByRole("article", { name: "Editing panel" });

        const openMenu = panel.getByRole("button", {
            name: "Open application menu",
        });

        // The editor overlay covers the sidebar, so its header button must reopen the menu.
        await openMenu.click();

        const drawer = page.getByRole("dialog", { name: "Application menu" });
        const openFiles = drawer.getByRole("list", { name: "Open files" });

        const firstLink = openFiles.getByRole("link", {
            name: "file1.txt",
            exact: true,
        });

        const secondLink = openFiles.getByRole("link", {
            name: "file2.txt",
            exact: true,
        });

        await expect(firstLink).toBeVisible();
        await expect(secondLink).toBeVisible();

        await firstLink.click();
        // Navigating must replace the file content while retaining the full-window presentation.
        await expect(page).toHaveURL(`${firstUrl}?fullWindow=true`);
        await expect(
            panel.getByLabel("File editor", { exact: true }),
        ).toHaveText("content1");
        // Choosing a file dismisses the menu so the editor is unobstructed again.
        await expect(drawer).toBeHidden();
        await expect(panel).toHaveCSS("position", "fixed");

        await openMenu.click();
        await expect(drawer).toBeVisible();
        // The menu marks the file the editor is showing as the current one.
        await expect(
            drawer.getByRole("link", { name: "file1.txt", exact: true }),
        ).toHaveAttribute("aria-current", "page");

        await drawer
            .getByRole("link", { name: "file2.txt", exact: true })
            .click();
        // Switching back proves the menu still reaches every open file after navigation.
        await expect(page).toHaveURL(`${secondUrl}?fullWindow=true`);
        await expect(
            panel.getByLabel("File editor", { exact: true }),
        ).toHaveText("content2");
        await expect(panel).toHaveCSS("position", "fixed");

        await panel
            .getByRole("button", { name: "Restore editor size" })
            .click();
        // Restoring the editor returns open navigation to the normal sidebar presentation.
        await expect(panel).toHaveCSS("position", "static");
        await expect(drawer).toBeHidden();
    });

    test("opens full-window open files in background tabs and closes them from the menu", async ({
        page,
        browser,
    }) => {
        const firstUrl = `${WEB_BASE_URL}/agents/${ctx.agentName}/browser/${encodeFilesystemPath(path.join(ctx.testDirPath, "file1.txt"))}`;
        const secondUrl = `${WEB_BASE_URL}/agents/${ctx.agentName}/browser/${encodeFilesystemPath(path.join(ctx.testDirPath, "file2.txt"))}`;
        await page.goto(firstUrl);
        await keepOpen(page);
        await page.goto(secondUrl);
        await keepOpen(page);
        await page
            .getByRole("button", { name: "Expand editor to full window" })
            .click();

        const panel = page.getByRole("article", { name: "Editing panel" });

        await panel
            .getByRole("button", { name: "Open application menu" })
            .click();

        const drawer = page.getByRole("dialog", { name: "Application menu" });
        const openFiles = drawer.getByRole("list", { name: "Open files" });

        const backgroundTabs = await BackgroundTabs.watch(browser);
        await openFiles
            .getByRole("link", { name: "file1.txt", exact: true })
            .click({ button: "middle" });
        // Native navigation must open the file in its own tab and leave the menu and the
        // expanded editor on the original page intact.
        await expect
            .poll(() => backgroundTabs.urls())
            .toEqual([`${firstUrl}?fullWindow=true`]);
        await backgroundTabs.close();
        await expect(drawer).toBeVisible();
        await expect(
            openFiles.getByRole("link", { name: "file1.txt", exact: true }),
        ).toBeVisible();
        await expect(page).toHaveURL(`${secondUrl}?fullWindow=true`);
        await expect(panel).toHaveCSS("position", "fixed");
        await openFiles
            .getByRole("button", {
                name: "Close open file file1.txt",
                exact: true,
            })
            .click();
        // The explicit close button remains the way to remove an inactive open file.
        await expect(
            openFiles.getByRole("link", { name: "file1.txt", exact: true }),
        ).toHaveCount(0);

        await page.keyboard.press("Escape");
        await expect(drawer).toBeHidden();

        const editor = panel.getByLabel("File editor", { exact: true });
        await editor.click();
        await page.keyboard.press("ControlOrMeta+End");
        await page.keyboard.type(" draft");

        await panel
            .getByRole("button", { name: "Open application menu" })
            .click();
        await openFiles
            .getByRole("button", {
                name: "Close open file file2.txt",
                exact: true,
            })
            .click();

        const confirmation = page.getByRole("dialog", {
            name: "Discard unsaved changes?",
        });

        // Closing a file with unsaved edits discards them, so it asks first.
        await expect(confirmation).toBeVisible();
        await confirmation
            .getByRole("button", { name: "Discard changes" })
            .click();
        // Confirming closes the file.
        await expect(
            drawer.getByText(
                "No open files — open a file in the editor to list it here",
            ),
        ).toBeVisible();
        // The closed file was on screen, so the page goes to its directory.
        await expect(page).toHaveURL(
            new RegExp(
                `^${escapeRegExp(`${WEB_BASE_URL}/agents/${ctx.agentName}/browser/${encodeFilesystemPath(ctx.testDirPath)}`)}(\\?|$)`,
            ),
        );
        const api = new ApiClient(API_BASE_URL);
        await api.login("test-user", "test-password");
        // Both close buttons must persist removal in the shared user state.
        await expect
            .poll(async () => (await api.getUserState()).state)
            .toMatchObject({ openFiles: [] });
    });

    test("opens a viewed file as a preview, promotes it on edit or double click, and asks before closing unsaved edits", async ({
        page,
    }) => {
        const fileName = "file1.txt";
        const filePath = path.join(ctx.testDirPath, fileName);

        const applicationNavigation = page.getByRole("navigation", {
            name: "Application",
        });

        await page.goto(
            `${WEB_BASE_URL}/agents/${ctx.agentName}/browser/${encodeFilesystemPath(filePath)}`,
        );

        const openFiles = applicationNavigation.getByRole("list", {
            name: "Open files",
        });

        const row = openFiles.getByRole("listitem", {
            name: `Open file ${fileName} on ${ctx.agentName}`,
        });

        // Viewing a file adds it as a preview entry before any edit or double click.
        await expect(row).toBeVisible();
        await expect(row).toHaveAttribute("data-preview", "true");

        const editor = page.getByLabel("File editor", { exact: true });
        await editor.click();
        await page.keyboard.type("x");
        // The first change away from the saved text promotes the preview to a permanent open file.
        await expect(row).not.toHaveAttribute("data-preview", "true");

        const confirmation = page.getByRole("dialog", {
            name: "Discard unsaved changes?",
        });

        await row
            .getByRole("button", { name: `Close open file ${fileName}` })
            .click();
        // Unsaved edits are only ever discarded after this confirmation.
        await expect(confirmation).toBeVisible();
        await confirmation.getByRole("button", { name: "Cancel" }).click();
        // Cancelling keeps both the open file and its unsaved text.
        await expect(row).toBeVisible();
        await expect(editor).toContainText("x");

        await row
            .getByRole("button", { name: `Close open file ${fileName}` })
            .click();
        await confirmation
            .getByRole("button", { name: "Discard changes" })
            .click();
        // Discarding closes the file and leaves it for its directory.
        await expect(openFiles).toHaveCount(0);
        await expect(page).toHaveURL(
            `${WEB_BASE_URL}/agents/${ctx.agentName}/browser/${encodeFilesystemPath(ctx.testDirPath)}`,
        );

        await page.goto(
            `${WEB_BASE_URL}/agents/${ctx.agentName}/browser/${encodeFilesystemPath(filePath)}`,
        );
        // The discarded draft is gone, so the file shows the device text again.
        await expect(editor).toHaveText("content1");
        // Re-visiting opens it as a preview again.
        await expect(row).toHaveAttribute("data-preview", "true");

        const api = new ApiClient(API_BASE_URL);
        await api.login("test-user", "test-password");
        // The server forgets the buffer of the closed file, so the draft cannot come back.
        await expect
            .poll(
                async () =>
                    (await api.getEditorBuffer(`${ctx.agentId}:${filePath}`))
                        .buffer,
            )
            .toBeNull();

        await editor.click();
        await page.keyboard.type("y");
        // A new edit promotes the preview again.
        await expect(row).not.toHaveAttribute("data-preview", "true");

        await row
            .getByRole("button", { name: `Close open file ${fileName}` })
            .click();
        await confirmation
            .getByRole("button", { name: "Discard changes" })
            .click();
        await expect(openFiles).toHaveCount(0);

        await page.goto(
            `${WEB_BASE_URL}/agents/${ctx.agentName}/browser/${encodeFilesystemPath(filePath)}`,
        );
        await expect(row).toHaveAttribute("data-preview", "true");
        await page.getByRole("region", { name: "Editor viewport" }).dblclick();
        // A double click promotes the preview without editing it.
        await expect(row).not.toHaveAttribute("data-preview", "true");
        // The double click only selects a word, so the device text stays unchanged.
        await expect(editor).toHaveText("content1");
        await expect(
            page.getByRole("button", { name: "Save file" }),
        ).toBeDisabled();

        await row
            .getByRole("button", { name: `Close open file ${fileName}` })
            .click();
        // A clean file closes at once, without a confirmation.
        await expect(openFiles).toHaveCount(0);
        await expect(confirmation).toBeHidden();
    });

    test("reorders sidebar open files by insertion and restores that order over the full-window editor", async ({
        page,
        browser,
    }) => {
        const names = ["file1.txt", "file2.txt", "file3.txt"];
        const api = new ApiClient(API_BASE_URL);
        await api.login("test-user", "test-password");
        await api.updateUserState({
            state: {
                openFiles: names.map((name) => ({
                    agentId: ctx.agentId,
                    path: path.join(ctx.testDirPath, name),
                    name,
                    agentName: ctx.agentName,
                })),
                deviceOrder: [],
            },
        });
        await page.goto(`${WEB_BASE_URL}/`);

        const openFiles = page
            .getByRole("navigation", { name: "Application" })
            .getByRole("list", { name: "Open files" });

        const links = openFiles.getByRole("link");

        const linkNames = () =>
            links.evaluateAll((elements) =>
                elements.map((element) => element.getAttribute("aria-label")),
            );

        // Three entries prove insertion shifts the middle item instead of swapopen fileg two.
        await expect.poll(linkNames).toEqual(names);

        const lastHandle = openFiles.getByRole("listitem", {
            name: `Open file file3.txt on ${ctx.agentName}`,
        });

        await lastHandle.focus();
        // The row itself is the keyboard sorting surface, with no separate grip button.
        await expect(lastHandle).toHaveAttribute(
            "aria-roledescription",
            "sortable",
        );
        await expect(
            lastHandle.getByRole("button", { name: /Reorder/ }),
        ).toHaveCount(0);
        await dragReorderRow(page, lastHandle, links.first());
        await expect
            .poll(linkNames)
            .toEqual(["file3.txt", "file1.txt", "file2.txt"]);
        await expect(page).toHaveURL(`${WEB_BASE_URL}/`);
        await expect
            .poll(async () => (await api.getUserState()).state)
            .toMatchObject({
                openFiles: [
                    {
                        name: "file3.txt",
                        path: path.join(ctx.testDirPath, "file3.txt"),
                    },
                    {
                        name: "file1.txt",
                        path: path.join(ctx.testDirPath, "file1.txt"),
                    },
                    {
                        name: "file2.txt",
                        path: path.join(ctx.testDirPath, "file2.txt"),
                    },
                ],
            });

        await page.goto(
            `${WEB_BASE_URL}/agents/${ctx.agentName}/browser/${encodeFilesystemPath(path.join(ctx.testDirPath, "file1.txt"))}`,
        );
        await page
            .getByRole("button", { name: "Expand editor to full window" })
            .click();

        const panel = page.getByRole("article", { name: "Editing panel" });
        await panel
            .getByRole("button", { name: "Open application menu" })
            .click();

        // The menu over the editor reads the same account order as the sidebar.
        await expect
            .poll(() =>
                page
                    .getByRole("dialog", { name: "Application menu" })
                    .getByRole("list", { name: "Open files" })
                    .getByRole("link")
                    .evaluateAll((elements) =>
                        elements.map((element) =>
                            element.getAttribute("aria-label"),
                        ),
                    ),
            )
            .toEqual(["file3.txt", "file1.txt", "file2.txt"]);

        await page.reload();
        // Full-window mode is local, so reload restores the shared order in the sidebar.
        await expect
            .poll(linkNames)
            .toEqual(["file3.txt", "file1.txt", "file2.txt"]);
        const fresh = await browser.newPage();
        await fresh.goto(`${WEB_BASE_URL}/`);
        await expect
            .poll(() =>
                fresh
                    .getByRole("navigation", { name: "Application" })
                    .getByRole("list", { name: "Open files" })
                    .getByRole("link")
                    .evaluateAll((elements) =>
                        elements.map((element) =>
                            element.getAttribute("aria-label"),
                        ),
                    ),
            )
            .toEqual(["file3.txt", "file1.txt", "file2.txt"]);
        await fresh.close();
    });

    test("reorders open files from the keyboard and cancels without writing", async ({
        page,
    }) => {
        const names = ["file1.txt", "file2.txt", "file3.txt"];
        const api = new ApiClient(API_BASE_URL);
        await api.login("test-user", "test-password");
        await api.updateUserState({
            state: {
                openFiles: names.map((name) => ({
                    agentId: ctx.agentId,
                    path: path.join(ctx.testDirPath, name),
                    name,
                    agentName: ctx.agentName,
                    // A touch time keeps the auto-close sweep from stamping the files with
                    // a write of its own, which the no-write assertion below would count.
                    touchedAt: Date.now(),
                })),
            },
        });
        await page.goto(`${WEB_BASE_URL}/`);

        const openFiles = page
            .getByRole("navigation", { name: "Application" })
            .getByRole("list", { name: "Open files" });

        const handle = openFiles.getByRole("listitem", {
            name: `Open file file3.txt on ${ctx.agentName}`,
        });

        let puts = 0;
        page.on("request", (request) => {
            if (
                request.method() === "PUT" &&
                request.url().includes("/api/v1/user/state")
            ) {
                puts += 1;
            }
        });
        await handle.focus();
        await page.keyboard.press("Space");
        await expect(handle).toHaveAttribute("data-dragging", "true");
        await expect(
            page.getByLabel("Open files reorder announcement"),
        ).toContainText("Picked up file3.txt");
        await waitForKeyboardSensor(page);
        await page.keyboard.press("Escape");
        await expect(handle).toHaveAttribute("data-dragging", "false");
        await expect(handle).toBeFocused();

        const linkNames = () =>
            openFiles
                .getByRole("link")
                .evaluateAll((elements) =>
                    elements.map((element) =>
                        element.getAttribute("aria-label"),
                    ),
                );

        await expect.poll(linkNames).toEqual(names);
        expect(puts).toBe(0);

        const reorderPersisted = page.waitForResponse(
            (response) =>
                response.request().method() === "PUT" &&
                response.url().includes("/api/v1/user/state"),
        );

        await keyboardReorder(page, handle, { key: "ArrowUp", times: 2 });
        await expect
            .poll(linkNames)
            .toEqual(["file3.txt", "file1.txt", "file2.txt"]);
        await expect(handle).toBeFocused();
        // The new order paints before its background write lands, and the page.goto() below
        // would abort a write still in flight and reload the old order.
        await reorderPersisted;
        const editor = page.getByLabel("File editor", { exact: true });
        await page.goto(
            `${WEB_BASE_URL}/agents/${ctx.agentName}/browser/${encodeFilesystemPath(path.join(ctx.testDirPath, "file1.txt"))}`,
        );
        await editor.click();
        await page.keyboard.press("ArrowUp");
        // Editor arrows must type or move the caret, not reorder open files.
        await expect
            .poll(linkNames)
            .toEqual(["file3.txt", "file1.txt", "file2.txt"]);
    });
    test("removes the open file and the selection of a file deleted from its details view", async ({
        page,
    }) => {
        const fileName = `delete-pinned-${Date.now()}.txt`;
        const filePath = path.join(ctx.testDirPath, fileName);
        await fs.writeFile(filePath, "pinned, selected, then deleted");

        const openFiles = page
            .getByRole("navigation", { name: "Application" })
            .getByRole("list", { name: "Open files" });

        await page.goto(
            `${WEB_BASE_URL}/agents/${ctx.agentName}/browser/${encodeFilesystemPath(filePath)}`,
        );
        await page.getByRole("region", { name: "Editor viewport" }).dblclick();
        // The sidebar entry proves the file is open before the delete starts.
        await expect(
            openFiles.getByRole("link", { name: fileName, exact: true }),
        ).toBeVisible();

        await page
            .getByLabel("File view")
            .getByRole("link", { name: "Details", exact: true })
            .click();
        await page.getByRole("button", { name: "More", exact: true }).click();
        await page
            .getByRole("dialog", { name: "More" })
            .getByRole("button", { name: "Select", exact: true })
            .click();
        // The drawer count proves the file is selected before the delete starts.
        await expect(
            page.getByRole("tab", { name: "Selected 1" }),
        ).toBeVisible();

        await page.getByRole("button", { name: "More", exact: true }).click();
        await page
            .getByRole("dialog", { name: "More" })
            .getByRole("button", { name: "Delete file", exact: true })
            .click();

        const confirmation = page.getByRole("dialog", {
            name: "Delete this file?",
        });

        const permanently = confirmation.getByRole("checkbox", {
            name: "Delete permanently",
        });

        // Targets that cannot be trashed delete permanently without offering the choice.
        if ((await permanently.count()) > 0) {
            await permanently.click();
        }

        await confirmation
            .getByRole("button", { name: "Delete file", exact: true })
            .click();

        // Leaving for the parent directory shows the delete finished.
        await expect(page).toHaveURL(
            new RegExp(`/browser/${encodeFilesystemPath(ctx.testDirPath)}$`),
        );
        await expect(fs.stat(filePath)).rejects.toMatchObject({
            code: "ENOENT",
        });
        // A deleted file must not stay in the sidebar, where its link would lead to a missing path.
        await expect(
            openFiles.getByRole("link", { name: fileName, exact: true }),
        ).toHaveCount(0);
        // A deleted file must not stay selected, where Copy or Move would act on a missing source.
        await expect(
            page.getByRole("tab", { name: "Selected 0" }),
        ).toBeVisible();

        const api = new ApiClient(API_BASE_URL);
        await api.login("test-user", "test-password");
        // The server's copy proves the close was persisted, not only hidden from the sidebar.
        await expect
            .poll(async () => (await api.getUserState()).state)
            .toMatchObject({ openFiles: [] });
    });

    /** Reads where the stored buffer was scrolled, as another computer would restore it. */
    async function storedScrollAnchor(filePath: string) {
        const api = new ApiClient(API_BASE_URL);
        await api.login("test-user", "test-password");

        const stored = parseStoredBuffer(
            await api.getEditorBuffer(`${ctx.agentId}:${filePath}`),
        );

        return stored?.data.scroll?.anchor ?? null;
    }

    /** Writes a tall file, so restoring the scroll position is observable. */
    async function writeTallFile(name: string, prefix: string) {
        const filePath = path.join(ctx.testDirPath, name);

        await fs.writeFile(
            filePath,
            Array.from(
                { length: 300 },
                (_, index) => `${prefix} line ${index + 1}`,
            ).join("\n"),
        );

        return filePath;
    }

    test("moves between open files with Alt+j/k and Alt+arrows and focuses the editor", async ({
        page,
    }) => {
        const fileUrl = (name: string) =>
            `${WEB_BASE_URL}/agents/${ctx.agentName}/browser/${encodeFilesystemPath(path.join(ctx.testDirPath, name))}`;

        await fs.writeFile(
            path.join(ctx.testDirPath, "notes.md"),
            "# Cycle notes\n",
        );

        const editor = page.getByLabel("File editor", { exact: true });
        const preview = page.getByRole("region", { name: "Markdown preview" });

        await page.goto(fileUrl("file1.txt"));
        await keepOpen(page);
        await page.goto(fileUrl("file2.txt"));
        await keepOpen(page);

        await editor.focus();
        await page.keyboard.press("Alt+j");
        // Next from the last file wraps to the first, and the editor does not swallow the chord.
        await expect(page).toHaveURL(fileUrl("file1.txt"));
        // The switched-to file's editor takes focus, so the next key press needs no click.
        await expect(editor).toBeFocused();

        await page.keyboard.press("Alt+k");
        // Previous from the first file wraps to the last.
        await expect(page).toHaveURL(fileUrl("file2.txt"));
        await expect(editor).toBeFocused();

        await page.keyboard.press("Alt+ArrowUp");
        // Alt+Up moves to the previous file instead of moving the editor line.
        await expect(page).toHaveURL(fileUrl("file1.txt"));
        await expect(editor).toContainText("content1");
        await expect(editor).toBeFocused();

        await page.keyboard.press("Alt+ArrowDown");
        // Alt+Down is the arrow form of Alt+j.
        await expect(page).toHaveURL(fileUrl("file2.txt"));
        await expect(editor).toContainText("content2");
        await expect(editor).toBeFocused();

        await page.keyboard.press("ControlOrMeta+f");
        const findInput = page.getByLabel("Find in file");
        await expect(findInput).toBeFocused();
        await page.keyboard.press("Alt+j");
        // Text fields keep Alt chords for their own editing, so the file stays on screen.
        await expect(findInput).toBeFocused();
        await expect(page).toHaveURL(fileUrl("file2.txt"));
        await page.keyboard.press("Escape");

        // Opened from the source, so the editor can keep it open with a double click.
        await page.goto(`${fileUrl("notes.md")}?preview=false`);
        await keepOpen(page);
        await page.goto(fileUrl("file2.txt"));

        await editor.focus();
        await page.keyboard.press("Alt+j");
        // Markdown opens in its preview, which must stay readable rather than hide behind focus.
        await expect(
            preview.getByRole("heading", { name: "Cycle notes" }),
        ).toBeVisible();
        await expect(editor).not.toBeFocused();

        await page.keyboard.press("Escape");
        // Escape leaves the preview for the source with the keyboard ready in the editor.
        await expect(page).toHaveURL(`${fileUrl("notes.md")}?preview=false`);
        await expect(preview).toBeHidden();
        await expect(editor).toBeFocused();

        // The tip under the open files list makes the shortcuts discoverable.
        await expect(
            page
                .getByRole("navigation", { name: "Application" })
                .getByText("switch", { exact: true }),
        ).toBeVisible();
    });

    test("tells same-named open files apart by their parent directories", async ({
        page,
    }) => {
        const api = new ApiClient(API_BASE_URL);
        await api.login("test-user", "test-password");

        const skillFile = (skill: string) =>
            path.join(ctx.testDirPath, "skills", skill, "SKILL.md");

        const openEntry = (filePath: string) => ({
            agentId: ctx.agentId,
            agentName: ctx.agentName,
            path: filePath,
            name: path.basename(filePath),
        });

        // The request replaces the whole document, so the defaults keep the other settings.
        await api.updateUserState({
            state: {
                ...defaultUserState,
                openFiles: [
                    openEntry(skillFile("open-pr")),
                    openEntry(skillFile("code-review")),
                    openEntry(path.join(ctx.testDirPath, "file1.txt")),
                ],
            },
        });
        await page.goto(ctx.agentBrowserUrl);

        const openFiles = page.getByRole("list", { name: "Open files" });

        // Identical names show the nearest directory that differs, so the rows look different.
        await expect(
            openFiles.getByRole("link", { name: "SKILL.md" }).first(),
        ).toContainText("open-pr/SKILL.md");
        await expect(
            openFiles.getByRole("link", { name: "SKILL.md" }).last(),
        ).toContainText("code-review/SKILL.md");
        // A unique name stays just the name.
        await expect(
            openFiles.getByRole("link", { name: "file1.txt" }),
        ).not.toContainText("/");
    });

    test("closes the file on screen with Alt+w or its close button and goes to its directory", async ({
        page,
    }) => {
        const fileUrl = (name: string) =>
            `${WEB_BASE_URL}/agents/${ctx.agentName}/browser/${encodeFilesystemPath(path.join(ctx.testDirPath, name))}`;

        const directoryUrl = `${WEB_BASE_URL}/agents/${ctx.agentName}/browser/${encodeFilesystemPath(ctx.testDirPath)}`;
        const editor = page.getByLabel("File editor", { exact: true });

        const openFiles = page
            .getByRole("navigation", { name: "Application" })
            .getByRole("list", { name: "Open files" });

        await page.goto(fileUrl("file1.txt"));
        await keepOpen(page);
        await page.goto(fileUrl("file2.txt"));
        await keepOpen(page);
        await page.goto(fileUrl("file1.txt"));

        await editor.focus();
        await page.keyboard.press("Alt+w");
        // A clean file closes at once and leaves the list.
        await expect(
            openFiles.getByRole("link", { name: "file1.txt", exact: true }),
        ).toBeHidden();
        // The page leaves the closed file for its directory.
        await expect(page).toHaveURL(directoryUrl);

        await page.goto(fileUrl("file2.txt"));
        await editor.focus();
        await page.keyboard.type("draft ");
        await page.keyboard.press("Alt+w");

        const confirmation = page.getByRole("dialog", {
            name: "Discard unsaved changes?",
        });

        // Unsaved edits are never discarded without asking.
        await expect(confirmation).toBeVisible();
        await page.keyboard.press("Escape");
        // Keeping the edits keeps the file open and on screen.
        await expect(confirmation).toBeHidden();
        await expect(page).toHaveURL(fileUrl("file2.txt"));
        await expect(
            openFiles.getByRole("link", { name: "file2.txt", exact: true }),
        ).toBeVisible();

        await page
            .getByRole("button", { name: "Close open file file2.txt" })
            .click();
        await confirmation
            .getByRole("button", { name: "Discard changes" })
            .click();
        // The sidebar close button leaves the closed file for its directory too.
        await expect(
            openFiles.getByRole("link", { name: "file2.txt", exact: true }),
        ).toBeHidden();
        await expect(page).toHaveURL(directoryUrl);
    });

    test("clears the other open files and keeps the file on screen open", async ({
        page,
    }) => {
        const fileUrl = (name: string) =>
            `${WEB_BASE_URL}/agents/${ctx.agentName}/browser/${encodeFilesystemPath(path.join(ctx.testDirPath, name))}`;

        const navigation = page.getByRole("navigation", {
            name: "Application",
        });

        const openFiles = navigation.getByRole("list", { name: "Open files" });

        const clear = navigation.getByRole("button", {
            name: "Close other open files",
        });

        await page.goto(fileUrl("file1.txt"));
        await keepOpen(page);
        await page.goto(fileUrl("file2.txt"));
        await keepOpen(page);

        await clear.click();
        // Files not on screen close.
        await expect(
            openFiles.getByRole("link", { name: "file1.txt", exact: true }),
        ).toBeHidden();
        // The file on screen stays open and on screen, since the user is working on it.
        await expect(
            openFiles.getByRole("link", { name: "file2.txt", exact: true }),
        ).toBeVisible();
        await expect(page).toHaveURL(fileUrl("file2.txt"));
        // With only the shown file left there is nothing to clear.
        await expect(clear).toBeHidden();
    });

    test("restores caret, selection, scroll and undo of each open file when switching", async ({
        page,
    }) => {
        const firstPath = await writeTallFile("switch-a.txt", "alpha");
        const secondPath = await writeTallFile("switch-b.txt", "beta");
        const firstUrl = `${WEB_BASE_URL}/agents/${ctx.agentName}/browser/${encodeFilesystemPath(firstPath)}`;
        const editor = page.getByLabel("File editor", { exact: true });
        const caretLine = page.getByLabel("Editor caret line");
        const selectedText = page.getByLabel("Editor selected text");

        const openFiles = page
            .getByRole("navigation", { name: "Application" })
            .getByRole("list", { name: "Open files" });

        await page.goto(firstUrl);
        await editor.focus();
        await page.keyboard.press("ControlOrMeta+End");
        await page.keyboard.type(" first");
        await page.keyboard.press("Shift+Home");
        // The edit opens the file and the selection covers the edited last line.
        await expect(selectedText).toHaveText("alpha line 300 first");
        await expect(
            openFiles.getByRole("link", { name: "switch-a.txt", exact: true }),
        ).toBeVisible();

        await page.goto(
            `${WEB_BASE_URL}/agents/${ctx.agentName}/browser/${encodeFilesystemPath(secondPath)}`,
        );
        await editor.focus();
        await page.keyboard.press("ControlOrMeta+Home");
        await page.keyboard.type("second ");
        // The other file has its own caret near the top.
        await expect(caretLine).toHaveText("1");

        await openFiles
            .getByRole("link", { name: "switch-a.txt", exact: true })
            .click();
        // Switching back restores the selection and caret of the first file.
        await expect(selectedText).toHaveText("alpha line 300 first");
        await expect(caretLine).toHaveText("300");
        // The first file comes back scrolled to where it was, at its end.
        await expect(
            editor.getByText("alpha line 300 first", { exact: true }),
        ).toBeInViewport();

        await editor.focus();
        await page.keyboard.press("ControlOrMeta+z");
        // Undo reverts the first file's own edit.
        await expect(editor).not.toContainText("first");
        await expect(editor).not.toContainText("second");

        await openFiles
            .getByRole("link", { name: "switch-b.txt", exact: true })
            .click();
        // The second file kept its edit, which undo in the first file must not touch.
        await expect(editor).toContainText("second beta line 1");
        await expect(caretLine).toHaveText("1");
        await editor.focus();
        await page.keyboard.press("ControlOrMeta+z");
        // The second file has its own undo history.
        await expect(editor).not.toContainText("second");
        // Its undo also makes the buffer clean again.
        await expect(
            page.getByRole("button", { name: "Save file" }),
        ).toBeDisabled();
    });

    test("keeps a moved caret when Back returns to a link to a line", async ({
        page,
    }) => {
        const firstPath = await writeTallFile("back-a.txt", "zeta");
        const secondPath = await writeTallFile("back-b.txt", "kappa");
        const urlOf = (filePath: string) =>
            `${WEB_BASE_URL}/agents/${ctx.agentName}/browser/${encodeFilesystemPath(filePath)}`;
        const editor = page.getByLabel("File editor", { exact: true });
        const caretLine = page.getByLabel("Editor caret line");

        await page.goto(urlOf(secondPath));
        await keepOpen(page);
        await page.goto(`${urlOf(firstPath)}#L200`);
        await keepOpen(page);
        await expect(caretLine).toHaveText("200");
        await editor.focus();
        await page.keyboard.press("ControlOrMeta+Home");
        await expect(caretLine).toHaveText("1");

        await page
            .getByRole("navigation", { name: "Application" })
            .getByRole("link", { name: "back-b.txt", exact: true })
            .click();
        await expect(editor).toContainText("kappa line 1");
        await page.goBack();
        await expect(editor).toContainText("zeta line 1");
        // The link was followed on the first visit, so the reader's own place wins now.
        await expect(caretLine).toHaveText("1");
    });

    test("writes the scroll position of a file switched away from when the page is hidden", async ({
        page,
    }) => {
        const firstPath = await writeTallFile("scroll-a.txt", "delta");
        const secondPath = await writeTallFile("scroll-b.txt", "epsilon");
        const editor = page.getByLabel("File editor", { exact: true });

        await page.goto(
            `${WEB_BASE_URL}/agents/${ctx.agentName}/browser/${encodeFilesystemPath(secondPath)}`,
        );
        await keepOpen(page);
        await page.goto(
            `${WEB_BASE_URL}/agents/${ctx.agentName}/browser/${encodeFilesystemPath(firstPath)}`,
        );
        await keepOpen(page);

        await editor.hover();
        await page.mouse.wheel(0, 10_000);
        // Scrolling alone moves the view but writes nothing yet.
        await expect(
            editor.getByText("delta line 300", { exact: true }),
        ).toBeInViewport();

        await page
            .getByRole("navigation", { name: "Application" })
            .getByRole("list", { name: "Open files" })
            .getByRole("link", { name: "scroll-b.txt", exact: true })
            .click();
        await expect(editor).toContainText("epsilon line 1");
        await page.evaluate(() =>
            window.dispatchEvent(new PageTransitionEvent("pagehide")),
        );
        // The file no longer shown still gets its scroll written, so another computer resumes there.
        await expect
            .poll(() => storedScrollAnchor(firstPath))
            .toBeGreaterThan(0);
    });
});
