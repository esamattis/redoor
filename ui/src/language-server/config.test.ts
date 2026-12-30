import { expect, test } from "vitest";

import { getLanguageServerConfig } from "#ui/user-state";
import {
    languageServerConfigText,
    parseLanguageServerConfig,
    startRequest,
} from "./config";

test("reads arguments, variables and settings from their text fields", () => {
    const parsed = parseLanguageServerConfig({
        command: `./node_modules/.bin/tsc
--lsp

--stdio with space
`,
        env: `A=1
B= x=y 

EMPTY=`,
        settings: '{ "check": { "command": "clippy" } }',
    });

    expect(parsed).toEqual({
        ok: true,
        value: {
            // A line is one argument, spaces included, so no quoting is needed.
            command: ["./node_modules/.bin/tsc", "--lsp", "--stdio with space"],
            // Values are taken literally after the first equals sign.
            env: { A: "1", B: " x=y ", EMPTY: "" },
            settings: { check: { command: "clippy" } },
        },
    });
});

test("empty fields mean the defaults", () => {
    expect(
        parseLanguageServerConfig({ command: " ", env: "", settings: " " }),
    ).toEqual({
        ok: true,
        // Null and not an empty list, which the agent could not start.
        value: { command: null, env: {}, settings: null },
    });
});

test.each([
    ["no equals sign", "PATH"],
    ["no name", "=value"],
    [
        "a duplicate",
        `A=1
A=2`,
    ],
])("refuses environment lines with %s", (_name, env) => {
    const parsed = parseLanguageServerConfig({
        command: "",
        env,
        settings: "",
    });
    // The dialog shows the error beside the field instead of saving something else.
    expect(parsed).toMatchObject({
        ok: false,
        errors: { env: expect.any(String) },
    });
});

test.each(["{", "[]", "1", "null", '"text"'])(
    "refuses settings that are not a JSON object: %s",
    (settings) => {
        const parsed = parseLanguageServerConfig({
            command: "",
            env: "BROKEN",
            settings,
        });

        // Both mistakes are reported, so fixing one does not reveal the next.
        expect(parsed).toMatchObject({
            ok: false,
            errors: {
                env: expect.any(String),
                settings: expect.any(String),
            },
        });
    },
);

test("a saved configuration reads back unchanged from its text", () => {
    const value = {
        command: ["node", "a b.js"],
        env: { A: "1=2", B: "" },
        settings: { nested: [1, null] },
    };

    // Opening and saving the dialog without edits must not change anything.
    expect(parseLanguageServerConfig(languageServerConfigText(value))).toEqual({
        ok: true,
        value,
    });
});

test("the start request carries the whole configuration", () => {
    const config = getLanguageServerConfig([], {
        agentId: "a",
        configRoot: "/main",
        kind: "typescript",
    });

    // A linked worktree runs in its own root with the main worktree's configuration.
    expect(startRequest({ ...config, env: { A: "1" } }, "/worktree")).toEqual({
        kind: "typescript",
        project_root: "/worktree",
        command: null,
        env: { A: "1" },
        settings: null,
    });
});
