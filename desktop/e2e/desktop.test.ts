import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vitest";
import { z } from "zod";
import { $ } from "zx";
import { DesktopApp, sidecarPath } from "./desktop-app.ts";
import { waitFor } from "./webdriver.ts";

/** Waits for a file and returns its content once it is complete. */
async function waitForContent(path: string, content: string): Promise<void> {
    await waitFor(`${path} to contain "${content}"`, async () => {
        const current = await readFile(path, "utf8").catch(() => undefined);

        return current?.includes(content) === true ? true : undefined;
    });
}

/** Opens a terminal tab and types a command into it. */
async function runInTerminal(app: DesktopApp, command: string): Promise<void> {
    await app.page.click("tab", "Terminal");
    await app.page.click("button", "New terminal");
    await waitFor("the terminal to get the focus", async () =>
        (await app.page.execute(
            z.boolean(),
            "return document.activeElement?.matches('textarea, [role=textbox]') ?? false",
        )) === true
            ? true
            : undefined,
    );
    // The terminal takes the focus before its shell is attached, and drops keys until then.
    await app.page.waitForText("Tip: run rd-open");
    await app.page.typeIntoFocused(`${command}\uE007`);
}

test("opens this computer's files without a login screen", async () => {
    const app = await DesktopApp.start({ "hello-desktop.txt": "hi" });

    // The file name can only come from the local agent, so it proves the whole chain: the
    // server runs, the webview is signed in and this computer is connected.
    await app.openFiles("hello-desktop.txt");
    const text = await app.page.visibleText();
    // There are no accounts in the app, so nothing may ask for one.
    expect(text).not.toContain("Password");
    expect(text).not.toContain("Log out");

    // The vault encrypts in the page, which browsers allow only in a secure context.
    expect(
        await app.page.execute(
            z.boolean(),
            "return window.isSecureContext && typeof crypto.subtle?.encrypt === 'function'",
        ),
    ).toBe(true);

    // The page comes from the network, so it must not reach the shell's own functions.
    expect(
        await app.page.executeAsync(
            z.string(),
            `
            const done = arguments[0];
            window.__TAURI_INTERNALS__
                .invoke("plugin:window|close")
                .then(() => done("allowed"), () => done("denied"));
        `,
        ),
    ).toBe("denied");
});

test("runs a command in a terminal", async () => {
    const app = await DesktopApp.start({ "marker.txt": "" });
    await app.openFiles("marker.txt");

    await runInTerminal(app, 'echo "from $((40 + 2))" > ~/terminal-output.txt');

    // The shell calculates the number, so seeing only the typed text is not enough.
    await waitForContent(join(app.home, "terminal-output.txt"), "from 42");
});

test("saves a download to the Downloads directory", async () => {
    const app = await DesktopApp.start({ "report.txt": "quarterly numbers" });
    await app.openFiles("report.txt");

    await app.page.click("link", "report.txt");
    await app.page.click("button", "Editor actions");
    await app.page.click("link", "Download");
    const downloads = join(app.home, "Downloads");
    await waitForContent(join(downloads, "report.txt"), "quarterly numbers");

    await app.page.click("button", "Editor actions");
    await app.page.click("link", "Download");
    // A second download of the same name must not replace the first one.
    await waitForContent(
        join(downloads, "report (1).txt"),
        "quarterly numbers",
    );
    // Nothing else, such as partial files, may be left there.
    await waitFor("only the two downloads", async () =>
        (await readdir(downloads)).length === 2 ? true : undefined,
    );
});

test("signs in again instead of showing the login page", async () => {
    const app = await DesktopApp.start({ "hello-desktop.txt": "hi" });
    await app.openFiles("hello-desktop.txt");

    await app.page.execute(
        z.null(),
        "location.assign('/login?redirect=' + encodeURIComponent('/settings/preferences'))",
    );

    // Arriving at the redirect shows that the sign-in went through the shell and kept it.
    await waitFor("the redirect target", async () =>
        new URL(await app.page.currentUrl()).pathname ===
        "/settings/preferences"
            ? true
            : undefined,
    );
    await app.page.waitForText("Preferences");
    // The form would be a dead end, because no password exists.
    expect(await app.page.visibleText()).not.toContain("Password");
});

/** Waits until another server process than `previous` runs. */
async function waitForNewServer(
    app: DesktopApp,
    previous: number | undefined,
): Promise<void> {
    await waitFor("a new server process", async () => {
        const server = await app.serverProcess();

        return server !== undefined && server.pid !== previous
            ? true
            : undefined;
    });
}

test("recovers after restarting the server", async () => {
    const app = await DesktopApp.start({ "hello-desktop.txt": "hi" });
    await app.openFiles("hello-desktop.txt");
    const before = await app.serverProcess();
    // Without the first process the comparison below would prove nothing.
    expect(before).toBeDefined();

    await app.page.execute(z.null(), "location.assign('/')");
    await app.page.click("button", "Restart server");
    await app.page.click("button", "Restart");

    await waitForNewServer(app, before?.pid);
    // The old session ended with the old server, so working again includes a new sign-in.
    await app.openFiles("hello-desktop.txt");
});

test("recovers after the server crashed", async () => {
    const app = await DesktopApp.start({ "hello-desktop.txt": "hi" });
    await app.openFiles("hello-desktop.txt");
    const before = await app.serverProcess();

    if (before === undefined) throw new Error("The server is not running");

    process.kill(before.pid, "SIGKILL");

    await waitForNewServer(app, before.pid);
    await app.page.execute(z.null(), "location.assign('/')");
    // The app must find its way back without the error page and without a login form.
    await app.openFiles("hello-desktop.txt");
});

test("explains a failed start and can try again", async () => {
    let endOtherServer = async (): Promise<void> => undefined;

    const app = await DesktopApp.start(
        { "hello-desktop.txt": "hi" },
        async (env) => {
            // Takes the directory the way a server started on the command line does.
            const other = $({
                env,
                quiet: true,
            })`${sidecarPath()} --app-name ${env["REDOOR_APP_NAME"] ?? ""} server --desktop`.nothrow();

            endOtherServer = async () => {
                other.stdin.end();
                await other;
            };

            await new Promise<void>((resolve) => {
                other.stdout.on("data", (chunk) => {
                    if (String(chunk).includes('"ready"')) resolve();
                });
            });
        },
    );

    await app.page.waitForText("Redoor is not running");
    // Only the server knows the reason, and the log is the next place to look.
    expect(await app.page.visibleText()).toMatch(/already/i);
    expect(await app.page.visibleText()).toContain("server.log");

    await endOtherServer();
    await app.page.click("button", "Retry");

    await app.openFiles("hello-desktop.txt");
});

test("a second start leaves the first one alone", async () => {
    const app = await DesktopApp.start({ "hello-desktop.txt": "hi" });
    await app.openFiles("hello-desktop.txt");
    const before = await app.serverProcess();

    await app.startAgain();

    // Two servers would fight for the same directory.
    expect(await app.serverProcess()).toEqual(before);
});

test("quitting ends the server, the agent and its shells", async () => {
    const app = await DesktopApp.start({ "marker.txt": "" });
    await app.openFiles("marker.txt");
    await runInTerminal(app, "echo $$ > ~/shell-pid.txt; sleep 600");
    await waitForContent(join(app.home, "shell-pid.txt"), "\n");

    const commands = (await app.processes()).map(({ command }) => command);
    // All parts must have been running for their absence to mean something.
    expect(commands).toContainEqual(
        expect.stringContaining("server --desktop"),
    );
    expect(commands).toContainEqual(expect.stringContaining("agent managed"));
    expect(commands).toContainEqual(expect.stringContaining("sleep 600"));

    await app.terminate();

    await app.waitForExit();
});

test("a crash of the app ends everything too", async () => {
    const app = await DesktopApp.start({ "marker.txt": "" });
    await app.openFiles("marker.txt");
    await runInTerminal(app, "echo $$ > ~/shell-pid.txt; sleep 600");
    await waitForContent(join(app.home, "shell-pid.txt"), "\n");

    await app.terminate("SIGKILL");

    // Nobody can send a shutdown command any more, so this relies on the closed stdin.
    await app.waitForExit();
});

test("closing the last window quits", async () => {
    const app = await DesktopApp.start({ "marker.txt": "" });
    await app.openFiles("marker.txt");

    await app.pressKeys(/Redoor/, "ctrl+shift+w");

    // Nothing is open that could be lost, so this must work without a question.
    await app.waitForExit();
});

test("asks before quitting while a terminal is busy", async () => {
    const app = await DesktopApp.start({ "marker.txt": "" });
    await app.openFiles("marker.txt");
    await runInTerminal(app, "echo $$ > ~/shell-pid.txt; sleep 600");
    await waitForContent(join(app.home, "shell-pid.txt"), "\n");
    // The page learns about running commands a little later, and the app asks only the page.
    await waitFor("the page to see the running command", async () =>
        (await app.page.execute(
            z.number(),
            "return window.__redoorQuitBlockers().terminals",
        )) === 1
            ? true
            : undefined,
    );
    const question = /^Quit Redoor/;

    await app.pressKeys(/ Redoor /, "ctrl+shift+q");
    await app.pressKeys(question, "Escape");
    await waitFor("the question to close", async () =>
        (await app.hasWindow(question)) ? undefined : true,
    );
    // Cancelling must leave the work alone.
    expect((await app.processes()).map(({ command }) => command)).toContain(
        "sleep 600",
    );

    await app.pressKeys(/ Redoor /, "ctrl+shift+q");
    await app.pressKeys(question, "Return");
    await app.waitForExit();
});

test("keeps a draft typed just before quitting", async () => {
    const app = await DesktopApp.start({ "notes.txt": "saved text" });
    await app.openFiles("notes.txt");
    await app.page.click("link", "notes.txt");
    await app.page.waitForText("saved text");
    await app.page.focusEditor();

    await app.page.typeIntoFocused("unsaved draft ");
    await app.page.waitForText("unsaved draft saved text");
    // The page waits a second before it stores a draft, so this is well before that.
    await app.terminate();
    await app.reopen();

    await app.openFiles("notes.txt");
    await app.page.click("link", "notes.txt");
    await app.page.waitForText("unsaved draft saved text");
    // It must still be a draft: nobody asked to save the file itself.
    expect(await readFile(join(app.home, "notes.txt"), "utf8")).toBe(
        "saved text",
    );
});

test("a page that does not want to be left cannot hold the app up", async () => {
    const app = await DesktopApp.start({ "marker.txt": "" });
    await app.openFiles("marker.txt");
    const guardPage = async (): Promise<void> => {
        await app.page.execute(
            z.null(),
            "addEventListener('beforeunload', (event) => event.preventDefault())",
        );
    };

    await guardPage();
    await app.page.execute(
        z.null(),
        "location.assign('/login?redirect=/settings/preferences')",
    );
    // After a server restart a question here would leave the user with a dead page. WebDriver
    // can answer such a question itself, so this alone does not prove that none was asked.
    await waitFor("the redirect target", async () =>
        new URL(await app.page.currentUrl()).pathname ===
        "/settings/preferences"
            ? true
            : undefined,
    );

    // WebKit ignores the guard of a page that nobody has clicked.
    await app.page.click("tab", "Terminal");
    await guardPage();
    await app.pressKeys(/ Redoor /, "ctrl+shift+q");

    await app.waitForExit();
});
