import fs from "node:fs/promises";
import path from "node:path";

import { ApiClient } from "#ui/api/api-client.ts";
import type { Agent } from "#ui/api/api-client.ts";
import { $ } from "zx";
import { expect, test } from "./fixtures";
import {
    API_BASE_URL,
    deviceBrowserUrl,
    encodeFilesystemPath,
    setupTestDir,
    teardownTestDir,
} from "./helpers";
import type { TestContext } from "./helpers";
import {
    clickWord,
    createProject,
    openMenuOn,
    pointOfWord,
    statusButton,
} from "./language-server-helpers";

test.describe.serial("Language servers", () => {
    let ctx: TestContext;
    let agent: Agent;
    let appRoot: string;
    let libraryRoot: string;

    /** The servers of this spec's projects, whatever else runs on the device. */
    const listServers = async () =>
        (await agent.listLanguageServers()).servers.filter((server) =>
            server.project_root.startsWith(ctx.testDirPath),
        );

    test.beforeAll(async () => {
        ctx = await setupTestDir("language-servers");
        appRoot = path.join(ctx.testDirPath, "app");
        libraryRoot = path.join(ctx.testDirPath, "library");
        const otherFile = path.join(appRoot, "other.ts");
        const libraryFile = path.join(libraryRoot, "library.ts");
        const deepFile = path.join(libraryRoot, "deep.ts");

        await createProject(appRoot, {
            "main.ts": `const BROKEN = 1;
otherThing();
libraryThing();
// otherThing -> ${otherFile}:3
// libraryThing -> ${libraryFile}:2
`,
            "other.ts": `// first
// second
export function otherThing() {}
`,
        });
        // A project of its own, so only the jump can keep its files on the first server.
        await createProject(libraryRoot, {
            "library.ts": `// a library outside the project
export function libraryThing() {
    deepThing();
}
// deepThing -> ${deepFile}:1
`,
            "deep.ts": `export function deepThing() {}
`,
        });

        const api = new ApiClient(API_BASE_URL);
        await api.login("test-user", "test-password");
        const found = (await api.listAgents()).find(
            (entry) => entry.id === ctx.agentId,
        );

        if (found === undefined) {
            throw new Error("The test device is not listed");
        }

        agent = found;
    });

    test.afterAll(async () => {
        // Setup may have failed before anything could start.
        if (agent !== undefined) {
            for (const server of await listServers()) {
                await agent.deleteLanguageServer(server.id);
            }
        }

        if (ctx !== undefined) {
            await teardownTestDir(ctx.testDirPath);
        }
    });

    test("suggests a found server and starts it only on request", async ({
        page,
    }) => {
        // Holds the server's indexing open until something is written to it.
        const progress = path.join(appRoot, "progress.fifo");
        await $`mkfifo ${progress}`;
        await page.goto(
            deviceBrowserUrl(ctx.agentName, path.join(appRoot, "main.ts")),
        );
        const banner = page.getByRole("region", { name: "Language server" });
        await expect(banner).toContainText("TypeScript language server found");
        // Opening a file of a checked-out repository must not run anything from it. The
        // suggestion shows that the editor has finished looking, so an automatic start would
        // be listed by now.
        expect(await listServers()).toEqual([]);

        await banner
            .getByRole("button", { name: "Start", exact: true })
            .click();
        await expect(statusButton(page, "Indexing 12/340 (3%)")).toBeVisible();
        // The offer is done, so the row must give its space back to the text.
        await expect(banner).toBeHidden();
        // One click starts one server, in the project it was offered for.
        expect(
            (await listServers()).map((server) => server.project_root),
        ).toEqual([appRoot]);

        const readiness = page.getByRole("status", {
            name: "Language server readiness",
        });
        // Screen readers hear that it begins, not every step of the progress.
        await expect(readiness).toHaveText("TypeScript is getting ready");
        // The toolbar says it without opening anything, as results are incomplete until then.
        await expect(
            statusButton(page, /^TypeScript language server/),
        ).toContainText("Indexing 12/340");

        const editor = page.getByLabel("File editor", { exact: true });
        await clickWord(page, editor, "otherThing");
        await page.keyboard.press("F12");
        // Without the reason, "nothing found" would look like the final answer.
        await expect(
            page.getByText(
                "TypeScript is still indexing, results may be incomplete",
            ),
        ).toBeVisible();

        await statusButton(page, /^TypeScript language server/).click();
        await page.getByRole("link", { name: "Logs and all servers" }).click();
        const activity = page.getByLabel("Activity");
        // The device's page explains the CPU use of a server the same way.
        await expect(activity).toHaveText("Indexing 12/340 (3%)");

        await page.goBack();
        await expect(statusButton(page, "Indexing 12/340 (3%)")).toBeVisible();
        await fs.writeFile(progress, "done");
        await fs.rm(progress);
        await expect(statusButton(page, "Running")).toBeVisible();
        await expect(
            statusButton(page, /^TypeScript language server/),
        ).toHaveText("");
        // Ready is what a user waits for, so the end is announced too.
        await expect(readiness).toHaveText("TypeScript is ready");
    });

    test("shows problems, hover information and completions", async ({
        page,
    }) => {
        await page.goto(
            deviceBrowserUrl(ctx.agentName, path.join(appRoot, "main.ts")),
        );
        // A reload attaches to the running server without asking to start it again.
        await expect(statusButton(page, "Running")).toBeVisible();
        const editor = page.getByLabel("File editor", { exact: true });

        await expect(async () => {
            const menu = await openMenuOn(page, editor, "BROKEN");
            await menu
                .getByRole("button", { name: "Show hover information" })
                .click();
            const tooltip = page.getByRole("tooltip");
            // Phones cannot hover, so the menu shows both the problem and the documentation.
            await expect(tooltip).toContainText("Fake problem", {
                timeout: 2000,
            });
            await expect(tooltip).toContainText("Fake hover in main.ts");
        }).toPass();
        await page.keyboard.press("Escape");
        // Escape is how a keyboard user gets the covered text back.
        await expect(page.getByRole("tooltip")).toBeHidden();

        await editor.press("ControlOrMeta+End");
        await editor.pressSequentially("fakeC");
        // Completions come from the server, which is the only place that knows this word.
        await expect(
            page.getByRole("option", { name: "fakeCompletion" }),
        ).toBeVisible();
        await page.keyboard.press("Escape");

        const [server] = await listServers();

        if (server === undefined) {
            throw new Error("The server is not listed");
        }

        // Saving right after typing, so the edit is still waiting to be sent.
        await editor.pressSequentially("X");
        await page.keyboard.press("ControlOrMeta+s");
        // rust-analyzer only checks a project when told of a save, and it must know the saved
        // text by then.
        await expect
            .poll(async () =>
                (await agent.languageServerLogs(server.id)).lines.map(
                    (line) => line.text,
                ),
            )
            .toContain("saved main.ts ending in fakeCX");
    });

    test("goes to definitions in other files on the same server", async ({
        page,
    }) => {
        await page.goto(
            deviceBrowserUrl(ctx.agentName, path.join(appRoot, "main.ts")),
        );
        await expect(statusButton(page, "Running")).toBeVisible();
        const editor = page.getByLabel("File editor", { exact: true });
        await clickWord(page, editor, "otherThing");
        await page.keyboard.press("F12");
        // The position in the URL makes Back return to where the jump began.
        await expect(page).toHaveURL(
            new RegExp(
                `${encodeFilesystemPath(path.join(appRoot, "other.ts"))}(\\?[^#]*)?#L3C\\d+$`,
            ),
        );
        await expect(editor).toContainText("export function otherThing");
        await expect(page.getByLabel("Editor caret line")).toHaveText("3");

        await page.goBack();
        await expect(editor).toContainText("libraryThing();");
        // The caret starts elsewhere, so the jump can only be about the clicked word.
        await clickWord(page, editor, "BROKEN");
        const point = await pointOfWord(editor, "otherThing");
        const link = editor.getByRole("link", {
            name: "otherThing",
            exact: true,
        });
        await page.mouse.move(point.x, point.y);
        await page.keyboard.down("ControlOrMeta");
        // The pointer already rests on the word, so the key alone must reveal the link.
        await expect(link).toBeVisible();
        await page.keyboard.up("ControlOrMeta");
        // Without the key a click only places the caret, so it must not look like a link.
        await expect(link).toBeHidden();
        await page.keyboard.down("ControlOrMeta");
        await clickWord(page, editor, "otherThing");
        await page.keyboard.up("ControlOrMeta");
        // The same jump as with F12, without placing the caret first.
        await expect(editor).toContainText("export function otherThing");

        await page.goBack();
        await expect(editor).toContainText("libraryThing();");
        // Back returns to the clicked word's line, not to where the caret was before.
        await expect(page.getByLabel("Editor caret line")).toHaveText("2");
        const menu = await openMenuOn(page, editor, "libraryThing");
        await menu.getByRole("button", { name: "Go to definition" }).click();
        await expect(editor).toContainText("a library outside the project");
        // The library has a server of its own to find, but only the project's server knows how
        // it is used there.
        await expect(statusButton(page, "Running")).toBeVisible();

        /** Asks for hover information in the library. */
        const expectHover = async (word: string, text: string) => {
            await expect(async () => {
                const hoverMenu = await openMenuOn(page, editor, word);
                await hoverMenu
                    .getByRole("button", { name: "Show hover information" })
                    .click();
                await expect(page.getByRole("tooltip")).toContainText(text, {
                    timeout: 2000,
                });
            }).toPass();
        };

        await expectHover("libraryThing", "Fake hover in library.ts");
        const banner = page.getByRole("region", { name: "Language server" });
        // Offering a second server here would be wrong while the first one answers.
        await expect(banner).toBeHidden();

        await page.reload();
        await expect(statusButton(page, "Running")).toBeVisible();
        // The tab remembers where the file was reached from.
        await expectHover("libraryThing", "Fake hover in library.ts");
        await expect(banner).toBeHidden();

        await page.keyboard.press("Escape");
        await clickWord(page, editor, "deepThing");
        await page.keyboard.press("F12");
        await expect(editor).toContainText("export function deepThing");
        await page.goBack();
        await expect(editor).toContainText("a library outside the project");
        // The library was only opened for reading, so nothing but the history entry knows that
        // the jump began here, below the line its link points to.
        await expect(page.getByLabel("Editor caret line")).toHaveText("3");
        // The reader's own place is not a search hit, so it is not selected.
        await expect(page.getByLabel("Editor selected text")).toBeHidden();

        await page.goForward();
        await expect(editor).toContainText("export function deepThing");
        // A jump from a file outside the project carries the server on.
        await expect(statusButton(page, "Running")).toBeVisible();
        expect(
            (await listServers()).map((server) => server.project_root),
        ).toEqual([appRoot]);
    });

    test("moves between two windows only when asked", async ({
        page,
        context,
    }) => {
        const url = deviceBrowserUrl(
            ctx.agentName,
            path.join(appRoot, "main.ts"),
        );
        const second = await context.newPage();
        const banner = page.getByRole("region", { name: "Language server" });
        const secondBanner = second.getByRole("region", {
            name: "Language server",
        });

        await page.goto(url);
        await expect(statusButton(page, "Running")).toBeVisible();
        await second.goto(url);
        // A server serves one window, and opening another must not disturb the first.
        await expect(secondBanner).toContainText("In use in another window");
        await expect(statusButton(page, "Running")).toBeVisible();

        await secondBanner.getByRole("button", { name: "Take over" }).click();
        await expect(statusButton(second, "Running")).toBeVisible();
        // The first window says why its marks and completions are gone.
        await expect(banner).toContainText("Taken over by another window");

        await banner.getByRole("button", { name: "Take over" }).click();
        await expect(statusButton(page, "Running")).toBeVisible();
        await expect(secondBanner).toContainText(
            "Taken over by another window",
        );
        // Moving it around never starts another one.
        expect(await listServers()).toHaveLength(1);
    });

    test("shows the server on the device's page and stops it", async ({
        page,
    }) => {
        const mainUrl = deviceBrowserUrl(
            ctx.agentName,
            path.join(appRoot, "main.ts"),
        );
        await page.goto(mainUrl);
        await statusButton(page, "Running").click();
        await page.getByRole("link", { name: "Logs and all servers" }).click();

        const card = page.getByRole("article", {
            name: `TypeScript in ${appRoot}`,
        });
        await expect(card.getByRole("status")).toHaveText("Running");
        // The indexing of the first test ended long ago.
        await expect(card.getByLabel("Activity")).toBeHidden();
        // The version comes from the server itself, which proves that it was asked.
        await expect(card).toContainText("7.9.9-fake");
        // Usage is why the page exists: a forgotten server still costs memory and CPU.
        await expect(card.getByLabel("Usage")).toContainText(/\d MB/);
        await expect(card.getByLabel("Usage")).toContainText(/% of a core/);
        await expect(page.getByRole("log")).toContainText(
            "fake server says hello on stderr",
        );

        await card.getByRole("button", { name: "Stop" }).click();
        await expect(card.getByRole("status")).toContainText("Stopped");
        // Its log stays readable, because it explains why a server is gone.
        await expect(page.getByRole("log")).toContainText(
            "fake server says hello on stderr",
        );

        await page.goto(mainUrl);
        const banner = page.getByRole("region", { name: "Language server" });
        // The editor says what happened and leaves starting again to the user.
        await expect(banner).toContainText("Stopped on request");
        await expect(
            banner.getByRole("button", { name: "Start", exact: true }),
        ).toBeVisible();
        expect(
            (await listServers()).map((server) => server.status.type),
        ).toEqual(["stopped"]);

        // Starting from the editor gives a new run in place of the stopped one.
        await banner
            .getByRole("button", { name: "Start", exact: true })
            .click();
        await expect(statusButton(page, "Running")).toBeVisible();
        await statusButton(page, "Running").click();
        await page.getByRole("button", { name: "Stop", exact: true }).click();
        // Stopping in the editor reports the reason there without a reload.
        await expect(banner).toContainText("Stopped on request");
    });

    test("explains an agent that is too old for language servers", async ({
        page,
    }) => {
        // What an agent of an earlier release answers to a command it does not know.
        await page.route("**/language-servers{,/discover}", (route) =>
            route.fulfill({
                status: 400,
                json: {
                    error: "Agent could not parse command: unknown variant",
                },
            }),
        );
        // The menu needs both answers to know that the agent is too old.
        const refused = Promise.all([
            page.waitForResponse("**/language-servers/discover"),
            page.waitForResponse("**/language-servers"),
        ]);
        await page.goto(
            deviceBrowserUrl(ctx.agentName, path.join(appRoot, "main.ts")),
        );
        await refused;
        await expect(
            page.getByLabel("File editor", { exact: true }),
        ).toContainText("libraryThing();");
        // Every opened file would nag about something the user did not ask for.
        await expect(page.getByRole("alert")).toBeHidden();
        await expect(
            page.getByRole("button", { name: /language server/i }),
        ).toBeHidden();

        await page.getByRole("link", { name: "Language servers" }).click();
        // Here the user asked, so the page says what to do about it.
        await expect(
            page.getByRole("heading", { name: "The agent must be upgraded" }),
        ).toBeVisible();
    });
});
