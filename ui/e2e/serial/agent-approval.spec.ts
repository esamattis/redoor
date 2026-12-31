// Serial: a waiting agent shows a notification on every page of the shared account, which
// moves the layout under other specs, and the approved agent joins the shared device list.
import fs from "node:fs/promises";
import path from "node:path";
import { $ } from "zx";
import type { ProcessPromise } from "zx";
import { ApiClient } from "#ui/api/api-client.ts";
import { expect, test } from "../fixtures";
import { API_BASE_URL, deviceRow, SERVER_HOME, WEB_BASE_URL } from "../helpers";

const AGENT_NAME = `approval-agent-${process.pid}`;

/** Holds the agent's key and log, so every run starts with a key the server never saw. */
const AGENT_HOME = path.join(SERVER_HOME, AGENT_NAME);

const AGENT_LOG = path.join(AGENT_HOME, "agent.log");

/** Reconnecting, being refused and connecting again takes a few retries. */
const RETRY_TIMEOUT = 30_000;

let agent: ProcessPromise | null = null;

/** Starts a standalone agent that knows the token but was never approved. */
function startAgent(): ProcessPromise {
    return $({
        env: {
            ...process.env,
            HOME: AGENT_HOME,
            REDOOR_APP_NAME: AGENT_NAME,
            REDOOR_AGENT_NOTIFICATION: "off",
            REDOOR_RECONNECT_DELAY: "200ms",
        },
    })`${path.join(SERVER_HOME, "redoor-test-binary")} agent ${API_BASE_URL.replace("http", "ws")} --name ${AGENT_NAME} --token test-agent-token --home ${AGENT_HOME} --log ${AGENT_LOG}`
        .quiet()
        .nothrow();
}

test.describe("Agent approval", () => {
    // Playwright has no onTestFinished; afterEach is its per-test cleanup hook.
    test.afterEach(async () => {
        await agent?.kill("SIGKILL").catch(() => undefined);
        await agent;
        agent = null;

        const api = new ApiClient(API_BASE_URL);
        await api.login("test-user", "test-password");

        // A leftover decision would show up on the Devices page of later specs.
        for (const entry of (await api.getAgentApprovals()).decisions) {
            if (entry.agent_name === AGENT_NAME) {
                await api.removeAgentDecision(entry.id);
            }
        }

        // The killed agent stops asking only after a while, and until then its notification
        // would cover later specs.
        await expect
            .poll(
                async () =>
                    (await api.getAgentApprovals()).pending.some(
                        (entry) => entry.agent_name === AGENT_NAME,
                    ),
                { timeout: 90_000 },
            )
            .toBe(false);
    });

    test("approves an agent from the notification and removes the approval again", async ({
        page,
    }) => {
        // The cleanup alone may wait for the server to forget the agent.
        test.setTimeout(180_000);

        await page.goto(`${WEB_BASE_URL}/settings/preferences`);
        await expect(
            page.getByRole("heading", { name: "Preferences", level: 1 }),
        ).toBeVisible();

        await fs.mkdir(AGENT_HOME, { recursive: true });
        agent = startAgent();

        const notification = page.getByRole("region", {
            name: "Device approval request",
        });

        // The request is announced on a page that has nothing to do with devices.
        await expect(notification).toContainText(
            `${AGENT_NAME} wants to connect`,
            { timeout: RETRY_TIMEOUT },
        );

        const fingerprint = await notification
            .getByLabel(`Fingerprint of ${AGENT_NAME}`)
            .innerText();

        expect(fingerprint).toMatch(/^SHA256:/);
        // The hint sends the user to the agent's log, so the same fingerprint must be there.
        expect(await fs.readFile(AGENT_LOG, "utf8")).toContain(fingerprint);

        await notification.getByRole("button", { name: "Approve" }).click();
        // A decided request leaves the screen by itself.
        await expect(notification).toBeHidden();

        await page.goto(`${WEB_BASE_URL}/agents`);
        const row = deviceRow(page, AGENT_NAME);

        // The agent keeps retrying, so approving is all it takes to connect.
        await expect(row).toContainText("Connected for", {
            timeout: RETRY_TIMEOUT,
        });

        await row
            .getByRole("button", { name: `Open actions for ${AGENT_NAME}` })
            .click();
        await page
            .getByRole("dialog", { name: `${AGENT_NAME} actions` })
            .getByRole("button", { name: "Remove approval" })
            .click();

        const confirmation = page.getByRole("dialog", {
            name: `Remove the approval of ${AGENT_NAME}?`,
        });

        // The user has to know that this cuts the device off.
        await expect(confirmation).toContainText("The device disconnects now");
        await confirmation
            .getByRole("button", { name: "Remove approval" })
            .click();
        await expect(confirmation).toBeHidden();

        const waiting = page
            .getByRole("region", { name: "Waiting for approval" })
            .getByRole("listitem", { name: `Waiting agent ${AGENT_NAME}` });

        // Without its approval the same agent has to ask again.
        await expect(waiting).toBeVisible({ timeout: RETRY_TIMEOUT });
        await expect(row.getByText("Connected for")).toHaveCount(0);

        await waiting.getByRole("button", { name: "Deny" }).click();

        const denied = page
            .getByRole("region", { name: "Denied" })
            .getByRole("listitem", { name: `Denied agent ${AGENT_NAME}` });

        // A denial is kept and can be taken back.
        await expect(denied).toBeVisible();
        await expect(waiting).toBeHidden();
        await denied
            .getByRole("button", { name: `Approve ${AGENT_NAME}` })
            .click();
        await expect(denied).toBeHidden();

        const api = new ApiClient(API_BASE_URL);
        await api.login("test-user", "test-password");
        // The denied agent retries rarely, so the stored decision proves the approval.
        expect((await api.getAgentApprovals()).decisions).toContainEqual(
            expect.objectContaining({
                agent_name: AGENT_NAME,
                fingerprint,
                decision: "approved",
            }),
        );
    });
});
