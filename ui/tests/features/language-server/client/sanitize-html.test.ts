// @vitest-environment jsdom

import { expect, test } from "vitest";

import { sanitizeLanguageServerHtml } from "#ui/features/language-server/client/sanitize-html.ts";

test("keeps formatting, highlighting and web links", () => {
    const html =
        '<p>A <strong>b</strong></p><pre><code><span class="ͼ1a">let</span> x &lt; 1</code></pre>';

    // Documentation must stay readable, with the classes the highlighter made.
    expect(sanitizeLanguageServerHtml(html)).toBe(html);
    // Links leave the app in a new tab, so following one never discards the editor.
    expect(
        sanitizeLanguageServerHtml('<a href="https://docs.rs/x">x</a>'),
    ).toBe(
        '<a href="https://docs.rs/x" target="_blank" rel="noopener noreferrer">x</a>',
    );
});

test.each([
    ["scripts", "<script>alert(1)</script>"],
    ["event handlers", '<p onclick="alert(1)">x</p>'],
    ["script links", '<a href="javascript:alert(1)">x</a>'],
    ["links into the app", '<a href="/api/v1/logout">x</a>'],
    ["remote images", '<img src="https://evil.example/p.png">'],
    ["frames", '<iframe src="https://evil.example"></iframe>'],
    ["styles", "<style>*{display:none}</style>"],
    ["inline styles", '<p style="background:url(https://evil.example)">x</p>'],
    ["SVG", '<svg><a href="https://evil.example"><text>x</text></a></svg>'],
    ["app classes", '<span class="fixed inset-0">x</span>'],
    ["forms", '<form action="https://evil.example"><input name="a"></form>'],
])("removes %s", (_name, html) => {
    const clean = sanitizeLanguageServerHtml(html);
    // Project code decides this text, so it may neither run nor load nor imitate the app.
    expect(clean).not.toMatch(
        /script|onclick|href|img|iframe|style|evil|svg|fixed|form|input/,
    );
});
