import { expect, test } from "./fixtures";
import type { Locator } from "./fixtures";
import type { ServerInfoResponse } from "#bindings";
import { ApiClient } from "#ui/api/api-client.ts";

import {
    deleteIsolatedTerminalSessions,
    isolateTerminalSessions,
    WEB_BASE_URL,
} from "./helpers";

test.describe("Server home", () => {
    test.beforeEach(async ({ page }) => {
        // Terminal sessions are shared server state; see `isolateTerminalSessions`.
        await isolateTerminalSessions(page);
    });

    test.afterEach(async ({ page }) => {
        await deleteIsolatedTerminalSessions(page);
    });

    test("keeps transfer progress available in a minimized bar", async ({
        page,
    }) => {
        await page.route("**/api/v1/transfers/progress", async (route) => {
            const transfers = [
                ...createTransfers(3, {
                    state: "active",
                    direction: "download",
                }),
                ...createTransfers(2, {
                    state: "active",
                    direction: "upload",
                    offset: 3,
                }),
                ...createTransfers(38, {
                    state: "completed",
                    direction: "download",
                    offset: 5,
                }),
                ...createTransfers(1, {
                    state: "errored",
                    direction: "upload",
                    offset: 43,
                }),
            ];

            await route.fulfill({ json: { transfers } });
        });

        await page.goto(`${WEB_BASE_URL}/`);

        const panel = page.getByRole("region", {
            name: "Application tools",
        });

        const transfersTab = panel.getByRole("tab", { name: /Transfers/ });
        // Active work prioritizes its completion percentage in the compact tab badge.
        await expect(transfersTab).toContainText("50%");
        // Starting minimized prevents transfer details from taking page space by default.
        await expect(
            panel.getByRole("button", { name: "Expand bottom drawer" }),
        ).toHaveAttribute("aria-expanded", "false");
        // The list is absent, rather than merely hidden, while the drawer is minimized.
        await expect(panel.getByRole("table")).toHaveCount(0);

        await transfersTab.press("Enter");

        // Expanding mounts only active transfer rows; history stays on the transfers route.
        await expect(panel.getByRole("row")).toHaveCount(6);
        await expect(panel.getByRole("link", { name: "View all" })).toHaveCount(
            0,
        );
    });

    test("links empty active transfers to history", async ({ page }) => {
        await page.route("**/api/v1/transfers/progress", async (route) => {
            await route.fulfill({
                json: {
                    transfers: createTransfers(2, {
                        state: "completed",
                        direction: "download",
                    }),
                },
            });
        });

        await page.goto(`${WEB_BASE_URL}/`);

        const panel = page.getByRole("region", {
            name: "Application tools",
        });

        await panel.getByRole("tab", { name: /Transfers/ }).press("Enter");

        // Completed history stays off the drawer; the empty copy points to the full list.
        await expect(panel.getByText("No active transfers.")).toBeVisible();
        await panel.getByRole("link", { name: "View all" }).click();
        await expect(page).toHaveURL(/\/transfers$/);
    });

    test("shows percent, speed, and remaining time on active transfers", async ({
        page,
    }) => {
        const startedAt = Math.floor(Date.now() / 1000) - 10;
        await page.route("**/api/v1/transfers/progress", async (route) => {
            await route.fulfill({
                json: {
                    transfers: [
                        {
                            request_id: 1,
                            agent_id: "agent-1",
                            path: "/tmp/active.bin",
                            source: null,
                            dest: null,
                            direction: "download",
                            total_bytes: 100_000_000,
                            transferred_bytes: 50_000_000,
                            started_at: startedAt,
                            ended_at: null,
                            state: "active",
                            error: null,
                        },
                    ],
                },
            });
        });

        await page.goto(`${WEB_BASE_URL}/`);

        const panel = page.getByRole("region", {
            name: "Application tools",
        });

        const transfersTab = panel.getByRole("tab", { name: /Transfers/ });
        // The only active transfer is also the one expected to finish last.
        await expect(transfersTab).toContainText(/\d+%/);
        await transfersTab.press("Enter");

        const progress = panel.getByRole("img", {
            name: /Transfer progress \d+% .+\/s/,
        });

        // Percent comes first so the row reads as completion, then rate, then ETA.
        await expect(progress).toHaveAttribute(
            "aria-label",
            /Transfer progress \d+% .+\/s .+ remaining$/,
        );

        const activeTransfer = panel
            .getByRole("row")
            .filter({ hasText: "active.bin" });

        // The visible row summary presents the same progress details as the accessible label.
        await expect(
            activeTransfer.getByText(/\d+% .+\/s .+ remaining$/),
        ).toBeVisible();
    });

    test("shows a measuring badge until a directory archive total arrives", async ({
        page,
    }) => {
        const startedAt = Math.floor(Date.now() / 1000) - 10;
        let totalBytes = 0;
        let sendTransfersChanged = () => {};

        await page.routeWebSocket("**/api/v1/ui/ws", (ws) => {
            const server = ws.connectToServer();
            ws.onMessage((message) => {
                server.send(message);
            });
            server.onMessage((message) => {
                ws.send(message);
            });
            sendTransfersChanged = () => {
                ws.send(JSON.stringify({ type: "transfers_changed" }));
            };
        });
        await page.route("**/api/v1/transfers/progress", async (route) => {
            await route.fulfill({
                json: {
                    transfers: [
                        {
                            request_id: 1,
                            agent_id: "agent-1",
                            path: "/tmp/archive-dir",
                            source: null,
                            dest: null,
                            direction: "download",
                            total_bytes: totalBytes,
                            transferred_bytes: 50_000_000,
                            started_at: startedAt,
                            ended_at: null,
                            state: "active",
                            error: null,
                        },
                    ],
                },
            });
        });

        await page.goto(`${WEB_BASE_URL}/`);

        const panel = page.getByRole("region", {
            name: "Application tools",
        });

        await panel.getByRole("tab", { name: /Transfers/ }).press("Enter");

        const archiveRow = panel
            .getByRole("row")
            .filter({ hasText: "archive-dir" });

        const measuringBadge = archiveRow.getByRole("img", {
            name: "Archive size is still being calculated",
        });

        // Unknown totals must keep transferred bytes visible without inventing a percent.
        await expect(measuringBadge).toBeVisible();
        await expect(archiveRow.getByText("47.7 MB")).toBeVisible();
        await expect(
            archiveRow.getByRole("img", { name: /Transfer progress .+\/s$/ }),
        ).toBeVisible();
        await expect(archiveRow.getByText(/%/)).toHaveCount(0);

        // Keyboard focus opens the tooltip immediately. Hover depends on the cursor staying over
        // the badge through the 500ms delay, which intermittently failed under full-suite load.
        await measuringBadge.focus();
        // The badge explains why no percentage is shown yet.
        await expect(
            page.getByRole("tooltip", {
                name: "The archive size is being measured while the download already runs.",
            }),
        ).toBeVisible();

        totalBytes = 100_000_000;
        sendTransfersChanged();

        // Once a total exists on the same row the badge drops and percent/ETA appear.
        await expect(measuringBadge).toHaveCount(0);
        await expect(
            archiveRow.getByRole("img", {
                name: /Transfer progress \d+% .+\/s .+ remaining$/,
            }),
        ).toBeVisible();
    });

    test("grows overlay scroll padding when the bottom drawer opens", async ({
        page,
    }) => {
        await page.goto(`${WEB_BASE_URL}/`);

        const panel = page.getByRole("region", {
            name: "Application tools",
        });

        const scrollArea = page.getByRole("main");

        await expect(
            panel.getByRole("button", { name: "Expand bottom drawer" }),
        ).toBeVisible();

        // The minimized bar still needs a matching inset so the last page row is not covered.
        await expect
            .poll(async () => {
                const inset = await readBottomChromeHeight(scrollArea);
                const panelHeight = (await panel.boundingBox())?.height ?? 0;

                return Math.abs(inset - panelHeight);
            })
            .toBeLessThan(1);

        await panel.getByRole("tab", { name: "Terminal" }).click();
        await expect(
            panel.getByRole("button", { name: "Minimize bottom drawer" }),
        ).toBeVisible();

        // Opening the drawer must grow the inset so page content can scroll above the full panel.
        await expect
            .poll(async () => {
                const inset = await readBottomChromeHeight(scrollArea);
                const scrollPadding = await readBottomScrollPadding(scrollArea);
                const panelHeight = (await panel.boundingBox())?.height ?? 0;

                return {
                    matchesPanel: Math.abs(inset - panelHeight) < 1,
                    matchesScrollPadding: Math.abs(scrollPadding - inset) < 1,
                    isExpanded: inset > 100,
                };
            })
            .toEqual({
                matchesPanel: true,
                matchesScrollPadding: true,
                isExpanded: true,
            });
    });

    test("renders a working hostname-defaulted agent config", async ({
        page,
    }) => {
        await page.goto(`${WEB_BASE_URL}/`);

        const config = page.getByLabel("config.toml contents");
        await expect(config).toBeVisible();
        await expect(
            page.getByText("redoor agent --config config.toml", {
                exact: true,
            }),
        ).toBeVisible();

        const browserUrl = new URL(page.url());

        const serverProtocol =
            browserUrl.protocol === "https:" ? "https:" : "http:";

        const api = new ApiClient(WEB_BASE_URL);
        await api.login("test-user", "test-password");
        const { server_fingerprint: fingerprint } = await api.getServerInfo();

        const expectedConfig = `agent_token = "test-agent-token"

[agent]
server = "${serverProtocol}//${browserUrl.host}"
server_fingerprint = "${fingerprint}"
`;

        // Exact text proves the browser generated a complete config from the real token, its own origin and the server key.
        await expect(config).toHaveText(expectedConfig);
    });

    test("rotating the agent token shows the new token in the config", async ({
        page,
    }) => {
        let isRotated = false;

        // A real rotation would lock out the agents every other spec uses once they reconnect.
        await page.route("**/api/v1/agent-token/rotate", async (route) => {
            isRotated = true;
            await route.fulfill({ status: 204 });
        });
        await page.route("**/api/v1/server", async (route) => {
            const response = await route.fetch();
            const info: ServerInfoResponse = await response.json();

            await route.fulfill({
                json: {
                    ...info,
                    agent_token: isRotated ? "rotated-token" : info.agent_token,
                } satisfies ServerInfoResponse,
            });
        });

        await page.goto(`${WEB_BASE_URL}/`);
        await page.getByRole("button", { name: "Rotate token" }).click();

        const dialog = page.getByRole("dialog", {
            name: "Rotate the agent token?",
        });

        // The user has to know about the manual work before the old token stops working.
        await expect(dialog).toContainText(
            "Every standalone agent and relay needs the new token",
        );
        // Opening the confirmation must not rotate anything yet.
        expect(isRotated).toBe(false);
        await dialog.getByRole("button", { name: "Rotate token" }).click();
        await expect(dialog).toBeHidden();
        // The copied config has to work right away, so it cannot keep the old token.
        await expect(page.getByLabel("config.toml contents")).toContainText(
            'agent_token = "rotated-token"',
        );
    });

    test("lists agent names that lead to each agent", async ({ page }) => {
        await page.goto(`${WEB_BASE_URL}/`);

        const agentNames = page.getByRole("region", { name: "Device names" });

        const serverHeading = page.getByRole("heading", {
            name: "Server",
            exact: true,
        });

        const appName = page.getByRole("heading", { name: "App name" });

        const firstAgent = agentNames.getByRole("link", {
            name: "agent1_src",
            exact: true,
        });

        // App name is a card section rather than a badge beside the Server heading.
        await expect(appName).toBeVisible();
        await expect(serverHeading).toBeVisible();

        // The persistent desktop sidebar already shows agents, so no extra drawer control.
        await expect(
            page.getByRole("button", { name: "Open device sidebar" }),
        ).toHaveCount(0);

        await firstAgent.click();
        // A name is a shortcut to that agent's own home.
        await expect(page).toHaveURL(/\/agents\/[^/]+$/);
        await expect(
            page.getByRole("heading", { name: "Device name" }),
        ).toContainText("agent1_src");
    });

    test("opens the agent sidebar from the home agent list on narrow viewports", async ({
        page,
    }) => {
        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto(`${WEB_BASE_URL}/`);

        const agentNames = page.getByRole("region", { name: "Device names" });

        const openSidebar = agentNames.getByRole("button", {
            name: "Open device sidebar",
        });

        // The device list must expose a control for opening the navigation drawer.
        await expect(openSidebar).toBeVisible();
        await openSidebar.click();

        const agentMenu = page.getByRole("dialog", { name: "Device menu" });
        // The home control must open the same drawer as the top-bar trigger.
        await expect(agentMenu).toBeVisible();
        await expect(
            agentMenu.getByRole("navigation", { name: "Devices" }),
        ).toBeVisible();
    });
});

/** Reads the measured overlay inset used to keep page content above the drawer. */
async function readBottomChromeHeight(scrollArea: Locator) {
    return scrollArea.evaluate((element) =>
        Number.parseFloat(
            getComputedStyle(element).getPropertyValue(
                "--bottom-chrome-height",
            ),
        ),
    );
}

/** Reads the scroll-into-view inset so clicks and focus stay clear of the drawer. */
async function readBottomScrollPadding(scrollArea: Locator) {
    return scrollArea.evaluate((element) =>
        Number.parseFloat(getComputedStyle(element).scrollPaddingBottom),
    );
}

/** Builds deterministic transfer snapshots for the minimized-bar progress test. */
function createTransfers(
    count: number,
    options: {
        state: "active" | "completed" | "errored";
        direction: "download" | "upload" | "copy";
        offset?: number;
    },
) {
    const offset = options?.offset ?? 0;

    return Array.from({ length: count }, (_value, index) => ({
        request_id: offset + index + 1,
        agent_id: "agent-1",
        path: `/tmp/transfer-${offset + index + 1}`,
        source: null,
        dest: null,
        direction: options.direction,
        total_bytes: 100,
        transferred_bytes: options.state === "completed" ? 100 : 50,
        started_at: 1,
        ended_at: options.state === "active" ? null : 2,
        state: options.state,
        error: options.state === "errored" ? "Transfer failed" : null,
    }));
}
