//! Filename and content search bodies shared by REST and the agent protocol.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::cmp::Ordering;

/// Bounds per-match context so the fixed result ceiling also bounds response memory.
pub const MAX_GREP_CONTEXT_LINES: u64 = 20;
/// Most lines one line excerpts request may ask for, over all its files together. Together with
/// [`MAX_GREP_CONTEXT_LINES`] it bounds the answer, however many files the lines are in.
pub const MAX_EXCERPT_LINES: usize = 1000;
/// Deadline of a line excerpts request. It is fixed because the lines are few and known, so only
/// a slow disk or waiting behind other searches can take long. The server waits by it too.
pub const LINE_EXCERPTS_TIMEOUT_SECONDS: u64 = 15;
/// Most paths a path search returns. The agent keeps this many while it walks and the server
/// keeps the same number of streamed matches, so both end with the same list.
pub const FILE_SEARCH_RESULT_LIMIT: usize = 100;

/// Controls how letter case affects path and content search matching.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, Type, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum CaseSensitivity {
    /// Uses case-insensitive matching until the query contains an uppercase letter.
    #[default]
    Smart,
    /// Requires query and candidate letter case to match exactly.
    Sensitive,
    /// Ignores letter case regardless of the query's capitalization.
    Insensitive,
}

/// Search deadline REST callers get when they do not choose one.
fn default_file_search_timeout_seconds() -> u64 {
    5
}

/// Default for REST search options that are on unless a caller turns them off.
fn default_true() -> bool {
    true
}

/// Describes one matching remote path without requiring additional metadata calls.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type, JsonSchema)]
pub struct FileSearchEntry {
    pub name: String,
    pub path: String,
    #[serde(rename = "type")]
    // Only the published MCP schema lists the values; the wire type stays an open string, so a
    // new kind from a newer agent does not make the whole response unreadable.
    #[schemars(extend("enum" = ["directory", "file"]))]
    pub file_type: String,
    /// Fuzzy match score, higher is better. Streamed matches arrive in walk order, so clients
    /// need the score to rank them the way the agent does.
    #[schemars(description = "Higher is better")]
    pub score: u32,
}

impl FileSearchEntry {
    /// Orders better matches first: higher score, then path, so equal scores still rank the
    /// same way on the agent, the server and in the browser.
    pub fn rank(&self, other: &Self) -> Ordering {
        other
            .score
            .cmp(&self.score)
            .then_with(|| self.path.cmp(&other.path))
    }
}

/// The best [`FILE_SEARCH_RESULT_LIMIT`] path matches seen so far, best first.
///
/// The agent uses it to decide which matches to stream and the server to rebuild the final
/// list from the stream. Sharing it keeps both ends on the same ranking, so the streamed
/// matches reduce to exactly the agent's own top list.
#[derive(Debug, Default)]
pub struct FileSearchRanking {
    entries: Vec<FileSearchEntry>,
}

impl FileSearchRanking {
    /// Keeps the candidate if it ranks among the best and returns it, so the caller can
    /// forward exactly the matches that changed the list.
    pub fn offer(&mut self, candidate: FileSearchEntry) -> Option<&FileSearchEntry> {
        let position = self
            .entries
            .partition_point(|entry| entry.rank(&candidate).is_le());
        if position >= FILE_SEARCH_RESULT_LIMIT {
            return None;
        }
        self.entries.insert(position, candidate);
        self.entries.truncate(FILE_SEARCH_RESULT_LIMIT);
        self.entries.get(position)
    }

    /// The retained matches, best first.
    pub fn into_entries(self) -> Vec<FileSearchEntry> {
        self.entries
    }
}

/// One line of a streamed path search.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum FileSearchEvent {
    /// A path that entered the agent's current top list. Later matches may push it out, so
    /// clients keep only the best [`FILE_SEARCH_RESULT_LIMIT`].
    Match { entry: FileSearchEntry },
    /// The last line: the walk ended, by itself or at its deadline.
    Done {
        timed_out: bool,
        #[specta(type = specta_typescript::Number)]
        duration_ms: u64,
    },
}

/// Carries bounded filename-search controls while the route identifies the agent and root path.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct FindRequest {
    pub query: String,
    #[serde(default = "default_file_search_timeout_seconds")]
    #[specta(type = specta_typescript::Number)]
    pub timeout: u64,
    #[serde(default)]
    pub include_hidden: bool,
    #[serde(default = "default_true")]
    pub respect_gitignore: bool,
    #[serde(default)]
    pub case_sensitivity: CaseSensitivity,
    /// Skips files on the agent, so the result limit is spent on directories when only a
    /// folder is wanted, for example to pick a narrower search scope.
    #[serde(default)]
    pub directories_only: bool,
}

/// Returns the best paths discovered before traversal completed or reached its deadline.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct FileSearchResponse {
    pub results: Vec<FileSearchEntry>,
    pub timed_out: bool,
    #[specta(type = specta_typescript::Number)]
    pub duration_ms: u64,
}

/// Identifies one bounded context line adjacent to a grep match.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type, JsonSchema)]
pub struct ContentGrepContextLine {
    #[specta(type = specta_typescript::Number)]
    pub line_number: u64,
    pub line: String,
    pub line_truncated: bool,
}

/// Identifies one matching physical line and its independently retained context.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type, JsonSchema)]
pub struct ContentGrepMatch {
    pub path: String,
    #[specta(type = specta_typescript::Number)]
    pub line_number: u64,
    pub line: String,
    pub line_truncated: bool,
    pub before_context: Vec<ContentGrepContextLine>,
    pub after_context: Vec<ContentGrepContextLine>,
}

/// Carries bounded content-search controls while the route identifies the agent and root path.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct GrepRequest {
    pub query: String,
    #[serde(default = "default_file_search_timeout_seconds")]
    #[specta(type = specta_typescript::Number)]
    pub timeout: u64,
    #[serde(default)]
    pub include_hidden: bool,
    #[serde(default = "default_true")]
    pub respect_gitignore: bool,
    #[serde(default)]
    pub fixed_string: bool,
    #[serde(default)]
    pub case_sensitivity: CaseSensitivity,
    #[serde(default)]
    #[specta(type = specta_typescript::Number)]
    pub before_context: u64,
    #[serde(default)]
    #[specta(type = specta_typescript::Number)]
    pub after_context: u64,
}

/// Asks for the code around lines whose positions are already known, such as the references a
/// language server found, so the browser does not download whole files to show them.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct LineExcerptsRequest {
    pub files: Vec<LineExcerptsFile>,
    /// Lines wanted before and after each line, at most [`MAX_GREP_CONTEXT_LINES`].
    #[specta(type = specta_typescript::Number)]
    pub context: u64,
}

impl LineExcerptsRequest {
    /// Checks the limits every part of the system relies on and names the first one broken.
    ///
    /// Shared so the server rejects a bad request before it contacts the agent, while the agent
    /// checks again because it does not trust the wire.
    pub fn validate(&self) -> Result<(), String> {
        if self.files.is_empty() {
            return Err("Line excerpts need at least one file".to_string());
        }
        if self.context > MAX_GREP_CONTEXT_LINES {
            return Err(format!(
                "Line excerpts context must be between 0 and {MAX_GREP_CONTEXT_LINES} lines per direction"
            ));
        }
        // Counted with a cap on the files too: files without lines would otherwise be free.
        if self.files.len() > MAX_EXCERPT_LINES || self.line_count() > MAX_EXCERPT_LINES {
            return Err(format!(
                "Line excerpts are limited to {MAX_EXCERPT_LINES} lines per request"
            ));
        }
        for file in &self.files {
            if !file.path.starts_with('/') {
                return Err("Line excerpts paths must be absolute".to_string());
            }
            if file.lines.contains(&0) {
                return Err("Line excerpts line numbers start at 1".to_string());
            }
        }
        Ok(())
    }

    /// Lines asked for over all files, as sent, so duplicates count too.
    pub fn line_count(&self) -> usize {
        self.files.iter().map(|file| file.lines.len()).sum()
    }
}

/// The wanted lines of one file. They may repeat and come in any order.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct LineExcerptsFile {
    pub path: String,
    /// Line numbers starting at 1.
    #[specta(type = Vec<specta_typescript::Number>)]
    pub lines: Vec<u64>,
}

/// Returns matches completed before the grep deadline or supersession signal.
#[derive(Debug, Clone, Serialize, Deserialize, Type, JsonSchema)]
pub struct ContentGrepResponse {
    pub results: Vec<ContentGrepMatch>,
    pub timed_out: bool,
    pub cancelled: bool,
    pub truncated: bool,
    #[specta(type = specta_typescript::Number)]
    pub omitted_long_lines: u64,
    #[specta(type = specta_typescript::Number)]
    pub duration_ms: u64,
}

/// One line of a streamed content search.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ContentGrepEvent {
    /// One matching line, sent as soon as its file is known to be text.
    Match { entry: ContentGrepMatch },
    /// The last line, with the summary the whole search shares.
    Done {
        timed_out: bool,
        cancelled: bool,
        truncated: bool,
        #[specta(type = specta_typescript::Number)]
        omitted_long_lines: u64,
        #[specta(type = specta_typescript::Number)]
        duration_ms: u64,
    },
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Builds an entry whose path doubles as its name.
    fn entry(path: &str, score: u32) -> FileSearchEntry {
        FileSearchEntry {
            name: path.to_string(),
            path: path.to_string(),
            file_type: "file".to_string(),
            score,
        }
    }

    /// Verifies the ranking keeps the best entries in rank order and reports only entries
    /// that entered, which is what decides whether the agent streams a match.
    #[test]
    fn ranking_keeps_the_best_entries_in_order() {
        let mut ranking = FileSearchRanking::default();
        for index in 0..FILE_SEARCH_RESULT_LIMIT {
            // Every entry enters while the list has room.
            assert!(ranking.offer(entry(&format!("/f{index:03}"), 10)).is_some());
        }
        // A worse score cannot enter a full list.
        assert!(ranking.offer(entry("/worse", 9)).is_none());
        // An equal score with a later path ranks below every kept entry.
        assert!(ranking.offer(entry("/zzz", 10)).is_none());
        // A better score enters and is returned for streaming.
        assert_eq!(
            ranking
                .offer(entry("/better", 11))
                .map(|kept| kept.path.clone()),
            Some("/better".to_string())
        );
        let entries = ranking.into_entries();
        // The list stays at its limit, best first, and the weakest entry fell out.
        assert_eq!(entries.len(), FILE_SEARCH_RESULT_LIMIT);
        assert_eq!(entries[0].path, "/better");
        assert_eq!(entries.last().map(|last| last.path.as_str()), Some("/f098"));
    }
}
