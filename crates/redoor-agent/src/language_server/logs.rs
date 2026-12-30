//! Bounded log of one language server: what redoor did with it, its stderr and what it
//! reported through `window/logMessage`.
//!
//! LSP traffic, environment values and settings are never written here, because the log is
//! shown to people who debug a server and may paste it elsewhere.

use redoor_protocol::{
    api::language_servers::{
        LanguageServerLogLine, LanguageServerLogResponse, LanguageServerLogSource,
    },
    ids::UnixTimestampMillis,
};
use std::collections::VecDeque;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use tokio::io::{AsyncRead, AsyncReadExt};

/// Most text kept per server.
const MAX_LOG_BYTES: usize = 256 * 1024;
/// Most lines kept per server, which bounds the overhead of very short ones.
const MAX_LOG_LINES: usize = 2000;
/// Longest kept line; the rest of a longer one is dropped.
pub(super) const MAX_LINE_BYTES: usize = 4 * 1024;
/// Largest encoded answer to one log request, so it stays a small control frame.
const MAX_RESPONSE_BYTES: usize = 128 * 1024;
/// Stderr lines quoted when a server fails, enough for an error with its cause.
const FAILURE_TAIL_LINES: usize = 5;

/// The ring itself; the oldest lines make room for new ones.
#[derive(Debug, Default)]
struct LogRing {
    lines: VecDeque<LanguageServerLogLine>,
    bytes: usize,
    last_seq: u64,
}

impl LogRing {
    /// Appends one line and drops the oldest ones above the bounds.
    fn push(&mut self, source: LanguageServerLogSource, text: &str) {
        let text = truncate(text.trim_end(), MAX_LINE_BYTES).to_string();
        self.last_seq += 1;
        self.bytes += text.len();
        self.lines.push_back(LanguageServerLogLine {
            seq: self.last_seq,
            at: UnixTimestampMillis::now(),
            source,
            text,
        });
        while self.bytes > MAX_LOG_BYTES || self.lines.len() > MAX_LOG_LINES {
            let Some(dropped) = self.lines.pop_front() else {
                break;
            };
            self.bytes -= dropped.text.len();
        }
    }
}

/// Cheap-to-clone handle to one server's log, shared by its session, its stderr reader and
/// the registry. It outlives the process, so a stopped server can still be explained.
#[derive(Debug, Clone, Default)]
pub(crate) struct ServerLogs(Arc<Mutex<LogRing>>);

impl ServerLogs {
    /// Locks the ring, tolerating poison because every operation leaves it valid.
    fn ring(&self) -> MutexGuard<'_, LogRing> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Records something redoor did.
    pub(crate) fn redoor(&self, text: impl AsRef<str>) {
        self.push(LanguageServerLogSource::Redoor, text.as_ref());
    }

    /// Records text, one entry per line.
    pub(crate) fn push(&self, source: LanguageServerLogSource, text: &str) {
        let mut ring = self.ring();
        for line in text.lines() {
            ring.push(source, line);
        }
    }

    /// Retained lines after `after`, oldest first, as many as fit one response.
    pub(crate) fn after(&self, after: Option<u64>) -> LanguageServerLogResponse {
        let mut size = 0;
        let lines = self
            .ring()
            .lines
            .iter()
            .filter(|line| after.is_none_or(|after| line.seq > after))
            .take_while(|line| {
                // Measured as encoded, because escaping can make a line much longer.
                size += serde_json::to_string(line).map_or(0, |json| json.len() + 1);
                size <= MAX_RESPONSE_BYTES
            })
            .cloned()
            .collect();
        LanguageServerLogResponse { lines }
    }

    /// The last stderr lines, which usually say why a server failed.
    pub(crate) fn stderr_tail(&self) -> String {
        let ring = self.ring();
        let mut lines: Vec<&str> = ring
            .lines
            .iter()
            .rev()
            .filter(|line| line.source == LanguageServerLogSource::Stderr && !line.text.is_empty())
            .take(FAILURE_TAIL_LINES)
            .map(|line| line.text.as_str())
            .collect();
        lines.reverse();
        lines.join("\n")
    }

    /// Records a server's stderr until it closes, keeping at most one bounded line in memory.
    pub(crate) async fn follow_stderr(self, mut stderr: impl AsyncRead + Unpin) {
        let mut line = Vec::new();
        let mut buffer = [0u8; 4096];
        while let Ok(count) = stderr.read(&mut buffer).await
            && count > 0
        {
            for byte in &buffer[..count] {
                if *byte == b'\n' {
                    self.push_stderr(&line);
                    line.clear();
                } else if line.len() < MAX_LINE_BYTES {
                    line.push(*byte);
                }
            }
        }
        if !line.is_empty() {
            self.push_stderr(&line);
        }
    }

    /// Records one raw stderr line.
    fn push_stderr(&self, line: &[u8]) {
        self.ring().push(
            LanguageServerLogSource::Stderr,
            &String::from_utf8_lossy(line),
        );
    }
}

/// The longest prefix of `text` within `limit` bytes that does not cut a character.
pub(super) fn truncate(text: &str, limit: usize) -> &str {
    &text[..text.floor_char_boundary(limit)]
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Both bounds hold and the newest lines win.
    #[test]
    fn ring_drops_the_oldest_lines() {
        let logs = ServerLogs::default();
        for index in 0..MAX_LOG_LINES + 10 {
            logs.redoor(format!("line {index}"));
        }
        // The line bound applies to short lines.
        assert_eq!(logs.ring().lines.len(), MAX_LOG_LINES);
        // Sequence numbers keep counting, so a reader notices what it missed.
        assert_eq!(logs.ring().lines.front().map(|line| line.seq), Some(11));
        for _ in 0..100 {
            logs.redoor("å".repeat(MAX_LINE_BYTES));
        }
        // The byte bound applies to long ones, which are cut at a character boundary.
        assert!(logs.ring().bytes <= MAX_LOG_BYTES);
        assert_eq!(
            logs.ring().lines.back().map(|line| line.text.len()),
            Some(MAX_LINE_BYTES)
        );
    }

    /// Reading in steps returns every line once and each answer is bounded.
    #[test]
    fn reading_after_a_position_pages_through_the_log() {
        let logs = ServerLogs::default();
        for _ in 0..60 {
            logs.redoor("x".repeat(4000));
        }
        let mut after = None;
        let mut seen = Vec::new();
        loop {
            let page = logs.after(after);
            // An oversized answer would hold up the connection's control lane.
            assert!(serde_json::to_string(&page).unwrap().len() <= MAX_RESPONSE_BYTES + 64);
            let Some(last) = page.lines.last() else { break };
            after = Some(last.seq);
            seen.extend(page.lines.iter().map(|line| line.seq));
        }
        // No line is skipped or repeated between pages.
        assert_eq!(seen, (1..=60).collect::<Vec<_>>());
    }

    /// Stderr is kept line by line, including a last line without a newline.
    #[tokio::test]
    async fn stderr_is_split_into_bounded_lines() {
        let logs = ServerLogs::default();
        let long = "y".repeat(MAX_LINE_BYTES * 2);
        let text = format!("first\n{long}\nlast");
        logs.clone().follow_stderr(text.as_bytes()).await;
        let lines: Vec<_> = logs.after(None).lines;
        // One endless line must not be collected whole before it is cut.
        assert_eq!(lines[1].text.len(), MAX_LINE_BYTES);
        // A crash message often lacks the final newline.
        assert_eq!(lines[2].text, "last");
        assert!(logs.stderr_tail().ends_with("last"));
    }
}
