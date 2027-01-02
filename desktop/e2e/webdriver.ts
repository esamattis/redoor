import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";

/** Property name of element references, fixed by the WebDriver standard. */
const ELEMENT_KEY = "element-6066-11e4-a52e-4f735466cecf";

const errorSchema = z.object({
    value: z.object({ error: z.string(), message: z.string() }),
});

const sessionSchema = z.object({ sessionId: z.string() });

const elementSchema = z.object({ [ELEMENT_KEY]: z.string() });

/** Failure reported by the driver, such as a click on a covered element. */
export class WebDriverError extends Error {}

/** Roles the tests use, with the elements that have them without a `role` attribute. */
const roleSelectors = {
    button: "button, [role=button]",
    dialog: "dialog, [role=dialog], [role=alertdialog]",
    link: "a[href]",
    main: "main",
    tab: "[role=tab]",
    textbox:
        "input:not([type=checkbox]):not([type=radio]), textarea, [role=textbox]",
};

export type Role = keyof typeof roleSelectors;

/**
 * Runs in the page: the first visible element with the accessible name. Finding by name here
 * instead of by CSS keeps the tests independent of the markup, like Playwright's `getByRole`.
 */
const findScript = `
const [selector, name] = arguments;
const nameOf = (element) => {
    const labelledBy = (element.getAttribute("aria-labelledby") ?? "")
        .split(/\\s+/)
        .map((id) => document.getElementById(id)?.textContent ?? "")
        .join(" ");
    return element.getAttribute("aria-label") || labelledBy.trim() || element.textContent;
};
for (const element of document.querySelectorAll(selector)) {
    const found = nameOf(element).replace(/\\s+/g, " ").trim();
    if (found === name && element.checkVisibility({ visibilityProperty: true })) return element;
}
return null;
`;

/** Waits between two looks at the page or the process list. */
export async function pause(milliseconds = 100): Promise<void> {
    await sleep(milliseconds);
}

/** Polls until `probe` returns something other than `undefined`. */
export async function waitFor<T>(
    description: string,
    probe: () => Promise<T | undefined>,
    timeoutMs = 30_000,
): Promise<T> {
    const deadline = Date.now() + timeoutMs;

    for (;;) {
        const value = await probe();

        if (value !== undefined) return value;

        if (Date.now() > deadline) {
            throw new Error(`Timed out waiting for ${description}`);
        }

        await pause();
    }
}

/**
 * The few WebDriver commands these tests need. A client library would bring hundreds of
 * packages for what is one HTTP request per command.
 */
export class WebDriverSession {
    private readonly url: string;

    private constructor(url: string) {
        this.url = url;
    }

    /** Starts the app through a running `tauri-driver` and attaches to its first window. */
    static async start(
        driverUrl: string,
        application: string,
    ): Promise<WebDriverSession> {
        const { sessionId } = await request(sessionSchema, {
            url: `${driverUrl}/session`,
            body: {
                capabilities: {
                    alwaysMatch: {
                        "tauri:options": { application, args: [] },
                    },
                },
            },
        });

        return new WebDriverSession(`${driverUrl}/session/${sessionId}`);
    }

    /** Forgets the session, so that the driver accepts a new one. */
    async end(): Promise<void> {
        await request(z.null(), { method: "DELETE", url: this.url });
    }

    /** Address of the current page. */
    async currentUrl(): Promise<string> {
        return request(z.string(), { url: `${this.url}/url` });
    }

    /** Runs a function body in the page and returns its result, checked by the schema. */
    async execute<T>(
        result: z.ZodType<T>,
        script: string,
        ...args: string[]
    ): Promise<T> {
        return request(result, {
            url: `${this.url}/execute/sync`,
            body: { script, args },
        });
    }

    /** Like `execute`, for scripts that call their last argument with the result. */
    async executeAsync<T>(result: z.ZodType<T>, script: string): Promise<T> {
        return request(result, {
            url: `${this.url}/execute/async`,
            body: { script, args: [] },
        });
    }

    /** All text the user can see. */
    async visibleText(): Promise<string> {
        return this.execute(
            z.string(),
            "return document.body?.innerText ?? ''",
        );
    }

    /** Waits until the page shows the text. */
    async waitForText(text: string): Promise<void> {
        await waitFor(`the text "${text}"`, async () =>
            (await this.visibleText()).includes(text) ? true : undefined,
        );
    }

    /** Whether an element with this role and name is visible now. */
    async has(role: Role, name: string): Promise<boolean> {
        return (await this.find(role, name)) !== undefined;
    }

    /** Clicks an element as soon as it is there and nothing covers it. */
    async click(role: Role, name: string): Promise<void> {
        await waitFor(`a click on the ${role} "${name}"`, async () =>
            (await this.tryClick(role, name)) ? true : undefined,
        );
    }

    /** Clicks an element if that is possible now, and tells whether it did. */
    async tryClick(role: Role, name: string): Promise<boolean> {
        const clicked = await this.attempt(role, name, async (element) => {
            await request(z.null(), { url: `${element}/click`, body: {} });
        });

        return clicked === true;
    }

    /** Types into an element as soon as it accepts input. */
    async type(role: Role, name: string, text: string): Promise<void> {
        await waitFor(`typing into the ${role} "${name}"`, () =>
            this.attempt(role, name, async (element) => {
                await request(z.null(), {
                    url: `${element}/value`,
                    body: { text },
                });
            }),
        );
    }

    /** Puts the cursor into the code editor, which has no accessible name of its own. */
    async focusEditor(): Promise<void> {
        await waitFor("the editor to get the focus", async () =>
            (await this.execute(
                z.boolean(),
                `const editor = document.querySelector("[contenteditable=true][role=textbox]");
                editor?.focus();
                return editor !== null && document.activeElement === editor;`,
            ))
                ? true
                : undefined,
        );
    }

    /** Types into whatever has the focus, e.g. a terminal that has no fixed name. */
    async typeIntoFocused(text: string): Promise<void> {
        const element = await request(elementSchema, {
            url: `${this.url}/element/active`,
        });

        await request(z.null(), {
            url: `${this.url}/element/${element[ELEMENT_KEY]}/value`,
            body: { text },
        });
    }

    /** PNG of the page. */
    async screenshot(): Promise<Buffer> {
        const image = await request(z.string(), {
            url: `${this.url}/screenshot`,
        });

        return Buffer.from(image, "base64");
    }

    /** Looks an element up and returns its command URL. */
    private async find(role: Role, name: string): Promise<string | undefined> {
        const element = await this.execute(
            elementSchema.nullable(),
            findScript,
            roleSelectors[role],
            name,
        );

        return element === null
            ? undefined
            : `${this.url}/element/${element[ELEMENT_KEY]}`;
    }

    /** Runs an action once; `undefined` means trying again, e.g. after React replaced the element. */
    private async attempt(
        role: Role,
        name: string,
        action: (element: string) => Promise<void>,
    ): Promise<true | undefined> {
        const element = await this.find(role, name);

        if (element === undefined) return undefined;

        try {
            await action(element);

            return true;
        } catch (error) {
            if (error instanceof WebDriverError) return undefined;

            throw error;
        }
    }
}

/** JSON body of a command. */
type CommandBody = Readonly<Record<string, z.core.util.JSONType>>;

/** One WebDriver command; those without a body are sent as `GET` unless they delete something. */
type Command = {
    url: string;
    method?: "DELETE";
    body?: CommandBody;
};

/** Sends one command and returns its value, checked by the schema. */
async function request<T>(result: z.ZodType<T>, command: Command): Promise<T> {
    const init: RequestInit = { signal: AbortSignal.timeout(60_000) };

    if (command.body === undefined) {
        init.method = command.method ?? "GET";
    } else {
        init.method = "POST";
        init.body = JSON.stringify(command.body);
        init.headers = { "content-type": "application/json" };
    }

    const response = await fetch(command.url, init);
    const json: unknown = await response.json();

    if (!response.ok) {
        const { value } = errorSchema.parse(json);

        throw new WebDriverError(`${value.error}: ${value.message}`);
    }

    return z.object({ value: result }).parse(json).value;
}
