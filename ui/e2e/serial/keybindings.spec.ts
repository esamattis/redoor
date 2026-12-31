// Serial: changes the shared user settings, whose shortcuts every other spec relies on.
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

test.describe.serial("Customized keyboard shortcuts", () => {
    let ctx: TestContext;
    let api: ApiClient;

    test.beforeAll(async () => {
        ctx = await setupTestDir("keybindings");
        api = new ApiClient(API_BASE_URL);
        await api.login("test-user", "test-password");
    });

    test.beforeEach(async () => {
        await api.updateUserState({ state: defaultUserState });
    });

    test.afterAll(async () => {
        await api.updateUserState({ state: defaultUserState });
        await teardownTestDir(ctx.testDirPath);
    });

    test("records a shortcut that replaces the default key", async ({
        page,
    }) => {
        await page.goto(`${WEB_BASE_URL}/settings/preferences`);

        const row = page.getByRole("listitem", {
            name: "New directory",
            exact: true,
        });

        await row
            .getByRole("button", { name: "Change d", exact: true })
            .click();

        const dialog = page.getByRole("dialog", { name: "New directory" });
        const recorded = dialog.getByRole("status", {
            name: "Recorded shortcut",
        });

        await expect(recorded).toHaveText("Waiting for a key...");
        // Ctrl+K opens the search elsewhere, so this shows the recorder takes existing keys.
        await page.keyboard.press("Control+k");
        await expect(recorded).toHaveText("Ctrl+K");
        // Taking a key from another command must not come as a surprise.
        await expect(dialog.getByRole("alert")).toContainText("Search device");

        await page.keyboard.press("Alt+n");
        // Pressing again corrects a wrong key without starting over.
        await expect(recorded).toHaveText("Alt+N");
        // A free key takes nothing from anyone.
        await expect(dialog.getByRole("alert")).toHaveCount(0);
        // Enter saves, since a recorded key moves focus to the save button.
        await page.keyboard.press("Enter");
        await expect(dialog).toBeHidden();

        // The shortcut must reach the user state so it applies in every browser.
        await expect
            .poll(async () => (await api.getUserState()).state)
            .toMatchObject({
                keybindings: {
                    "files.newDirectory": [{ key: "n", alt: true }],
                },
            });

        await page.goto(
            `${WEB_BASE_URL}/agents/${ctx.agentName}/browser/${encodeFilesystemPath(ctx.testDirPath)}`,
        );

        const createDialog = page.getByRole("dialog", {
            name: "Create directory",
        });

        await page.getByRole("button", { name: "New", exact: true }).click();
        await page
            .getByRole("button", { name: "New directory", exact: true })
            .hover();
        // The hint names the user's own key instead of the default.
        await expect(page.getByRole("tooltip")).toHaveText(
            "Create a new directory (Alt+N)",
        );
        await page.keyboard.press("Escape");
        await expect(
            page.getByRole("button", { name: "New directory", exact: true }),
        ).toBeHidden();

        await page.keyboard.press("d");
        await page.keyboard.press("n");
        // The untouched shortcut for files still works, and as it answered the later key, the
        // replaced one before it did nothing.
        await expect(
            page.getByRole("dialog", { name: "Create file" }),
        ).toBeVisible();
        await expect(createDialog).toBeHidden();
        await page
            .getByRole("dialog", { name: "Create file" })
            .getByRole("button", { name: "Cancel" })
            .click();
        await expect(
            page.getByRole("dialog", { name: "Create file" }),
        ).toBeHidden();

        await page.keyboard.press("Alt+n");
        // The recorded key runs the command.
        await expect(createDialog).toBeVisible();
    });

    test("reassigns a used key, refuses unusable ones and resets", async ({
        page,
    }) => {
        await page.goto(`${WEB_BASE_URL}/settings/preferences`);

        const row = (name: string) =>
            page.getByRole("listitem", { name, exact: true });

        const dialog = page.getByRole("dialog");

        await row("Save file")
            .getByRole("button", { name: "Add shortcut" })
            .click();
        await expect(dialog).toBeVisible();
        await page.keyboard.press("x");
        // A letter would be typed into the file, so it can never save it.
        await expect(dialog.getByRole("alert")).toContainText(
            "used while typing",
        );
        await expect(
            dialog.getByRole("button", { name: "Save", exact: true }),
        ).toBeDisabled();
        await page.keyboard.press("Escape");
        // Escape cancels instead of being recorded.
        await expect(dialog).toBeHidden();

        await row("Filter files")
            .getByRole("button", { name: "Add shortcut" })
            .click();
        await expect(dialog).toBeVisible();
        await page.keyboard.press("t");
        await dialog.getByRole("button", { name: "Reassign" }).click();

        // The command that had the key shows that it lost it.
        await expect(row("Open terminal here")).toContainText("No shortcut");
        // Adding keeps the original key beside the new one.
        await expect(
            row("Filter files").getByRole("button", { name: /^Change/ }),
        ).toHaveText(["f", "t"]);

        await row("Filter files")
            .getByRole("button", { name: "Reset to default" })
            .click();

        // Resetting gives the key back to its original command.
        await expect(
            row("Open terminal here").getByRole("button", { name: /^Change/ }),
        ).toHaveText(["t"]);
    });
});
