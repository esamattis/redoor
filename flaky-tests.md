# Flaky tests

## `tests/resumable-transfers.test.ts` > resumes copy-and-delete moves and preserves sources until publication

- 2026-12-04: timed out after 10 s in `pn test` and passed on rerun of the file alone. Another thread ran `pn test` at the same time, so CPU contention is the likely trigger.

## `tests/resumable-transfers.test.ts` > repairs a corrupted cross-agent prefix and rejects a manifest on another agent

- 2026-12-04: timed out after 10 s in `pn test` and passed on rerun of the file alone, in the same run as the other resumable-transfers timeouts.

## `tests/resumable-transfers.test.ts` > restart begins from zero and cancel deletes durable staging

- 2026-12-04: timed out after 10 s in `pn test` and passed on rerun of the file alone, in the same run as the other resumable-transfers timeouts.

## `tests/mcp.test.ts` > stateless authenticated MCP > retains a changed move source when post-copy cleanup cannot be proven safe

- 2026-12-04: timed out after 10 s in `pn test` and passed on rerun of the file alone, in the same run as the resumable-transfers timeouts.
