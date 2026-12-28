# Flaky tests

## `tests/agents.test.ts` > Agents API > should keep concurrent greps independent while control commands remain responsive

- 2026-12-27: the first grep returned `timed_out: true` in `pn test`, which ran the integration and Playwright suites at once; passed in a rerun of `tests/agents.test.ts` alone.
