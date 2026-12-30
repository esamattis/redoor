import type { LanguageServerKind } from "#bindings/LanguageServerKind";

/**
 * The LSP language id of each file type a language server is offered for. It doubles as the
 * list of supported files, so other files never cost the agent a discovery request.
 */
const LANGUAGE_IDS = new Map([
    ["ts", "typescript"],
    ["mts", "typescript"],
    ["cts", "typescript"],
    ["tsx", "typescriptreact"],
    ["js", "javascript"],
    ["mjs", "javascript"],
    ["cjs", "javascript"],
    ["jsx", "javascriptreact"],
    ["rs", "rust"],
]);

/** Names the servers the way their users know them. */
export const languageServerNames = {
    typescript: "TypeScript",
    rust_analyzer: "rust-analyzer",
} satisfies Record<LanguageServerKind, string>;

/** The language id a file is opened with, or null when no supported server handles it. */
export function languageIdForPath(path: string): string | null {
    const extension = /\.([a-z]+)$/.exec(path)?.[1];

    return extension === undefined
        ? null
        : (LANGUAGE_IDS.get(extension) ?? null);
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
