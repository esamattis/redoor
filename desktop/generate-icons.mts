#!/usr/bin/env node
import {
    copyFile,
    mkdir,
    mkdtemp,
    readFile,
    rm,
    writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { $ } from "zx";

const rootDirectory = fileURLToPath(new URL("../", import.meta.url));

const iconDirectory = join(rootDirectory, "desktop/src-tauri/icons");

/** Icon canvas in SVG units, as in Apple's icon template. */
const canvas = 1024;

/** One look of the logo and the files made from it. */
type IconSet = {
    /** Side length of the rounded square; the rest of the canvas stays transparent. */
    size: number;
    /** Outputs of `tauri icon` to keep, by the name they get in the repository. */
    files: Record<string, string>;
};

const iconSets: IconSet[] = [
    // macOS icons have a transparent margin; without it the logo looks bigger than its neighbors.
    { size: 824, files: { "icon.icns": "icon.icns" } },
    // Linux launchers add their own margin.
    {
        size: 1024,
        files: {
            "32x32.png": "32x32.png",
            "128x128.png": "128x128.png",
            "128x128@2x.png": "128x128@2x.png",
            "512x512.png": "icon.png",
        },
    },
];

/** Cuts the square logo to a rounded one in the middle of the canvas. */
function roundedLogo(logo: string, size: number): string {
    const offset = (canvas - size) / 2;
    const radius = Math.round(size * 0.225);
    const nested = logo.replace(
        /^<svg /,
        `<svg x="${offset}" y="${offset}" width="${size}" height="${size}" `,
    );

    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${canvas} ${canvas}">
<clipPath id="rounded"><rect x="${offset}" y="${offset}" width="${size}" height="${size}" rx="${radius}" /></clipPath>
<g clip-path="url(#rounded)">${nested}</g>
</svg>`;
}

const logo = await readFile(
    join(rootDirectory, "ui/public/logo-dark.svg"),
    "utf8",
);

const temporaryDirectory = await mkdtemp(join(tmpdir(), "redoor-icons-"));
await mkdir(iconDirectory, { recursive: true });

for (const { size, files } of iconSets) {
    const source = join(temporaryDirectory, `${size}.svg`);
    const output = join(temporaryDirectory, `${size}`);
    await writeFile(source, roundedLogo(logo, size));
    await $({ cwd: rootDirectory })`tauri icon ${source} --output ${output}`;

    for (const [name, generated] of Object.entries(files)) {
        await copyFile(join(output, generated), join(iconDirectory, name));
    }
}

await rm(temporaryDirectory, { recursive: true, force: true });
console.log(`Generated the app icons in ${iconDirectory}`);
