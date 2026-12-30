# Flaky tests

## `tests/language-servers.test.ts`: agent restart > leaves no language server process behind

- 2026-12-30, full `pn test`: "Timeout waiting for the language server process to be gone" after
  10 seconds. Six runs of the file alone passed afterwards.
- 2026-12-30, full `pn test`: the same timeout again, while reorganizing the UI files. Three runs of
  the file alone passed afterwards.
- The agent re-executed about 20 ms after the restart command. Unconfirmed suspicion: the
  re-exec keeps the PID, so when it happens before the killed server is reaped, the new image
  never reaps it, and the test's `kill(pid, 0)` still finds the zombie. That would be a small
  leak in the product and not only in the test.
