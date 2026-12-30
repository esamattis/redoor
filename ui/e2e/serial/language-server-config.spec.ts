// Runs serially because adding and removing language server configs mutates the shared user state.
import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { ApiClient } from "#ui/api-client";
import type { Agent } from "#ui/api-client";
import { defaultUserState } from "#ui/user-state";
import { expect, test } from "../fixtures";
import {
    API_BASE_URL,
    deviceBrowserUrl,
    setupTestDir,
    teardownTestDir,
} from "../helpers";
import type { TestContext } from "../helpers";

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

    const listServers = async () =>
        (await agent.listLanguageServers()).servers.filter((server) =>
            server.project_root.startsWith(ctx.testDirPath),
        );

    test.beforeAll(async () => {
        ctx = await setupTestDir("language-server-config");
        worktreesRoot = path.join(ctx.testDirPath, "worktrees");
        featARoot = path.join(worktreesRoot, "feat-a");
        featBRoot = path.join(worktreesRoot, "feat-b");

        for (const root of [featARoot, featBRoot]) {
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

    test.afterAll(async () => {
        if (agent !== undefined) {
            for (const server of await listServers()) {
                await agent.deleteLanguageServer(server.id);
            }
        }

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
});
