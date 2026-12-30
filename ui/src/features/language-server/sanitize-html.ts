import rehypeSanitize from "rehype-sanitize";

/** The sanitizer's tree, named through the plugin because `hast` is not a direct dependency. */
type HtmlRoot = ReturnType<ReturnType<typeof rehypeSanitize>>;

type HtmlNode = HtmlRoot["children"][number];

/**
 * What documentation from a language server may contain: text formatting, code and web links.
 * It has no images or other elements that load anything, because project code decides the text
 * and a remote image would tell its author when it was read. Only the classes CodeMirror's
 * own highlighting generates pass, so the text cannot dress itself up as part of the app.
 */
const sanitize = rehypeSanitize({
    tagNames: [
        ..."a b blockquote br code del em h1 h2 h3 h4 h5 h6 hr i kbd li ol p pre".split(
            " ",
        ),
        ..."s span strong sub sup table tbody td th thead tr ul".split(" "),
    ],
    attributes: {
        a: ["href"],
        ol: ["start"],
        span: [["className", /^ͼ/, "cm-comment"]],
    },
    protocols: { href: ["http", "https"] },
    strip: ["script", "style"],
});

/** Copies parsed nodes into the sanitizer's tree, with only the attributes it could keep. */
function toTree(nodes: Iterable<Node>): HtmlNode[] {
    return [...nodes].flatMap((node): HtmlNode[] => {
        if (node instanceof Text) {
            return [{ type: "text", value: node.data }];
        }

        if (!(node instanceof HTMLElement)) {
            return [];
        }

        return [
            {
                type: "element",
                tagName: node.localName,
                properties: {
                    href: node.getAttribute("href") ?? undefined,
                    start:
                        node instanceof HTMLOListElement
                            ? node.start
                            : undefined,
                    className: [...node.classList],
                },
                children: toTree(node.childNodes).filter(
                    (child) => child.type !== "doctype",
                ),
            },
        ];
    });
}

/** Escapes text for use between tags and inside double-quoted attributes. */
function escapeHtml(text: string): string {
    return text
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;");
}

/** Writes the few attributes the sanitizer leaves. */
function attributesHtml(node: Extract<HtmlNode, { type: "element" }>): string {
    const { href, start, className } = node.properties;
    let html = "";

    // The sanitizer lets relative links through, which would lead into redoor itself.
    if (typeof href === "string" && /^https?:\/\//i.test(href)) {
        html += ` href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer"`;
    }

    if (typeof start === "number") {
        html += ` start="${String(start)}"`;
    }

    if (Array.isArray(className)) {
        html += ` class="${escapeHtml(className.join(" "))}"`;
    }

    return html;
}

/** Writes sanitized nodes back to HTML, which is what the LSP client inserts. */
function toHtml(nodes: readonly HtmlNode[]): string {
    return nodes
        .map((node) => {
            if (node.type === "text") {
                return escapeHtml(node.value);
            }

            if (node.type !== "element") {
                return "";
            }

            const opening = `<${node.tagName}${attributesHtml(node)}>`;

            return node.tagName === "br" || node.tagName === "hr"
                ? opening
                : `${opening}${toHtml(node.children)}</${node.tagName}>`;
        })
        .join("");
}

/**
 * Cleans HTML rendered from a language server's markdown before it reaches a tooltip. The
 * browser parses it into a document that runs and loads nothing, and the markdown preview's
 * sanitizer then keeps only what the stricter list above names.
 */
export function sanitizeLanguageServerHtml(html: string): string {
    const parsed = new DOMParser().parseFromString(html, "text/html");

    return toHtml(
        sanitize({ type: "root", children: toTree(parsed.body.childNodes) })
            .children,
    );
}
