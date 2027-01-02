#!/usr/bin/env node
import { chmod, copyFile, mkdir, readFile, rm } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { $, glob } from "zx";

const rootDirectory = fileURLToPath(new URL("../", import.meta.url));

const tauriDirectory = join(rootDirectory, "desktop/src-tauri");

const usage = `Usage: pnpm desktop:build [options]

Builds the desktop app for this platform.

  --binary <path>    Use this redoor binary instead of building the UI and a release redoor
  --bundles <list>   Packages to build: deb,rpm,appimage or app,dmg (default: all of the platform)
  --no-bundle        Build only the executable, for the e2e tests
  --debug            Build the shell without optimizations
  --help             Show this help`;

/**
 * Apple variables that Tauri takes as configured even when they are empty, which is how CI
 * passes secrets that do not exist.
 */
const appleVariables = [
    "APPLE_CERTIFICATE",
    "APPLE_CERTIFICATE_PASSWORD",
    "APPLE_SIGNING_IDENTITY",
    "APPLE_ID",
    "APPLE_PASSWORD",
    "APPLE_TEAM_ID",
    "APPLE_API_ISSUER",
    "APPLE_API_KEY",
    "APPLE_API_KEY_PATH",
];

const { values: options } = parseArgs({
    options: {
        binary: { type: "string" },
        bundles: { type: "string" },
        "no-bundle": { type: "boolean", default: false },
        debug: { type: "boolean", default: false },
        help: { type: "boolean", default: false },
    },
});

if (options.help) {
    console.log(usage);
    process.exit(0);
}

// Show the progress of the long builds.
$.verbose = true;
$.cwd = rootDirectory;

/** Reads the version the app gets, so that a release bumps only the root manifest. */
async function readVersion(): Promise<string> {
    const manifest = await readFile(join(rootDirectory, "Cargo.toml"), "utf8");
    const version = /^\[workspace\.package\]$[^[]*?^version = "([^"]+)"$/m.exec(
        manifest,
    )?.[1];

    if (version === undefined) {
        throw new Error("The root Cargo.toml has no workspace.package version");
    }

    return version;
}

/** Asks the compiler, because Tauri looks the sidecar up under the same target name. */
async function readHostTarget(): Promise<string> {
    const output = await $({ quiet: true })`rustc -vV`;
    const target = /^host: (.+)$/m.exec(output.stdout)?.[1];

    if (target === undefined) throw new Error("rustc did not report its host");

    return target;
}

/** Returns the binary to wrap, building it with a fresh UI when none was given. */
async function prepareBinary(): Promise<string> {
    if (options.binary !== undefined) {
        return resolve(
            process.env["INIT_CWD"] ?? process.cwd(),
            options.binary,
        );
    }

    await $`vite build ./ui`;
    await $`cargo build --locked --release`;

    return join(rootDirectory, "target/release/redoor");
}

/** Puts the binary where Tauri's `externalBin` setting expects it. */
async function placeSidecar(binary: string, target: string): Promise<void> {
    const directory = join(tauriDirectory, "binaries");
    const sidecar = join(directory, `redoor-sidecar-${target}`);
    await mkdir(directory, { recursive: true });
    // Writing into the old file would fail while an app built from it still runs.
    await rm(sidecar, { force: true });
    await copyFile(binary, sidecar);
    await chmod(sidecar, 0o755);
}

/**
 * Values that are only known now. The ad-hoc identity of the configuration file has to go when
 * a real certificate is used, since Tauri refuses a certificate that does not match it.
 */
function configOverrides(version: string, hasCertificate: boolean): string {
    return JSON.stringify(
        hasCertificate
            ? { version, bundle: { macOS: { signingIdentity: null } } }
            : { version },
    );
}

/** Lists the packages of this build. Tauri also keeps its packaging tools deeper in there. */
async function printResults(directory: string): Promise<void> {
    const packages = await glob("*/*.{deb,rpm,AppImage,dmg}", {
        cwd: directory,
        absolute: true,
    });

    for (const path of packages) console.log(relative(rootDirectory, path));
}

const environment = { ...process.env };

for (const name of appleVariables) {
    if (environment[name] === "") delete environment[name];
}

const [version, target, binary] = await Promise.all([
    readVersion(),
    readHostTarget(),
    prepareBinary(),
]);

await placeSidecar(binary, target);

const profileDirectory = join(
    tauriDirectory,
    "target",
    options.debug ? "debug" : "release",
);

const bundleDirectory = join(profileDirectory, "bundle");
// Packages of an older version would otherwise be reported and published too.
await rm(bundleDirectory, { recursive: true, force: true });

const flags = [
    ...(options.debug ? ["--debug"] : []),
    ...(options["no-bundle"] ? ["--no-bundle"] : []),
    ...(options.bundles === undefined ? [] : ["--bundles", options.bundles]),
];

const overrides = configOverrides(
    version,
    environment["APPLE_CERTIFICATE"] !== undefined ||
        environment["APPLE_SIGNING_IDENTITY"] !== undefined,
);

await $({
    cwd: join(rootDirectory, "desktop"),
    env: environment,
})`tauri build --ci --config ${overrides} ${flags} -- --locked`;

console.log(
    `Built ${relative(rootDirectory, join(profileDirectory, "redoor-desktop"))} ${version}`,
);

if (!options["no-bundle"]) await printResults(bundleDirectory);
