import { expect, test } from "vitest";

import { premadeLanguageServer } from "#ui/state/language-server-schema.ts";
import {
    discoverySpec,
    languageServerConfigText,
    parentDirectories,
    parseLanguageServerConfig,
    slugifyServerId,
    startRequest,
} from "#ui/features/language-server/config/config.ts";

test("reads all fields from the dialog text inputs", () => {
    const parsed = parseLanguageServerConfig({
        name: "gopls",
        group: " go ",
        command: `gopls
-mode=stdio

--flag with space
`,
        languages: `go=go
.MOD=go.mod`,
        rootMarkers: `go.mod
go.work`,
        settingsSections: "gopls, go",
        env: `A=1
B= x=y 

EMPTY=`,
        settings: '{ "staticcheck": true }',
    });

    expect(parsed).toEqual({
        ok: true,
        value: {
            name: "gopls",
            group: "go",
            // A line is one argument, spaces included, so no quoting is needed.
            command: ["gopls", "-mode=stdio", "--flag with space"],
            // Leading dots are stripped and extensions are lowercased.
            languages: { go: "go", mod: "go.mod" },
            rootMarkers: ["go.mod", "go.work"],
            settingsSections: ["gopls", "go"],
            // Values are taken literally after the first equals sign.
            env: { A: "1", B: " x=y ", EMPTY: "" },
            settings: { staticcheck: true },
        },
    });
});

test("requires name, command and at least one language mapping", () => {
    const parsed = parseLanguageServerConfig({
        name: " ",
        group: "",
        command: " ",
        languages: "",
        rootMarkers: "",
        settingsSections: "",
        env: "",
        settings: "",
    });

    expect(parsed).toMatchObject({
        ok: false,
        errors: {
            name: expect.any(String),
            command: expect.any(String),
            languages: expect.any(String),
        },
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
        name: "Test",
        group: "",
        command: "test-lsp",
        languages: "txt=plaintext",
        rootMarkers: "",
        settingsSections: "",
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
            name: "Test",
            group: "",
            command: "test-lsp",
            languages: "txt=plaintext",
            rootMarkers: "",
            settingsSections: "",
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
        name: "Custom",
        group: null,
        command: ["node", "a b.js"],
        languages: { ts: "typescript", js: "javascript" },
        rootMarkers: ["package.json"],
        settingsSections: ["custom"],
        env: { A: "1=2", B: "" },
        settings: { nested: [1, null] },
    };

    // Opening and saving the dialog without edits must not change anything.
    expect(parseLanguageServerConfig(languageServerConfigText(value))).toEqual({
        ok: true,
        value,
    });
});

test("builds discovery specs and start requests from a generic config", () => {
    const ts = premadeLanguageServer("typescript");

    if (ts === null) {
        throw new Error("missing premade typescript config");
    }

    const scoped = {
        ...ts,
        agentId: "a",
        path: "/home/code/worktrees",
        env: { A: "1" },
    };

    expect(discoverySpec(scoped)).toEqual({
        id: "typescript",
        name: "TypeScript",
        group: "typescript",
        command: ["./node_modules/.bin/tsc", "--lsp", "--stdio"],
        root_markers: ["node_modules/typescript/package.json"],
        scope_path: "/home/code/worktrees",
        path: null,
    });

    // A worktree runs in its own project root while using the parent scope's config.
    const timeouts = { idle_minutes: 30, detached_minutes: null };
    expect(
        startRequest(scoped, "/home/code/worktrees/feat-a", timeouts),
    ).toEqual({
        config_id: "typescript",
        name: "TypeScript",
        config_path: "/home/code/worktrees",
        project_root: "/home/code/worktrees/feat-a",
        command: ["./node_modules/.bin/tsc", "--lsp", "--stdio"],
        env: { A: "1" },
        settings: null,
        settings_sections: ["js/ts", "typescript", "javascript"],
        watch_files: true,
        watch_extensions: [
            "ts",
            "mts",
            "cts",
            "tsx",
            "js",
            "mjs",
            "cjs",
            "jsx",
            "json",
        ],
        timeouts,
        stops: [],
    });
});

test("lists parent directories and creates unique slug ids", () => {
    expect(parentDirectories("/home/code/redoor-worktrees/feat-a")).toEqual([
        "/home/code/redoor-worktrees",
        "/home/code",
        "/home",
    ]);
    expect(slugifyServerId("Pyright LSP", new Set(["pyright_lsp"]))).toBe(
        "pyright_lsp_2",
    );
});
