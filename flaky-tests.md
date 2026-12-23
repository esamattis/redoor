# Flaky tests

All entries below failed in one `pn test` run on 2026-12-23 while another project ran its own browser tests on the same machine (load average 28 on 8 cores), so CPU contention is the likely trigger.

## `tests/mcp.test.ts` > stateless authenticated MCP

- 2026-12-23: these four tests got `429 rate_limited` from an MCP tool call in `pn test` and passed on rerun of the file:
    - rejects an invalid resume mode without spending the idempotency key
    - replaces inline files only with an explicit valid conflict policy
    - recovers admitted background work as interrupted after server restart
    - shares a failed keyed admission without repeating remote work

## `tests/vault.test.ts` > Vault > keeps older generations openable when a middle one is destroyed

- 2026-12-23: timed out after 10 s in `pn test` and passed on rerun of the file.

## `ui/e2e/content-search.spec.ts` > Agent search > searches paths by default and only requests the active mode

- 2026-12-23: the captured path request had the query `abcd` instead of `nested-path-target` in `pn test`; passed in a rerun of the full Playwright suite.

## `ui/e2e/git-browser.spec.ts` > Git browser > loads diffs on expansion with sticky, collapsible file headers

- 2026-12-23: the last of 129 diffs still showed "Loading Git diff..." after 5 s in `pn test`; passed in a rerun of the full Playwright suite.
