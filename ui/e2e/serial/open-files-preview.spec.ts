// Serial: replaces the shared user settings' open files list to verify preview cap and eviction.
import fs from "node:fs/promises";
import path from "node:path";
import { expect, test } from "../fixtures";

import { ApiClient } from "#ui/api/api-client.ts";
import { defaultUserState } from "#ui/state/user-state.ts";
import {
    API_BASE_URL,
    WEB_BASE_URL,
    encodeFilesystemPath,
    setupTestDir,
    teardownTestDir,
} from "../helpers";
import type { TestContext } from "../helpers";

test.describe.serial("Preview open files", () => {
    let ctx: TestContext;
    let api: ApiClient;

    test.beforeAll(async () => {
        ctx = await setupTestDir("open-files-preview");
        api = new ApiClient(API_BASE_URL);
        await api.login("test-user", "test-password");
    });

    test.afterAll(async () => {
        await api.updateUserState({ state: defaultUserState });
        await teardownTestDir(ctx.testDirPath);
    });

    test("caps preview open files at 5, evicts the oldest preview first, and closes active previews cleanly", async ({
        page,
    }) => {
        await api.updateUserState({ state: defaultUserState });

        const names = [
            "preview-1.txt",
            "preview-2.txt",
            "preview-3.txt",
            "preview-4.txt",
            "preview-5.txt",
            "preview-6.txt",
            "preview-7.txt",
        ];

        for (const name of names) {
            await fs.writeFile(
                path.join(ctx.testDirPath, name),
                `content of ${name}`,
            );
        }

        const openFiles = page
            .getByRole("navigation", { name: "Application" })
            .getByRole("list", { name: "Open files" });

        const rowFor = (name: string) =>
            openFiles.getByRole("listitem", {
                name: `Open file ${name} on ${ctx.agentName}`,
            });

        const visit = async (name: string) => {
            const filePath = path.join(ctx.testDirPath, name);
            const saved = page.waitForResponse(
                (response) =>
                    response.request().method() === "PUT" &&
                    response.url().includes("/api/v1/user/state"),
            );

            await page.goto(
                `${WEB_BASE_URL}/agents/${ctx.agentName}/browser/${encodeFilesystemPath(filePath)}`,
            );
            await expect(rowFor(name)).toBeVisible();
            await saved;
        };

        // Open a preview and promote it via sidebar double-click so it is exempt from the cap.
        await visit("preview-1.txt");
        await expect(rowFor("preview-1.txt")).toHaveAttribute(
            "data-preview",
            "true",
        );
        const promoted = page.waitForResponse(
            (response) =>
                response.request().method() === "PUT" &&
                response.url().includes("/api/v1/user/state"),
        );
        await rowFor("preview-1.txt").dblclick();
        await expect(rowFor("preview-1.txt")).not.toHaveAttribute(
            "data-preview",
            "true",
        );
        await promoted;

        for (const name of [
            "preview-2.txt",
            "preview-3.txt",
            "preview-4.txt",
            "preview-5.txt",
            "preview-6.txt",
        ]) {
            await visit(name);
            await expect(rowFor(name)).toHaveAttribute("data-preview", "true");
        }

        // 1 pinned + 5 previews all stay listed.
        await expect(openFiles.getByRole("listitem")).toHaveCount(6);

        // Opening a 6th preview evicts preview-2.txt (the oldest preview), keeping preview-1.txt (pinned).
        await visit("preview-7.txt");
        await expect(openFiles.getByRole("listitem")).toHaveCount(6);
        await expect(rowFor("preview-1.txt")).toBeVisible();
        await expect(rowFor("preview-2.txt")).toHaveCount(0);
        await expect(rowFor("preview-7.txt")).toHaveAttribute(
            "data-preview",
            "true",
        );

        // Closing the active preview navigates to its directory and must not re-open it.
        await rowFor("preview-7.txt")
            .getByRole("button", { name: "Close open file preview-7.txt" })
            .click();
        await expect(rowFor("preview-7.txt")).toHaveCount(0);
        await expect(page).toHaveURL(
            `${WEB_BASE_URL}/agents/${ctx.agentName}/browser/${encodeFilesystemPath(ctx.testDirPath)}`,
        );
        await expect(openFiles.getByRole("listitem")).toHaveCount(5);
    });
});
