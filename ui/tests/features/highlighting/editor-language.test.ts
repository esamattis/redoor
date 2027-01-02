import { LanguageSupport } from "@codemirror/language";
import { expect, test } from "vitest";
import { loadSyntaxLanguage } from "#ui/features/highlighting/editor-language.ts";
import type { SupportedSyntaxLanguage } from "#ui/features/highlighting/syntax-language.ts";

/**
 * Every supported language, so a grammar chunk that fails to build is caught. A record keyed
 * by the language makes the compiler point out a language added without a test.
 */
const LANGUAGES: Record<SupportedSyntaxLanguage, SupportedSyntaxLanguage> = {
    cpp: "cpp",
    csharp: "csharp",
    css: "css",
    go: "go",
    html: "html",
    java: "java",
    javascript: "javascript",
    jinja: "jinja",
    json: "json",
    jsx: "jsx",
    kotlin: "kotlin",
    lua: "lua",
    markdown: "markdown",
    monkeyc: "monkeyc",
    perl: "perl",
    php: "php",
    properties: "properties",
    python: "python",
    radconf: "radconf",
    ruby: "ruby",
    rust: "rust",
    shell: "shell",
    sql: "sql",
    systemd: "systemd",
    toml: "toml",
    tsx: "tsx",
    typescript: "typescript",
    xml: "xml",
    yaml: "yaml",
};

test.each(Object.values(LANGUAGES))(
    "loads the %s grammar",
    async (language) => {
        // Each grammar is imported on demand, so every one must resolve to an editor extension.
        expect(await loadSyntaxLanguage(language)).toBeInstanceOf(
            LanguageSupport,
        );
    },
);

test("loads a grammar once for every caller", async () => {
    // The editor and read-only highlighting share one grammar instead of building two.
    expect(loadSyntaxLanguage("rust")).toBe(loadSyntaxLanguage("rust"));
});
