# Flaky tests

- 2026-12-31: `ui/e2e/serial/sandboxed-preview.spec.ts` › "loads remote images in HTML only while approved" failed with `Execution context was destroyed, most likely because of a navigation` and passed on the next full Playwright run. `remoteImageLoaded` evaluates inside the preview frame, and the poll after the last "Show images" click can hit the moment the frame is replaced; `expect.poll` does not retry when the callback throws.
