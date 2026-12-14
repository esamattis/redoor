// Serial: adds, edits, and deletes a managed SSH device in the shared device list.
import { expect, test } from "../fixtures";
import type { ManagedSshAgentConfigurationResponse } from "#bindings/ManagedSshAgentConfigurationResponse";
import { WEB_BASE_URL } from "../helpers";

const CREATED_SSH_DIRECT_AGENT = `playwright-ssh-direct-${process.pid}`;

test.describe.serial("SSH direct HTTP callback configuration", () => {
    test.afterEach(async ({ request }) => {
        await request.delete(
            `${WEB_BASE_URL}/api/v1/agents/${CREATED_SSH_DIRECT_AGENT}`,
        );
    });

    test("pre-fills the browser origin for direct HTTP callback and persists edits", async ({
        page,
    }) => {
        await page.goto(`${WEB_BASE_URL}/agents/new`);
        await page
            .getByRole("checkbox", {
                name: "Create a dedicated SSH key (recommended)",
            })
            .uncheck();

        const directConnect = page.getByRole("checkbox", {
            name: "Connect directly via HTTP",
        });

        // Direct HTTP connection is opt-in so existing SSH tunnel workflows remain the default.
        await expect(directConnect).not.toBeChecked();
        await expect(page.getByLabel("Callback address")).toHaveCount(0);

        await directConnect.check();
        const callbackInput = page.getByLabel("Callback address");
        // Turning direct HTTP on must auto-fill the current browser origin to detect a reverse proxy.
        await expect(callbackInput).toHaveValue(new URL(WEB_BASE_URL).origin);

        await page.getByLabel("SSH target").fill("direct-host.invalid");
        await page.getByLabel("Device name").fill(CREATED_SSH_DIRECT_AGENT);
        await page.getByRole("button", { name: "Add device" }).click();

        await expect(page).toHaveURL(
            new RegExp(`/agents/${CREATED_SSH_DIRECT_AGENT}$`),
        );

        const createdConfigResponse = await page.request.get(
            `${WEB_BASE_URL}/api/v1/agents/${CREATED_SSH_DIRECT_AGENT}/configuration`,
        );

        expect(createdConfigResponse.ok()).toBe(true);
        const createdConfig: ManagedSshAgentConfigurationResponse =
            await createdConfigResponse.json();
        // The auto-filled origin must be saved verbatim as the device's callback URL.
        expect(createdConfig.callback_url).toBe(new URL(WEB_BASE_URL).origin);

        await page.goto(
            `${WEB_BASE_URL}/agents/${CREATED_SSH_DIRECT_AGENT}/edit`,
        );
        const editDirectConnect = page.getByRole("checkbox", {
            name: "Connect directly via HTTP",
        });

        // Reopening edit must reflect the persisted direct HTTP callback setting.
        await expect(editDirectConnect).toBeChecked();
        await expect(page.getByLabel("Callback address")).toHaveValue(
            new URL(WEB_BASE_URL).origin,
        );

        await page
            .getByLabel("Callback address")
            .fill("https://proxy.example.com");
        const saveCustomPromise = page.waitForResponse(
            (response) =>
                response.request().method() === "PUT" &&
                response.url().includes("/api/v1/agents/"),
        );
        await page.getByRole("button", { name: "Save device" }).click();
        expect((await saveCustomPromise).ok()).toBe(true);

        const updatedConfigResponse = await page.request.get(
            `${WEB_BASE_URL}/api/v1/agents/${CREATED_SSH_DIRECT_AGENT}/configuration`,
        );

        expect(updatedConfigResponse.ok()).toBe(true);
        const updatedConfig: ManagedSshAgentConfigurationResponse =
            await updatedConfigResponse.json();
        // Custom reverse proxy addresses entered by the operator must persist across saves.
        expect(updatedConfig.callback_url).toBe("https://proxy.example.com");

        await page.goto(
            `${WEB_BASE_URL}/agents/${CREATED_SSH_DIRECT_AGENT}/edit`,
        );
        await page
            .getByRole("checkbox", { name: "Connect directly via HTTP" })
            .uncheck();
        const saveClearedPromise = page.waitForResponse(
            (response) =>
                response.request().method() === "PUT" &&
                response.url().includes("/api/v1/agents/"),
        );
        await page.getByRole("button", { name: "Save device" }).click();
        expect((await saveClearedPromise).ok()).toBe(true);

        const clearedConfigResponse = await page.request.get(
            `${WEB_BASE_URL}/api/v1/agents/${CREATED_SSH_DIRECT_AGENT}/configuration`,
        );

        expect(clearedConfigResponse.ok()).toBe(true);
        const clearedConfig: ManagedSshAgentConfigurationResponse =
            await clearedConfigResponse.json();
        // Turning direct HTTP back off must clear callback_url so the device returns to SSH tunneling.
        expect(clearedConfig.callback_url).toBeNull();
    });
});
