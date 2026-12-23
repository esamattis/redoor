/**
 * What to check in this repo every night, and how to fix what fails. Read by the runner in
 * ~/code/project_maintenance, which also has the checks named with `use`.
 */
export default [
    { use: "toolchain" },
    {
        title: "Rust crate audit",
        command: "pnpm run audit:crates",
        fix: "Fix every reported advisory. Make exactly one commit for the crate fixes, and explain in its message which advisories were fixed.",
    },
    { use: "npm-audit" },
    {
        use: "flaky-tests",
        file: "flaky-tests.md",
        fix: "In tests, wait for log messages or poll APIs. Remove the resolved entries from `flaky-tests.md`.",
    },
    {
        use: "tests",
        commands: ["pnpm test"],
        env: { REDOOR_TEST_SKIP_DEV_SERVICE: "1" },
        fix: "Check `./log` when `pnpm test` fails.",
    },
];
