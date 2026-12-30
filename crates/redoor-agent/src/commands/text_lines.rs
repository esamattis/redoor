//! Bounded reading of a text file's lines and of the context around the wanted ones, shared by
//! content grep and line excerpts so both show the same lines the same way.

use super::metadata::has_common_binary_magic;
use redoor_protocol::api::search::{ContentGrepContextLine, ContentGrepMatch};
use std::{collections::VecDeque, ops::ControlFlow, path::Path};
use tokio::{
    fs::File,
    io::{AsyncBufReadExt, BufReader},
};

/// Prevents one pathological physical line from growing an agent task without bound.
pub(super) const MAX_PHYSICAL_LINE_BYTES: usize = 1024 * 1024;
/// Keeps each returned result useful while bounding serialization and transport work.
pub(super) const MAX_RETURNED_LINE_BYTES: usize = 500;

/// Hands every physical line with its one-based number to `on_line`, until the file ends or
/// `on_line` breaks. A line over [`MAX_PHYSICAL_LINE_BYTES`] is handed over as `None`, so the
/// lines after it keep their numbers.
///
/// Returns `false` when what was read is binary or could not be read. Lines may have been handed
/// over before that was found out, so the caller must keep its results until this returns.
pub(super) async fn read_text_lines(
    file: File,
    mut on_line: impl FnMut(u64, Option<&[u8]>) -> ControlFlow<()>,
) -> bool {
    let mut reader = BufReader::with_capacity(8192, file);
    let mut line = Vec::new();
    let mut line_number = 1_u64;
    let mut oversized = false;
    let mut is_first_chunk = true;

    loop {
        let buffer = match reader.fill_buf().await {
            Ok(buffer) => buffer,
            Err(_) => return false,
        };
        if buffer.is_empty() {
            if oversized || !line.is_empty() {
                // Nothing follows the last line, so it does not matter whether it breaks.
                let _ = on_line(line_number, (!oversized).then_some(&line[..]));
            }
            return true;
        }
        if is_first_chunk {
            if has_common_binary_magic(buffer) {
                return false;
            }
            is_first_chunk = false;
        }
        if buffer.contains(&0) {
            return false;
        }
        let consumed = buffer.len();
        for byte in buffer {
            if *byte == b'\n' {
                if !oversized && line.last() == Some(&b'\r') {
                    line.pop();
                }
                if on_line(line_number, (!oversized).then_some(&line[..])).is_break() {
                    return true;
                }
                line.clear();
                oversized = false;
                line_number = line_number.saturating_add(1);
            } else if !oversized {
                if line.len() < MAX_PHYSICAL_LINE_BYTES {
                    line.push(*byte);
                } else {
                    line.clear();
                    oversized = true;
                }
            }
        }
        reader.consume(consumed);
    }
}

/// Physical lines kept before and after each wanted line.
#[derive(Clone, Copy)]
pub(super) struct ContextSize {
    pub(super) before: usize,
    pub(super) after: usize,
}

/// Collects the wanted lines of one file with their context. It is private to one file, so the
/// tentative matches of a file that turns out to be binary can be dropped with it.
pub(super) struct ContextWindow<'a, W> {
    path: &'a Path,
    context: ContextSize,
    /// Decides from its number and content whether a line is wanted.
    is_wanted: W,
    /// Most lines kept, so a file full of wanted lines cannot grow the memory without bound.
    max_matches: usize,
    previous_lines: VecDeque<Option<ContentGrepContextLine>>,
    pending_after: VecDeque<usize>,
    matches: Vec<ContentGrepMatch>,
}

impl<'a, W: Fn(u64, &[u8]) -> bool> ContextWindow<'a, W> {
    /// Allocates only the caller-selected context window before reading starts.
    pub(super) fn new(
        path: &'a Path,
        context: ContextSize,
        max_matches: usize,
        is_wanted: W,
    ) -> Self {
        Self {
            path,
            context,
            is_wanted,
            max_matches,
            previous_lines: VecDeque::with_capacity(context.before),
            pending_after: VecDeque::new(),
            matches: Vec::new(),
        }
    }

    /// The wanted lines in file order, for a file that proved to be text.
    pub(super) fn into_matches(self) -> Vec<ContentGrepMatch> {
        self.matches
    }

    /// Retains bounded context while oversized placeholders preserve physical-line distance.
    pub(super) fn retain_physical_line(&mut self, line_number: u64, line: Option<&[u8]>) {
        let context_line = if self.context.before > 0 || !self.pending_after.is_empty() {
            line.map(|line| bounded_context_line(line_number, line))
        } else {
            None
        };
        for index in self.pending_after.iter().copied() {
            let matched_line_number = self.matches[index].line_number;
            if line_number.saturating_sub(matched_line_number) <= self.context.after as u64
                && let Some(context_line) = &context_line
            {
                self.matches[index].after_context.push(context_line.clone());
            }
        }
        while self.pending_after.front().is_some_and(|index| {
            line_number.saturating_sub(self.matches[*index].line_number)
                >= self.context.after as u64
        }) {
            self.pending_after.pop_front();
        }

        if let Some(line) = line
            && self.matches.len() < self.max_matches
            && (self.is_wanted)(line_number, line)
        {
            let returned_length = line.len().min(MAX_RETURNED_LINE_BYTES);
            self.matches.push(ContentGrepMatch {
                path: self.path.to_string_lossy().into_owned(),
                line_number,
                line: String::from_utf8_lossy(&line[..returned_length]).into_owned(),
                line_truncated: line.len() > MAX_RETURNED_LINE_BYTES,
                before_context: self.previous_lines.iter().flatten().cloned().collect(),
                after_context: Vec::with_capacity(self.context.after),
            });
            if self.context.after > 0 {
                self.pending_after.push_back(self.matches.len() - 1);
            }
        }

        if self.context.before > 0 {
            if self.previous_lines.len() == self.context.before {
                self.previous_lines.pop_front();
            }
            self.previous_lines.push_back(context_line);
        }
    }
}

/// Converts arbitrary file bytes to the same bounded representation used for matching lines.
fn bounded_context_line(line_number: u64, line: &[u8]) -> ContentGrepContextLine {
    let returned_length = line.len().min(MAX_RETURNED_LINE_BYTES);
    ContentGrepContextLine {
        line_number,
        line: String::from_utf8_lossy(&line[..returned_length]).into_owned(),
        line_truncated: line.len() > MAX_RETURNED_LINE_BYTES,
    }
}
