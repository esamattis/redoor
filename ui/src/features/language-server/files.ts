import { PREMADE_LANGUAGE_SERVERS } from "#ui/state/language-server-schema.ts";

/** Common extension-to-LSP-languageId defaults when creating a new custom server config. */
const COMMON_LANGUAGE_IDS = new Map<string, string>([
    ["ts", "typescript"],
    ["mts", "typescript"],
    ["cts", "typescript"],
    ["tsx", "typescriptreact"],
    ["js", "javascript"],
    ["mjs", "javascript"],
    ["cjs", "javascript"],
    ["jsx", "javascriptreact"],
    ["rs", "rust"],
    ["go", "go"],
    ["py", "python"],
    ["pyi", "python"],
    ["zig", "zig"],
    ["c", "c"],
    ["h", "c"],
    ["cc", "cpp"],
    ["cpp", "cpp"],
    ["cxx", "cpp"],
    ["hpp", "cpp"],
    ["java", "java"],
    ["kt", "kotlin"],
    ["rb", "ruby"],
    ["php", "php"],
    ["sh", "shellscript"],
    ["bash", "shellscript"],
    ["zsh", "shellscript"],
    ["lua", "lua"],
    ["css", "css"],
    ["scss", "scss"],
    ["html", "html"],
    ["json", "json"],
    ["jsonc", "jsonc"],
    ["yaml", "yaml"],
    ["yml", "yaml"],
    ["toml", "toml"],
    ["md", "markdown"],
    ["sql", "sql"],
    ["nix", "nix"],
    ["ex", "elixir"],
    ["exs", "elixir"],
    ["hs", "haskell"],
    ["ml", "ocaml"],
    ["swift", "swift"],
    ["cs", "csharp"],
    ["vue", "vue"],
    ["svelte", "svelte"],
]);

/** Lowercase file extension without leading dot, or null when the filename has none. */
export function fileExtension(path: string): string | null {
    const fileName = path.split("/").at(-1) ?? "";
    const match = /\.([^./]+)$/.exec(fileName);

    return match?.[1] === undefined ? null : match[1].toLowerCase();
}

/** Guesses a sensible LSP `languageId` for an extension when adding a custom server. */
export function guessLanguageId(extension: string): string {
    const lower = extension.toLowerCase();

    return COMMON_LANGUAGE_IDS.get(lower) ?? lower;
}

/**
 * The LSP language id a file is opened with. Uses `languages` when supplied (from the matched
 * server config), otherwise checks the premade built-in configs.
 */
export function languageIdForPath(
    path: string,
    languages?: Readonly<Record<string, string>>,
): string | null {
    const extension = fileExtension(path);

    if (extension === null) {
        return null;
    }

    if (languages !== undefined) {
        return languages[extension] ?? null;
    }

    for (const premade of PREMADE_LANGUAGE_SERVERS) {
        const id = premade.languages[extension];

        if (id !== undefined) {
            return id;
        }
    }

    return null;
}

/** Builds the `file:` URI a document is opened with in the language server. */
export function fileUriFromPath(path: string): string {
    return `file://${path.split("/").map(encodeURIComponent).join("/")}`;
}

/**
 * Reads the device path of a `file:` URI, or null for anything else, such as TypeScript's
 * library files bundled inside its executable. Servers escape characters differently, so
 * documents are compared by this path and never by their URI.
 */
export function pathFromFileUri(uri: string): string | null {
    const encoded = /^file:\/\/(?:localhost)?(\/[^?#]*)/.exec(uri)?.[1];

    if (encoded === undefined) {
        return null;
    }

    try {
        return decodeURIComponent(encoded);
    } catch {
        return null;
    }
}
