import path from "node:path";

import { ApiClient } from "#ui/api/api-client.ts";
import type { Agent } from "#ui/api/api-client.ts";
import {
    languageServerTimeouts,
    startRequest,
} from "#ui/features/language-server/config/config.ts";
import { defaultUserState } from "#ui/state/user-state.ts";
import { premadeLanguageServer } from "#ui/state/language-server-schema.ts";
import { expect, test } from "./fixtures";
import type { Page } from "./fixtures";
import {
    API_BASE_URL,
    deviceBrowserUrl,
    encodeFilesystemPath,
    ignoreServerEvents,
    setupTestDir,
    teardownTestDir,
} from "./helpers";
import type { TestContext } from "./helpers";
import {
    clickWord,
    createProject,
    openMenuOn,
    statusButton,
} from "./language-server-helpers";

/** Lines of the file with more references than are drawn at once. */
const MANY_LINES = 230;

test.describe.serial("Show references", () => {
    let ctx: TestContext;
    let agent: Agent;
    let serverId: string;
    let root: string;
    let libraryFile: string;

    /** The absolute path of a project file. */
    const inProject = (name: string) => path.join(root, name);

    test.beforeAll(async () => {
        ctx = await setupTestDir("language-server-references");
        root = path.join(ctx.testDirPath, "app");
        libraryFile = path.join(ctx.testDirPath, "library", "library.ts");

        await createProject(root, {
            "main.ts": `sharedThing();
// sharedThing used in ${libraryFile}:2
// sharedThing used in ${inProject("other.ts")}:3
// sharedThing used in ${inProject("main.ts")}:1
`,
            "other.ts": `// first
// neighbor of the function
export function sharedThing(sharedThing) {}
`,
            // The blank lines keep the comments, which name a file the test filters by, out of
            // the code around the reference.
            "list.ts": `listThing();


// listThing used in ${inProject("list.ts")}:1
// listThing used in ${inProject("many.ts")}:1-${MANY_LINES}
`,
            "many.ts": Array.from(
                { length: MANY_LINES },
                (_, index) => `listThing(${index + 1});`,
            ).join("\n"),
            "near.ts": `nearThing();
// between
export function nearThing() {
    deepThing();
}
// nearThing used in ${inProject("near.ts")}:1
// nearThing used in ${inProject("near.ts")}:3
// deepThing -> ${inProject("deep.ts")}:1
`,
            "deep.ts": `export function deepThing() {}
`,
            "edit.ts": `editThing();
// editThing used in ${inProject("edit.ts")}:1
`,
        });
        await createProject(path.dirname(libraryFile), {
            "library.ts": `// a library outside the project
sharedThing();
`,
        });

        const api = new ApiClient(API_BASE_URL);
        await api.login("test-user", "test-password");
        const found = (await api.listAgents()).find(
            (entry) => entry.id === ctx.agentId,
        );
        const typescript = premadeLanguageServer("typescript");

        if (found === undefined || typescript === null) {
            throw new Error("The test device or its configuration is missing");
        }

        agent = found;
        serverId = (
            await agent.startLanguageServer(
                startRequest(
                    typescript,
                    root,
                    languageServerTimeouts(defaultUserState),
                ),
            )
        ).id;
    });

    test.afterAll(async () => {
        // Setup may have failed before anything started.
        if (serverId !== undefined) {
            await agent.deleteLanguageServer(serverId);
        }

        if (ctx !== undefined) {
            await teardownTestDir(ctx.testDirPath);
        }
    });

    /** Opens a project file once its server can answer. */
    const openFile = async (page: Page, name: string) => {
        await page.goto(deviceBrowserUrl(ctx.agentName, inProject(name)));
        await expect(statusButton(page, "Running")).toBeVisible();

        return page.getByLabel("File editor", { exact: true });
    };

    /** The parts of the list for a symbol. */
    const listFor = (page: Page, symbol: string) => {
        const dialog = page.getByRole("dialog", {
            name: `References to ${symbol}`,
        });

        return {
            dialog,
            status: dialog.getByRole("status"),
            filter: dialog.getByRole("searchbox", {
                name: "Filter references",
            }),
            rows: dialog.getByRole("link"),
            row: (file: string, line: number) =>
                dialog.getByRole("link", {
                    name: `Open ${file} at line ${line}`,
                    exact: true,
                }),
        };
    };

    /** Counts how often the server was asked for the references of a symbol. */
    const questionsAbout = async (symbol: string) =>
        (await agent.languageServerLogs(serverId)).lines.filter(
            (line) => line.text === `references of ${symbol}`,
        ).length;

    /** Counts the requests for code from now on. */
    const countCodeRequests = (page: Page) => {
        let count = 0;

        page.on("request", (request) => {
            if (request.url().endsWith("/line-excerpts")) {
                count += 1;
            }
        });

        return () => count;
    };

    test("lists the uses with their code and filters them", async ({
        page,
    }) => {
        const editor = await openFile(page, "main.ts");
        const { dialog, status, filter, rows, row } = listFor(
            page,
            "sharedThing",
        );
        const menu = await openMenuOn(page, editor, "sharedThing");
        await menu.getByRole("button", { name: "Show references" }).click();
        await expect(status).toHaveText("3 references in 3 files.");
        // Typing filters at once, without a click into the field.
        await expect(filter).toBeFocused();
        // The file the reader is in comes first, whatever order the server answered in.
        await expect(rows.first()).toHaveAccessibleName(
            `Open ${inProject("main.ts")} at line 1`,
        );
        // This code comes from the editor and the other from the device.
        await expect(row(inProject("main.ts"), 1)).toContainText(
            "sharedThing();",
        );
        await expect(row(inProject("other.ts"), 3)).toContainText(
            "export function sharedThing(sharedThing) {}",
        );
        // Every use in the line is marked, so it stands out from the code around it.
        await expect(
            row(inProject("other.ts"), 3).getByText("sharedThing", {
                exact: true,
            }),
        ).toHaveText(["sharedThing", "sharedThing"]);
        // Paths are shown within the project, and only what is outside of it in full.
        await expect(dialog.getByText(root, { exact: true })).toBeVisible();
        await expect(row(libraryFile, 2)).toContainText(
            path.dirname(libraryFile),
        );
        await expect(row(inProject("other.ts"), 3)).not.toContainText(root);

        await filter.fill("NEIGHBOR");
        // Context lines are part of what the reader sees, so they can be searched.
        await expect(status).toHaveText("1 of 3 references in 1 file.");
        await expect(rows).toHaveCount(1);
        await expect(row(inProject("other.ts"), 3)).toBeVisible();

        await filter.fill("main.ts");
        await expect(row(inProject("main.ts"), 1)).toBeVisible();
        await expect(rows).toHaveCount(1);

        await filter.fill("nothingLikeThis");
        await expect(status).toHaveText("0 of 3 references in 0 files.");
        await expect(rows).toHaveCount(0);

        await dialog.getByRole("button", { name: "Clear filter" }).click();
        await expect(rows).toHaveCount(3);
        await expect(filter).toBeFocused();

        await row(inProject("other.ts"), 3).click();
        // The result leads to the first use itself, not to the start of its line.
        await expect(page).toHaveURL(/other\.ts(\?[^#]*)?#L3C17$/);
    });

    test("returns to the list as it was left without asking again", async ({
        page,
    }) => {
        // An edit by a parallel spec would refresh the page's data.
        await ignoreServerEvents(page);
        const codeRequests = countCodeRequests(page);
        const editor = await openFile(page, "list.ts");
        const caretLine = page.getByLabel("Editor caret line");
        const { dialog, status, filter, rows, row } = listFor(
            page,
            "listThing",
        );
        await clickWord(page, editor, "listThing");
        await page.keyboard.press("Shift+F12");
        await expect(status).toHaveText(
            `${MANY_LINES + 1} references in 2 files.`,
        );
        await expect(rows).toHaveCount(200);
        await filter.fill("many.ts");
        const filtered = `${MANY_LINES} of ${MANY_LINES + 1} references in 1 file.`;
        await expect(status).toHaveText(filtered);
        await dialog.getByRole("button", { name: /^Show more/ }).click();
        await expect(rows).toHaveCount(MANY_LINES);

        const opened = row(inProject("many.ts"), 215);
        await opened.scrollIntoViewIfNeeded();

        const scrollTopOf = () =>
            dialog.evaluate((element) => element.scrollTop);

        const scrollTop = await scrollTopOf();
        // The opened row must start out of view, or restoring the scroll proves nothing.
        expect(scrollTop).toBeGreaterThan(0);
        await opened.click();
        await expect(dialog).toBeHidden();
        await expect(page).toHaveURL(
            new RegExp(
                `${encodeFilesystemPath(inProject("many.ts"))}(\\?[^#]*)?#L215C\\d+$`,
            ),
        );
        await expect(caretLine).toHaveText("215");

        /** Checks that the list is back with the given row as the reader's place. */
        const expectList = async (line: number) => {
            await expect(dialog).toBeVisible();
            await expect(filter).toHaveValue("many.ts");
            await expect(status).toHaveText(filtered);
            await expect(rows).toHaveCount(MANY_LINES);
            await expect(row(inProject("many.ts"), line)).toBeFocused();
        };

        await page.goBack();
        await expectList(215);
        await expect.poll(scrollTopOf).toBe(scrollTop);

        // Going through the results one by one continues from the opened one.
        await page.keyboard.press("j");
        await page.keyboard.press("Enter");
        await expect(dialog).toBeHidden();
        await expect(caretLine).toHaveText("216");
        await page.goBack();
        await expectList(216);
        await page.goForward();
        await expect(dialog).toBeHidden();
        await page.goBack();
        await expectList(216);

        await dialog.getByRole("button", { name: "Close references" }).click();
        await expect(dialog).toBeHidden();
        await expect(editor).toBeFocused();
        await page.goForward();
        await expect(caretLine).toHaveText("216");
        await page.goBack();
        await expect(editor).toContainText("used in");
        // Closing ended the search, so Back leads to the file only.
        await expect(dialog).toBeHidden();

        await clickWord(page, editor, "listThing");
        await page.keyboard.press("Shift+F12");
        await expect(status).toHaveText(
            `${MANY_LINES + 1} references in 2 files.`,
        );
        // The log is in order, so a question sent on any return would be counted by now.
        await expect.poll(() => questionsAbout("listThing")).toBe(2);
        // Only the first list read code from the device. No return read it again, and the second
        // list has it from the editor, where the file is open by now.
        expect(codeRequests()).toBe(1);
    });

    test("returns from results in the same file and from further jumps", async ({
        page,
    }) => {
        const editor = await openFile(page, "near.ts");
        const caretLine = page.getByLabel("Editor caret line");
        const { dialog, status, row } = listFor(page, "nearThing");
        const result = row(inProject("near.ts"), 3);
        await clickWord(page, editor, "nearThing");
        await page.keyboard.press("Shift+F12");
        await expect(status).toHaveText("2 references in 1 file.");
        await result.click();
        // The page stays the same, so only the new history entry can close the list.
        await expect(dialog).toBeHidden();
        await expect(caretLine).toHaveText("3");
        await expect(editor).toBeFocused();

        await clickWord(page, editor, "deepThing");
        await page.keyboard.press("F12");
        await expect(editor).toContainText("export function deepThing");
        await page.goBack();
        await expect(editor).toContainText("// between");
        await expect(caretLine).toHaveText("4");
        // This entry is the opened result, which has no list.
        await expect(dialog).toBeHidden();
        await page.goBack();
        await expect(result).toBeFocused();
        await expect(caretLine).toHaveText("1");

        await page.goForward();
        await expect(dialog).toBeHidden();
        await clickWord(page, editor, "nearThing");
        await page.keyboard.press("Shift+F12");
        // The link leads to where the page already is, which must still leave the list.
        await result.click();
        await expect(dialog).toBeHidden();
        await expect(caretLine).toHaveText("3");
        await page.goBack();
        await expect(result).toBeFocused();
    });

    test("closes with Escape before the find panel behind it", async ({
        page,
    }) => {
        const editor = await openFile(page, "main.ts");
        const { dialog, rows } = listFor(page, "sharedThing");
        const findInput = page.getByLabel("Find in file");
        await clickWord(page, editor, "sharedThing");
        await page.keyboard.press("ControlOrMeta+f");
        await expect(findInput).toBeFocused();
        await clickWord(page, editor, "sharedThing");
        await page.keyboard.press("Shift+F12");
        await expect(rows).toHaveCount(3);
        await rows.first().focus();
        await page.keyboard.press("Escape");
        await expect(dialog).toBeHidden();
        // One press closes only the topmost layer.
        await expect(findInput).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(findInput).toBeHidden();
    });

    test("shows unsaved text", async ({ page }) => {
        const codeRequests = countCodeRequests(page);
        const editor = await openFile(page, "edit.ts");
        const { status, row } = listFor(page, "editThing");
        await editor.press("ControlOrMeta+Home");
        await page.keyboard.type("const unsaved = 1;");
        await page.keyboard.press("Enter");
        await clickWord(page, editor, "editThing");
        await page.keyboard.press("Shift+F12");
        await expect(status).toHaveText("1 reference in 1 file.");
        // The server answered about the edited text, so the line on the device would be wrong.
        await expect(row(inProject("edit.ts"), 1)).toContainText(
            "const unsaved = 1;",
        );
        expect(codeRequests()).toBe(0);
    });
});
