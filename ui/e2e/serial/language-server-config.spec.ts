// Runs serially because adding and removing language server configs mutates the shared user state.
import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { ApiClient } from "#ui/api/api-client.ts";
import type { Agent } from "#ui/api/api-client.ts";
import { defaultUserState, userStateSchema } from "#ui/state/user-state.ts";
import { premadeLanguageServer } from "#ui/state/language-server-schema.ts";
import type { LanguageServerConfig } from "#ui/state/language-server-schema.ts";
import { expect, test } from "../fixtures";
import {
    API_BASE_URL,
    deviceBrowserUrl,
    setupTestDir,
    teardownTestDir,
} from "../helpers";
import type { TestContext } from "../helpers";
import { openMenuOn } from "../language-server-helpers";

const FAKE_SERVER = fileURLToPath(
    new URL("../fake-language-server.mjs", import.meta.url),
);

test.describe.serial("Custom language server configuration", () => {
    let ctx: TestContext;
    let api: ApiClient;
    let agent: Agent;
    let worktreesRoot: string;
    let featARoot: string;
    let featBRoot: string;
    let groupsRoot: string;

    const listServers = async () =>
        (await agent.listLanguageServers()).servers.filter((server) =>
            server.project_root.startsWith(ctx.testDirPath),
        );

    test.beforeAll(async () => {
        ctx = await setupTestDir("language-server-config");
        worktreesRoot = path.join(ctx.testDirPath, "worktrees");
        featARoot = path.join(worktreesRoot, "feat-a");
        featBRoot = path.join(worktreesRoot, "feat-b");

        groupsRoot = path.join(ctx.testDirPath, "groups");

        for (const root of [featARoot, featBRoot, groupsRoot]) {
            await fs.mkdir(root, { recursive: true });
            await fs.writeFile(path.join(root, "custom.root"), "");
            await fs.writeFile(
                path.join(root, "run-lsp"),
                `#!/bin/sh
exec "${process.execPath}" "${FAKE_SERVER}" "$@"
`,
                { mode: 0o755 },
            );
            await fs.writeFile(
                path.join(root, "main.foo"),
                "const BROKEN = 1;\n",
            );
        }

        api = new ApiClient(API_BASE_URL);
        await api.login("test-user", "test-password");
        const found = (await api.listAgents()).find(
            (entry) => entry.id === ctx.agentId,
        );

        if (found === undefined) {
            throw new Error("The test device is not listed");
        }

        agent = found;
    });

    test.afterEach(async () => {
        // The agent runs only a few servers at once, which one test must not take from the next.
        for (const server of await listServers()) {
            await agent.deleteLanguageServer(server.id);
        }
    });

    test.afterAll(async () => {
        if (api !== undefined) {
            await api.updateUserState({ state: defaultUserState });
        }

        if (ctx !== undefined) {
            await teardownTestDir(ctx.testDirPath);
        }
    });

    test("adds a subtree-scoped custom server from any file, runs per-worktree instances, and manages it in Preferences", async ({
        page,
    }) => {
        await page.goto(
            deviceBrowserUrl(ctx.agentName, path.join(featARoot, "main.foo")),
        );

        // Even an unknown file type has the language server menu so users can add a custom server.
        const unconfiguredButton = page.getByRole("button", {
            name: "Language server: Not configured",
        });
        await expect(unconfiguredButton).toBeVisible();
        await unconfiguredButton.click();
        await page.getByRole("button", { name: "Add language server" }).click();

        const dialog = page.getByRole("dialog", {
            name: "Add language server",
        });
        await expect(dialog).toBeVisible();
        // The file's extension is pre-populated.
        await expect(dialog.getByLabel("Languages")).toHaveValue("foo=foo");

        await dialog.getByLabel("Name").fill("FooLSP");
        // Widen the scope from feat-a to the parent worktrees directory with one click.
        await dialog.getByRole("button", { name: worktreesRoot }).click();
        await expect(dialog.getByLabel("Path prefix")).toHaveValue(
            worktreesRoot,
        );
        await dialog.getByLabel("Command").fill("./run-lsp");
        await dialog.getByLabel("Root markers").fill("custom.root");

        const saved = page.waitForResponse(
            (response) =>
                response.url().endsWith("/api/v1/user/state") &&
                response.request().method() === "PUT",
        );
        await dialog.getByRole("button", { name: "Save", exact: true }).click();
        await saved;
        await expect(dialog).toBeHidden();

        // Discovery runs with the new config and offers to start FooLSP in feat-a.
        const banner = page.getByRole("region", { name: "Language server" });
        await expect(banner).toContainText("FooLSP language server found");
        await banner
            .getByRole("button", { name: "Start", exact: true })
            .click();
        await expect(
            page.getByRole("button", {
                name: "FooLSP language server: Running",
            }),
        ).toBeVisible();

        // Sibling worktree under the same scope inherits the config and gets its own server root.
        await page.goto(
            deviceBrowserUrl(ctx.agentName, path.join(featBRoot, "main.foo")),
        );
        await expect(banner).toContainText("FooLSP language server found");
        await banner
            .getByRole("button", { name: "Start", exact: true })
            .click();
        await expect(
            page.getByRole("button", {
                name: "FooLSP language server: Running",
            }),
        ).toBeVisible();

        expect(
            (await listServers()).map((server) => server.project_root).sort(),
        ).toEqual([featARoot, featBRoot].sort());

        // Preferences lists and manages the saved scoped config.
        await page.goto(`${API_BASE_URL}/settings/preferences`);
        const configCard = page.getByRole("article", {
            name: `FooLSP (${ctx.agentName}: ${worktreesRoot})`,
        });
        await expect(configCard).toBeVisible();

        const deleted = page.waitForResponse(
            (response) =>
                response.url().endsWith("/api/v1/user/state") &&
                response.request().method() === "PUT",
        );
        await configCard.getByRole("button", { name: "Delete" }).click();
        await deleted;
        await expect(configCard).toBeHidden();
    });

    test("uses a config that is limited to a directory below the project root", async ({
        page,
    }) => {
        const root = path.join(ctx.testDirPath, "nested");
        const source = path.join(root, "src");
        await fs.mkdir(source, { recursive: true });
        await fs.writeFile(path.join(root, "custom.root"), "");
        await fs.writeFile(path.join(source, "main.foo"), "");

        await page.goto(
            deviceBrowserUrl(ctx.agentName, path.join(source, "main.foo")),
        );
        await page
            .getByRole("button", { name: "Language server: Not configured" })
            .click();
        await page.getByRole("button", { name: "Add language server" }).click();
        const dialog = page.getByRole("dialog", {
            name: "Add language server",
        });
        // The suggested scope is the file's directory, although the marker is above it.
        await expect(dialog.getByLabel("Path prefix")).toHaveValue(source);
        await dialog.getByLabel("Name").fill("Nested");
        await dialog.getByLabel("Command").fill(`${process.execPath}
${FAKE_SERVER}`);
        await dialog.getByLabel("Root markers").fill("custom.root");
        await dialog.getByRole("button", { name: "Save", exact: true }).click();
        await page
            .getByRole("region", { name: "Language server" })
            .getByRole("button", { name: "Start", exact: true })
            .click();
        await expect(
            page.getByRole("button", {
                name: "Nested language server: Running",
            }),
        ).toBeVisible();

        /** The project's only live run. */
        const liveRun = async () =>
            (await listServers()).find(
                (server) =>
                    server.project_root === root &&
                    server.status.type === "running",
            );

        const first = await liveRun();
        expect(first).toBeDefined();

        await page.goto(
            `${API_BASE_URL}/agents/${ctx.agentName}/language-servers`,
        );
        await page
            .getByRole("article", { name: `Nested in ${root}` })
            .first()
            .getByRole("button", { name: "Restart" })
            .click();
        await expect
            .poll(async () => {
                const run = await liveRun();

                return run !== undefined && run.id !== first?.id
                    ? run.config_path
                    : null;
            })
            // The new run comes from the saved config and can be restarted again.
            .toBe(source);

        const second = await liveRun();

        if (second === undefined) {
            throw new Error("The restarted server is gone");
        }

        /** What the server says about the documents it is sent. */
        const closedFiles = async () =>
            (await agent.languageServerLogs(second.id)).lines.filter(
                (line) => line.text === "closed main.foo",
            ).length;

        await page.goto(
            deviceBrowserUrl(ctx.agentName, path.join(source, "main.foo")),
        );
        await page
            .getByRole("button", { name: "Nested language server: Running" })
            .click();
        const closedBefore = await closedFiles();
        await page.getByRole("link", { name: "Logs and all servers" }).click();
        await page
            .getByRole("article", {
                name: `Nested (${ctx.agentName}: ${source})`,
            })
            .getByRole("button", { name: "Delete" })
            .click();
        // Without its configuration a new run would lack its command and settings.
        await expect(
            page
                .getByRole("article", { name: `Nested in ${root}` })
                .first()
                .getByRole("button", { name: "Restart" }),
        ).toBeDisabled();
        await page.goBack();
        await expect(
            page.getByRole("button", {
                name: "Language server: Not configured",
            }),
        ).toBeVisible();
        // The file must not go on being sent to a server the editor says it does not have.
        await expect.poll(closedFiles).toBe(closedBefore + 1);
    });

    test("edits saved configs without losing another one", async ({ page }) => {
        const rust = premadeLanguageServer("rust_analyzer");
        const gopls = premadeLanguageServer("gopls");

        if (rust === null || gopls === null) {
            throw new Error("Missing premade language server configs");
        }

        const scoped = path.join(ctx.testDirPath, "scoped");
        const forDevice = {
            ...rust,
            agentId: ctx.agentId,
            env: { LEVEL: "device" },
        };
        const forDirectory = {
            ...rust,
            agentId: ctx.agentId,
            path: scoped,
            env: { LEVEL: "directory" },
        };
        await api.updateUserState({
            state: {
                ...defaultUserState,
                languageServers: [
                    forDevice,
                    forDirectory,
                    { ...gopls, env: { LEVEL: "account" } },
                ],
            },
        });

        /** The saved configs of a server as scope and environment. */
        const saved = async (id: string) =>
            userStateSchema
                .parse((await api.getUserState()).state)
                .languageServers.filter((config) => config.id === id)
                .map((config) => [config.agentId, config.path, config.env]);

        await page.goto(
            `${API_BASE_URL}/agents/${ctx.agentName}/language-servers`,
        );
        const device = page.getByRole("article", {
            name: `rust-analyzer (Device: ${ctx.agentName})`,
        });
        await expect(device).toBeVisible();
        // Configuring the default for a device that has an override would replace that.
        await expect(
            page.getByRole("article", {
                name: "rust-analyzer (Built-in default)",
            }),
        ).toBeHidden();

        await page
            .getByRole("article", {
                name: `rust-analyzer (${ctx.agentName}: ${scoped})`,
            })
            .getByRole("button", { name: "Edit" })
            .click();
        const rustDialog = page.getByRole("dialog", {
            name: "rust-analyzer language server",
        });
        await rustDialog.getByLabel("Applies to").selectOption("Entire device");
        await rustDialog
            .getByRole("button", { name: "Save", exact: true })
            .click();
        await expect(rustDialog.getByRole("alert")).toContainText(
            "already has a saved configuration for this scope",
        );
        await rustDialog
            .getByLabel("Applies to")
            .selectOption("Directory prefix");
        await rustDialog.getByLabel("Environment").fill("LEVEL=edited");
        await rustDialog
            .getByRole("button", { name: "Save", exact: true })
            .click();
        await expect(rustDialog).toBeHidden();
        // The refused save left the device's config alone, and the corrected one was saved.
        await expect
            .poll(() => saved("rust_analyzer"))
            .toEqual([
                [ctx.agentId, null, { LEVEL: "device" }],
                [ctx.agentId, scoped, { LEVEL: "edited" }],
            ]);

        await page
            .getByRole("article", { name: "gopls (Account-wide)" })
            .getByRole("button", { name: "Edit" })
            .click();
        const goDialog = page.getByRole("dialog", {
            name: "gopls language server",
        });
        await goDialog.getByLabel("Applies to").selectOption("Entire device");
        await goDialog
            .getByRole("button", { name: "Save", exact: true })
            .click();
        await expect(goDialog).toBeHidden();
        // The device's own page is where it was opened, so that device is meant.
        await expect
            .poll(() => saved("gopls"))
            .toEqual([[ctx.agentId, null, { LEVEL: "account" }]]);
    });

    test("keeps the server of a reference that is opened in the background", async ({
        page,
    }) => {
        const root = path.join(ctx.testDirPath, "references");
        const library = path.join(ctx.testDirPath, "library", "library.foo");
        await fs.mkdir(root, { recursive: true });
        await fs.mkdir(path.dirname(library), { recursive: true });
        await fs.writeFile(
            path.join(root, "main.foo"),
            `sharedThing();
// sharedThing used in ${library}:1
`,
        );
        await fs.writeFile(library, "sharedThing();");
        await api.updateUserState({
            state: {
                ...defaultUserState,
                languageServers: [
                    {
                        id: "finder",
                        name: "Finder",
                        group: null,
                        agentId: ctx.agentId,
                        path: root,
                        command: [process.execPath, FAKE_SERVER],
                        languages: { foo: "foo" },
                        rootMarkers: [],
                        settingsSections: [],
                        watchFiles: false,
                        suggest: true,
                        env: {},
                        settings: null,
                    },
                ],
            },
        });

        await page.goto(
            deviceBrowserUrl(ctx.agentName, path.join(root, "main.foo")),
        );
        await page
            .getByRole("region", { name: "Language server" })
            .getByRole("button", { name: "Start", exact: true })
            .click();
        const running = page.getByRole("button", {
            name: "Finder language server: Running",
        });
        await expect(running).toBeVisible();
        const menu = await openMenuOn(
            page,
            page.getByLabel("File editor", { exact: true }),
            "sharedThing",
        );
        await menu.getByRole("button", { name: "Show references" }).click();
        const references = page.getByRole("dialog", {
            name: "References to sharedThing",
        });
        await references
            .getByRole("button", {
                name: "Open library.foo at line 1 in the background",
            })
            .click();
        await references
            .getByRole("button", { name: "Close references" })
            .click();
        await page
            .getByRole("navigation", { name: "Application" })
            .getByRole("list", { name: "Open files" })
            .getByRole("link", { name: "library.foo", exact: true })
            .click();
        await expect(page).toHaveURL(/library\.foo/);
        // No configuration covers the file, so only the server that found it knows it.
        await expect(running).toBeVisible();
    });

    test("starts servers with the limits chosen in Preferences", async ({
        page,
    }) => {
        const limitsRoot = path.join(ctx.testDirPath, "limits");
        await fs.mkdir(limitsRoot);
        await fs.writeFile(path.join(limitsRoot, "custom.root"), "");
        await fs.writeFile(path.join(limitsRoot, "main.foo"), "");
        await api.updateUserState({
            state: {
                ...defaultUserState,
                languageServers: [
                    {
                        id: "limits",
                        name: "Limits",
                        group: null,
                        agentId: ctx.agentId,
                        path: limitsRoot,
                        command: [process.execPath, FAKE_SERVER],
                        languages: { foo: "foo" },
                        rootMarkers: ["custom.root"],
                        settingsSections: [],
                        watchFiles: false,
                        suggest: true,
                        env: {},
                        settings: null,
                    },
                ],
            },
        });

        await page.goto(`${API_BASE_URL}/settings/preferences`);
        await page.getByLabel("Stop when unused for").selectOption("4 hours");
        await page
            .getByLabel("Stop without an open editor after")
            .selectOption("Never");
        // Both choices must be saved before the page is left.
        await expect
            .poll(async () => (await api.getUserState()).state)
            .toMatchObject({
                languageServerIdleMinutes: 240,
                languageServerDetachedMinutes: null,
            });

        await page.goto(
            deviceBrowserUrl(ctx.agentName, path.join(limitsRoot, "main.foo")),
        );
        await page
            .getByRole("region", { name: "Language server" })
            .getByRole("button", { name: "Start", exact: true })
            .click();
        await expect(
            page.getByRole("button", {
                name: "Limits language server: Running",
            }),
        ).toBeVisible();

        // The agent enforces the limits, so it has to know the user's choice.
        expect(
            (await listServers()).find(
                (server) => server.project_root === limitsRoot,
            )?.timeouts,
        ).toEqual({ idle_minutes: 240, detached_minutes: null });
    });

    test("runs companions side by side and one server of a group at a time", async ({
        page,
    }) => {
        /** A configuration of the scripted server under a name of its own. */
        const config = (
            name: string,
            group: string | null,
            command: string,
        ): LanguageServerConfig => ({
            id: name.toLowerCase(),
            name,
            group,
            agentId: ctx.agentId,
            path: groupsRoot,
            command: [command],
            languages: { foo: "foo" },
            rootMarkers: ["custom.root"],
            settingsSections: [],
            watchFiles: false,
            suggest: true,
            env: {},
            settings: null,
        });

        await api.updateUserState({
            state: {
                ...defaultUserState,
                languageServers: [
                    config("Missing", "foo", "./not-installed"),
                    config("Alpha", "foo", "./run-lsp"),
                    config("Beta", "foo", "./run-lsp"),
                    config("Linter", null, "./run-lsp"),
                ],
            },
        });

        /** The names of the servers that run in the project. */
        const liveNames = async () =>
            (await listServers())
                .filter(
                    (server) =>
                        server.project_root === groupsRoot &&
                        server.status.type !== "stopped",
                )
                .map((server) => server.name)
                .sort();

        await page.goto(
            deviceBrowserUrl(ctx.agentName, path.join(groupsRoot, "main.foo")),
        );
        const banner = page.getByRole("region", { name: "Language server" });
        // The preferred server is not installed, so the next one of its group is offered, and
        // only one of the group although two would work.
        await expect(banner).toContainText(
            "Alpha and Linter language servers found",
        );
        await banner.getByRole("button", { name: "Start Alpha" }).click();
        // The offer shrinks to what is left instead of disappearing with the first start.
        await expect(banner).toContainText("Linter language server found");
        await banner
            .getByRole("button", { name: "Start", exact: true })
            .click();
        await expect(banner).toBeHidden();

        /** The toolbar's button while both servers have the given states. */
        const button = (states: string) =>
            page.getByRole("button", { name: `Language servers: ${states}` });

        await expect(button("Alpha: Running, Linter: Running")).toBeVisible();
        expect(await liveNames()).toEqual(["Alpha", "Linter"]);

        // Each server reports the same problem once, and neither report replaces the other.
        const editor = page.getByLabel("File editor", { exact: true });
        await expect(async () => {
            await page.keyboard.press("Escape");
            const menu = await openMenuOn(page, editor, "BROKEN");
            await menu
                .getByRole("button", { name: "Show hover information" })
                .click();
            const tooltip = page.getByRole("tooltip");
            await expect(tooltip.getByText("Fake problem")).toHaveCount(2, {
                timeout: 2000,
            });
            await expect(tooltip.getByText("Fake hover")).toHaveCount(2);
        }).toPass();
        await page.keyboard.press("Escape");

        await button("Alpha: Running, Linter: Running").click();
        const alpha = page.getByRole("group", { name: "Alpha" });
        await expect(
            alpha.getByRole("button", { name: "Use Beta instead" }),
        ).toBeVisible();
        // A server that is not installed cannot take over.
        await expect(alpha.getByText("Use Missing instead")).toBeHidden();
        await alpha.getByRole("button", { name: "Use Beta instead" }).click();
        await expect(button("Beta: Running, Linter: Running")).toBeVisible();
        // The switch ends the server it replaces and leaves the companion alone.
        expect(await liveNames()).toEqual(["Beta", "Linter"]);

        await page.reload();
        // The choice lasts although the other server is preferred by the configuration.
        await button("Beta: Running, Linter: Running").click();
        const linter = page.getByRole("group", { name: "Linter" });
        await linter.getByRole("button", { name: "Stop" }).click();
        await expect(
            button("Beta: Running, Linter: Stopped on request"),
        ).toBeVisible();
        // Each server is stopped on its own.
        expect(await liveNames()).toEqual(["Beta"]);

        await button("Beta: Running").click();
        await page
            .getByRole("group", { name: "Beta" })
            .getByRole("button", { name: "Configure" })
            .click();
        await expect(
            page
                .getByRole("dialog", { name: "Beta language server" })
                .getByLabel("Group"),
        ).toHaveValue("foo");
    });
});
