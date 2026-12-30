import { expect, test } from "vitest";

import { documentTitle } from "#ui/shell/document-title.tsx";

const serverInfo = { hostname: "box", version: "1.4.4" };

test("titles the browser root as the root directory", () => {
    // The root has no base name, so the slash itself identifies it.
    expect(documentTitle(serverInfo, { deviceName: "laptop", path: "/" })).toBe(
        "/@laptop | box | Redoor 1.4.4",
    );
});
