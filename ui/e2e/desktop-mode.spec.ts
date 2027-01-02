import type { Page } from "@playwright/test";
import { z } from "zod";

import { DesktopServer } from "./desktop-server";
import { expect, test } from "./fixtures";

/** The part of the inventory answer a test changes to hold a device in a state. */
const agentsSchema = z.looseObject({
    agents: z.array(z.looseObject({ status: z.string() })),
});

/** The server every test of this file signs its own page in to. */
let server: DesktopServer;

/** Opens a new app window at `path`, or the way the app starts without one. */
async function openWindow(page: Page, redirect?: string): Promise<void> {
    await server.attach(page);
    await page.goto(await server.loginUrl({ redirect }));
}

/** The heading and state of the built-in device's page. */
async function expectDeviceConnected(page: Page): Promise<void> {
    await expect(page.getByLabel("Connection status")).toHaveText("Connected", {
        timeout: 30_000,
    });
}

test.describe("Desktop mode", () => {
    // The app's server knows nothing of the suite's user.
    test.use({ storageState: { cookies: [], origins: [] } });

    test.beforeAll(async () => {
        server = await DesktopServer.start();
    });

    test.afterAll(async () => {
        await server.stop();
    });

    test("opens this computer at the start and leaves out accounts", async ({
        page,
    }) => {
        await openWindow(page);

        await expect(page.getByLabel("Device name")).toHaveText("local");
        await expectDeviceConnected(page);
        // The app would be left without its computer, so it can only be restarted.
        await expect(
            page.getByRole("button", { name: "Restart", exact: true }),
        ).toBeVisible();
        await expect(
            page.getByRole("button", { name: "Disconnect" }),
        ).toHaveCount(0);

        await page.getByRole("link", { name: "Server home" }).click();
        const heading = page.getByRole("heading", {
            name: "Server",
            exact: true,
        });
        // The start happens once; the home page stays reachable, also after a reload.
        await expect(heading).toBeVisible();
        await page.reload();
        await expect(heading).toBeVisible();

        // The one built-in user is an implementation detail.
        await expect(page.getByText("Signed in as")).toHaveCount(0);
        for (const name of ["Account", "Log out", "Change password"]) {
            await expect(page.getByRole("button", { name })).toHaveCount(0);
        }
        await expect(
            page.getByRole("link", { name: "Manage browser sessions" }),
        ).toHaveCount(0);
        // Other machines cannot reach the server.
        await expect(page.getByText("Connect a device")).toHaveCount(0);
        // The app is replaced as a whole, so the server does not update itself.
        await expect(
            page.getByRole("link", { name: "Releases" }),
        ).toHaveAttribute(
            "href",
            "https://github.com/esamattis/redoor/releases",
        );
        await expect(page.getByRole("button", { name: "Update" })).toHaveCount(
            0,
        );

        // The app asks the page before it quits; nothing is open here.
        expect(
            await page.evaluate(() => window.__redoorQuitBlockers?.()),
        ).toEqual({ unsavedFiles: 0, transfers: 0, terminals: 0 });
    });

    test("leaves accounts out of the phone menu and hides the sessions page", async ({
        page,
    }) => {
        await page.setViewportSize({ width: 390, height: 844 });
        // An address the user may have from the server product leads home.
        await openWindow(page, "/settings/sessions");
        await expect(
            page.getByRole("heading", { name: "Server", exact: true }),
        ).toBeVisible();

        await page
            .getByRole("button", { name: "Open application menu" })
            .click();
        await page.getByRole("button", { name: "More" }).click();
        const menu = page.getByRole("dialog", { name: "More actions" });
        // The menu itself is complete ...
        await expect(
            menu.getByRole("button", { name: "Restart server" }),
        ).toBeVisible();
        // ... except for what belongs to accounts.
        await expect(menu.getByText("Signed in as")).toHaveCount(0);
        await expect(menu.getByRole("button", { name: "Log out" })).toHaveCount(
            0,
        );
        await expect(
            menu.getByRole("link", { name: "Manage browser sessions" }),
        ).toHaveCount(0);
    });

    test("says that this computer is starting", async ({ page }) => {
        await page.route("**/api/v1/agents", async (route) => {
            const response = await route.fetch();
            const body = agentsSchema.parse(await response.json());

            await route.fulfill({
                response,
                json: {
                    ...body,
                    agents: body.agents.map((agent) => ({
                        ...agent,
                        status: "starting",
                        cwd: null,
                    })),
                },
            });
        });
        await openWindow(page);

        await expect(page.getByLabel("Connection status")).toHaveText(
            "Starting…",
        );
        // The user did not start anything, so the page explains what it waits for.
        await expect(
            page.getByText("Redoor is starting on this computer."),
        ).toBeVisible();
        // A start that hangs can be repeated but not given up.
        await expect(
            page.getByRole("button", { name: "Retry Start" }),
        ).toBeVisible();
        await expect(
            page.getByRole("button", { name: "Disconnect" }),
        ).toHaveCount(0);

        await page.unrouteAll({ behavior: "wait" });
        // The page follows the start by itself.
        await expectDeviceConnected(page);
    });

    test("edits this computer while it runs", async ({ page }) => {
        await openWindow(page, "/agents");
        const row = page
            .getByRole("main")
            .getByRole("listitem", { name: /^Device / });
        await row.getByRole("button", { name: /^Open actions for/ }).click();
        const actions = page.getByRole("dialog", { name: / actions$/ });
        await expect(
            actions.getByRole("button", { name: "Restart" }),
        ).toBeVisible();
        // The list offers as little as the device page does.
        await expect(
            actions.getByRole("button", { name: "Disconnect" }),
        ).toHaveCount(0);
        await actions.getByRole("link", { name: "Edit" }).click();

        await expect(
            page.getByRole("heading", { name: "Edit device" }),
        ).toBeVisible();
        await expect(
            page.getByRole("button", { name: "Remove device" }),
        ).toHaveCount(0);
        await page.getByLabel("Device name").fill("My computer");
        // Saving needs no stop first, because the server restarts the device itself.
        await page.getByRole("button", { name: "Save device" }).click();
        await expect(page).toHaveURL(/\/agents\/My%20computer\/edit$/);

        await page
            .getByRole("navigation", { name: "Breadcrumb" })
            .getByRole("link", { name: "My computer" })
            .click();
        await expectDeviceConnected(page);
    });

    test("creates an access token after the app confirmed the user", async ({
        page,
    }) => {
        await openWindow(page, "/settings/tokens");
        await page.getByRole("button", { name: "Create token" }).click();
        const dialog = page.getByRole("dialog", {
            name: "Create access token",
        });
        await dialog.getByLabel("Name").fill("desktop client");
        // There is no password to ask for.
        await expect(
            dialog.getByText("You'll be asked to confirm that it is you"),
        ).toBeVisible();
        const loginsBefore = server.logins.length;
        await dialog.getByRole("button", { name: "Create token" }).click();

        // The app only notices real navigations, so arriving here proves it was one.
        await expect
            .poll(() => server.logins.slice(loginsBefore))
            .toEqual([
                {
                    fresh: true,
                    redirect: expect.stringMatching(
                        /^\/settings\/tokens\?.*create=true/,
                    ),
                },
            ]);
        // Back in the same dialog with what was typed.
        await expect(
            dialog.getByText("You'll be asked to confirm that it is you"),
        ).toHaveCount(0);
        await expect(dialog.getByLabel("Name")).toHaveValue("desktop client");
        await dialog.getByRole("button", { name: "Create token" }).click();
        await expect(
            page.getByRole("dialog", { name: "Token created" }),
        ).toBeVisible();
    });

    test("creates a vault with a passphrase only", async ({ page }) => {
        await openWindow(page, "/settings/vault");
        await page.getByRole("button", { name: "Create vault" }).click();
        const dialog = page.getByRole("dialog", { name: "Create vault" });
        await expect(dialog.getByLabel("Repeat passphrase")).toBeVisible();
        // A webview cannot use passkeys on a loopback address, so nothing mentions them.
        await expect(dialog.getByText(/passkey/i)).toHaveCount(0);

        await dialog.getByRole("button", { name: "Generate" }).click();
        await dialog.getByRole("button", { name: "Create vault" }).click();
        await expect(page.getByLabel("Vault status")).toHaveText("Unlocked", {
            timeout: 30_000,
        });
        await expect(
            page.getByRole("button", { name: "Change passphrase" }),
        ).toBeVisible();
        // The settings of an existing vault do not either.
        await expect(page.getByRole("main").getByText(/passkey/i)).toHaveCount(
            0,
        );
    });

    test("returns to the page after restarting the server", async ({
        page,
    }) => {
        // The restarted server has to start, connect the device and load the page again.
        test.setTimeout(90_000);
        await openWindow(page, "/settings/preferences");
        const loginsBefore = server.logins.length;
        await page.getByRole("button", { name: "Restart server" }).click();
        await page
            .getByRole("dialog", { name: "Restart server?" })
            .getByRole("button", { name: "Restart", exact: true })
            .click();

        // Sessions end with the server, so the page signs in again and comes back.
        await expect
            .poll(() => server.logins.slice(loginsBefore), { timeout: 30_000 })
            .toEqual([{ redirect: "/settings/preferences", fresh: false }]);
        // The dialog goes away with the old page.
        await expect(
            page.getByRole("dialog", { name: "Restart server?" }),
        ).toHaveCount(0);
        await expect(
            page.getByRole("heading", { name: "Preferences" }),
        ).toBeVisible();

        await page.getByRole("link", { name: "Manage devices" }).click();
        await expect(
            page
                .getByRole("main")
                .getByRole("link", { name: /^Browse files on/ }),
        ).toBeVisible({ timeout: 30_000 });
        // Once was enough: requests that failed meanwhile did not start another sign-in.
        expect(server.logins).toHaveLength(loginsBefore + 1);
    });

    test("signs an idle window in again after a restart", async ({ page }) => {
        test.setTimeout(60_000);
        await openWindow(page, "/transfers");
        await expect(
            page.getByRole("heading", { name: "Transfers" }).first(),
        ).toBeVisible();
        const loginsBefore = server.logins.length;

        // Behind the page's back, like a crash: nobody waits for the server in the page.
        const restarted = await page.request.post(
            `${await server.url}/api/v1/server/restart`,
        );

        expect(restarted.ok()).toBe(true);

        // Without this the page would only notice when the user does something.
        await expect
            .poll(() => server.logins.slice(loginsBefore), { timeout: 30_000 })
            .toEqual([{ redirect: "/transfers", fresh: false }]);
        await expect(
            page.getByRole("heading", { name: "Transfers" }).first(),
        ).toBeVisible();
    });

    test("sends an ordinary browser to the app", async ({ page }) => {
        // Without `attach`, this is a browser that was given the address.
        await page.goto(`${await server.url}/cli-login/some-request`);

        await expect(
            page.getByRole("heading", { name: "Use the Redoor desktop app" }),
        ).toBeVisible();
        // The link of a CLI login is the likely reason to end up here.
        await expect(
            page.getByText("in a terminal of the app and click the link"),
        ).toBeVisible();
        // A form could only fail.
        await expect(page.getByLabel("Password")).toHaveCount(0);
        await expect(page.getByRole("button", { name: "Sign in" })).toHaveCount(
            0,
        );
    });
});
