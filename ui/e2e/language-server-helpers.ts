import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { expect } from "./fixtures";
import type { Locator, Page } from "./fixtures";

const FAKE_SERVER = fileURLToPath(
    new URL("./fake-language-server.mjs", import.meta.url),
);

/**
 * Makes a directory look like a project with TypeScript 7 installed, whose executable is the
 * scripted server. Discovery finds it like a real one, so no configuration is involved and
 * the spec leaves the shared user settings alone.
 */
export async function createProject(
    root: string,
    files: Record<string, string>,
) {
    const modules = path.join(root, "node_modules");

    /** Both places a real installation has its program in, as the package layout differs. */
    const programs = [
        path.join(modules, ".bin", "tsc"),
        path.join(
            modules,
            "@typescript",
            `typescript-${process.platform}-${process.arch}`,
            "lib",
            "tsc",
        ),
    ];

    await fs.mkdir(path.join(modules, "typescript"), { recursive: true });
    await fs.writeFile(
        path.join(modules, "typescript", "package.json"),
        JSON.stringify({ name: "typescript", version: "7.9.9" }),
    );

    for (const program of programs) {
        await fs.mkdir(path.dirname(program), { recursive: true });
        // The absolute path, as the device's login shell may have no Node.js in its PATH.
        await fs.writeFile(
            program,
            `#!/bin/sh
exec "${process.execPath}" "${FAKE_SERVER}" "$@"
`,
            { mode: 0o755 },
        );
    }

    for (const [name, content] of Object.entries(files)) {
        await fs.writeFile(path.join(root, name), content);
    }
}

/**
 * Finds where a word is drawn. The editor draws a line as one element until its highlighting
 * loads, so clicking the element that contains the word could hit another part of the line.
 */
export async function pointOfWord(editor: Locator, word: string) {
    await expect(editor).toContainText(word);

    return editor.evaluate((element, text) => {
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);

        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            const start = node.textContent?.indexOf(text) ?? -1;

            if (start !== -1) {
                const range = document.createRange();
                range.setStart(node, start);
                range.setEnd(node, start + text.length);
                const box = range.getBoundingClientRect();

                return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
            }
        }

        throw new Error(`The editor does not draw "${text}"`);
    }, word);
}

/** Puts the caret in a word the way a mouse does. */
export async function clickWord(page: Page, editor: Locator, word: string) {
    const point = await pointOfWord(editor, word);
    await page.mouse.click(point.x, point.y);
}

/** Opens the editor's context menu on a word, as a right click or a long press does. */
export async function openMenuOn(page: Page, editor: Locator, word: string) {
    const point = await pointOfWord(editor, word);
    await page.mouse.click(point.x, point.y, { button: "right" });
    const menu = page.getByRole("dialog", { name: "Editor context menu" });
    await expect(menu).toBeVisible();

    return menu;
}

/** The toolbar's language server menu while the server has a status. */
export function statusButton(page: Page, status: string | RegExp) {
    return page.getByRole("button", {
        name:
            typeof status === "string"
                ? `TypeScript language server: ${status}`
                : status,
    });
}
