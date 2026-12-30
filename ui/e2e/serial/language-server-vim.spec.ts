// Serial: turns on the shared Vim mode and replaces the open files list of the one test user.
import fs from "node:fs/promises";
import path from "node:path";

import { ApiClient } from "#ui/api/api-client.ts";
import {
    languageServerTimeouts,
    startRequest,
} from "#ui/features/language-server/config/config.ts";
import { defaultUserState } from "#ui/state/user-state.ts";
import { premadeLanguageServer } from "#ui/state/language-server-schema.ts";
import type { OpenFile } from "#ui/state/user-state.ts";
import { expect, test } from "../fixtures";
import {
    API_BASE_URL,
    deviceBrowserUrl,
    setupTestDir,
    teardownTestDir,
} from "../helpers";
import type { TestContext } from "../helpers";
import { createProject, statusButton } from "../language-server-helpers";

test.describe.serial("Language server in Vim mode", () => {
    let ctx: TestContext | undefined;
    const api = new ApiClient(API_BASE_URL);

    test.beforeAll(async () => {
        await api.login("test-user", "test-password");
        ctx = await setupTestDir("language-server-vim");
    });

    test.afterAll(async () => {
        await api.updateUserState({ state: defaultUserState });
        const context = ctx;

        // Setup may have failed before there was anything to clean up.
        if (context === undefined) {
            return;
        }

        const agent = (await api.listAgents()).find(
            (entry) => entry.id === context.agentId,
        );

        for (const server of (await agent?.listLanguageServers())?.servers ??
            []) {
            if (server.project_root.startsWith(context.testDirPath)) {
                await agent?.deleteLanguageServer(server.id);
            }
        }

        await teardownTestDir(context.testDirPath);
    });

    test("reports every file :wall saves", async ({ page }) => {
        if (ctx === undefined) {
            throw new Error("expected the test directory to be set up");
        }

        const { agentId, agentName, testDirPath } = ctx;
        const agent = (await api.listAgents()).find(
            (entry) => entry.id === agentId,
        );

        if (agent === undefined) {
            throw new Error("The test device is not listed");
        }

        await createProject(testDirPath, { "a.ts": "alpha", "b.ts": "beta" });

        const [first, second] = ["a.ts", "b.ts"].map((name): OpenFile => ({
            agentId,
            path: path.join(testDirPath, name),
            name,
            agentName,
        }));

        if (first === undefined || second === undefined) {
            throw new Error("Expected two open files");
        }

        await api.updateUserState({
            state: {
                ...defaultUserState,
                vimMode: true,
                openFiles: [first, second],
            },
        });

        const ts = premadeLanguageServer("typescript");

        if (ts === null) {
            throw new Error("Expected premade TypeScript config");
        }

        const server = await agent.startLanguageServer(
            startRequest(
                ts,
                testDirPath,
                languageServerTimeouts(defaultUserState),
            ),
        );

        await page.goto(deviceBrowserUrl(agentName, first.path));
        const editor = page.getByLabel("File editor", { exact: true });
        await expect(editor).toHaveText("alpha");
        await expect(statusButton(page, "Running")).toBeVisible();
        await editor.focus();
        await page.keyboard.press("A");
        await page.keyboard.type("1");
        await page.keyboard.press("Escape");

        await page
            .getByRole("navigation", { name: "Application" })
            .getByRole("list", { name: "Open files" })
            .getByRole("link", { name: "b.ts", exact: true })
            .click();
        await expect(editor).toHaveText("beta");
        await editor.focus();
        await page.keyboard.press("A");
        await page.keyboard.type("2");
        await page.keyboard.press("Escape");
        await page.keyboard.type(":wall");
        await page.keyboard.press("Enter");

        // A file saved behind the shown one can break the project just as well, and the server
        // must know both new texts before it is told to check them.
        await expect
            .poll(async () =>
                (await agent.languageServerLogs(server.id)).lines.map(
                    (line) => line.text,
                ),
            )
            .toEqual(
                expect.arrayContaining([
                    "saved a.ts ending in alpha1",
                    "saved b.ts ending in beta2",
                ]),
            );
        // The report must not run ahead of the files on the device, which `cargo check` reads.
        expect(await fs.readFile(first.path, "utf8")).toBe("alpha1");
        expect(await fs.readFile(second.path, "utf8")).toBe("beta2");
    });

    test("gb returns from gd within a file and across files", async ({
        page,
    }) => {
        if (ctx === undefined) {
            throw new Error("expected the test directory to be set up");
        }

        const root = path.join(ctx.testDirPath, "jumps");
        const main = path.join(root, "main.ts");
        const other = path.join(root, "other.ts");
        const { agentId } = ctx;
        const agent = (await api.listAgents()).find(
            (entry) => entry.id === agentId,
        );

        if (agent === undefined) {
            throw new Error("The test device is not listed");
        }

        await createProject(root, {
            "main.ts": `start
nearThing();
farThing();
// nearThing -> ${main}:3
// farThing -> ${other}:2
`,
            "other.ts": `// first
export function farThing() {}
`,
        });
        // No open files, so both files are only read and lose their buffers when left.
        await api.updateUserState({
            state: { ...defaultUserState, vimMode: true },
        });
        const ts = premadeLanguageServer("typescript");

        if (ts === null) {
            throw new Error("Expected premade TypeScript config");
        }

        await agent.startLanguageServer(
            startRequest(ts, root, languageServerTimeouts(defaultUserState)),
        );

        await page.goto(deviceBrowserUrl(ctx.agentName, main));
        const editor = page.getByLabel("File editor", { exact: true });
        const caretLine = page.getByLabel("Editor caret line");
        await expect(statusButton(page, "Running")).toBeVisible();
        const url = page.url();
        await editor.focus();
        await page.keyboard.type("ggj");
        await expect(caretLine).toHaveText("2");
        await page.keyboard.type("gd");
        await expect(caretLine).toHaveText("3");
        await page.keyboard.type("gd");
        await expect(editor).toContainText("export function farThing");
        await expect(statusButton(page, "Running")).toBeVisible();
        await expect(editor).toBeFocused();

        await page.keyboard.type("gb");
        // The second jump crossed files, so its entry is left like with the browser's Back.
        await expect(page).toHaveURL(url);
        await expect(caretLine).toHaveText("3");
        // Without focus the next gb would need a click first.
        await expect(editor).toBeFocused();

        await page.keyboard.type("gb");
        // The first jump stayed in the file, so only the caret moves.
        await expect(caretLine).toHaveText("2");
        await expect(page).toHaveURL(url);

        await page.keyboard.type("gb");
        // With no jump left it must not leave the page the user came from.
        await expect(
            page.getByText("No definition jump to go back from"),
        ).toBeVisible();
        await expect(page).toHaveURL(url);

        await page.goForward();
        // Going back like the browser does keeps Forward working.
        await expect(editor).toContainText("export function farThing");
    });

    test("gb returns to the list gr opened", async ({ page }) => {
        if (ctx === undefined) {
            throw new Error("expected the test directory to be set up");
        }

        const root = path.join(ctx.testDirPath, "references");
        const main = path.join(root, "main.ts");
        const other = path.join(root, "other.ts");
        const { agentId } = ctx;
        const agent = (await api.listAgents()).find(
            (entry) => entry.id === agentId,
        );

        if (agent === undefined) {
            throw new Error("The test device is not listed");
        }

        await createProject(root, {
            "main.ts": `start
usedThing();
// usedThing used in ${main}:2
// usedThing used in ${other}:2
`,
            "other.ts": `// first
export function usedThing() {}
`,
        });
        await api.updateUserState({
            state: { ...defaultUserState, vimMode: true },
        });
        const ts = premadeLanguageServer("typescript");

        if (ts === null) {
            throw new Error("Expected premade TypeScript config");
        }

        await agent.startLanguageServer(
            startRequest(ts, root, languageServerTimeouts(defaultUserState)),
        );

        await page.goto(deviceBrowserUrl(ctx.agentName, main));
        const editor = page.getByLabel("File editor", { exact: true });
        const caretLine = page.getByLabel("Editor caret line");
        await expect(statusButton(page, "Running")).toBeVisible();
        const url = page.url();
        await editor.focus();
        await page.keyboard.type("ggj");
        await expect(caretLine).toHaveText("2");
        await page.keyboard.type("gr");
        const dialog = page.getByRole("dialog", {
            name: "References to usedThing",
        });
        await expect(dialog.getByRole("status")).toHaveText(
            "2 references in 2 files.",
        );

        const result = dialog.getByRole("link", {
            name: `Open ${other} at line 2`,
            exact: true,
        });
        await result.click();
        await expect(dialog).toBeHidden();
        await expect(editor).toContainText("export function usedThing");
        // The next Vim command must work without a click, although the dialog had the focus.
        await expect(editor).toBeFocused();

        await page.keyboard.type("gb");
        await expect(dialog).toBeVisible();
        await expect(page).toHaveURL(url);
        // The reader goes on with the next result from the one they opened.
        await expect(result).toBeFocused();

        await page.keyboard.press("Escape");
        await expect(dialog).toBeHidden();
        // Without the list the reader is where they asked for it.
        await expect(editor).toBeFocused();
        await expect(caretLine).toHaveText("2");
    });
});
