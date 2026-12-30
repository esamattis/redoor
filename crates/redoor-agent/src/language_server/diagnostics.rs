//! Turns pull diagnostics into the pushed ones the editor understands.
//!
//! `tsc --lsp` (TypeScript 7.0) only answers `textDocument/diagnostic`; it never pushes
//! diagnostics of source files, whatever the client says it supports. The editor's client
//! only handles `textDocument/publishDiagnostics`. So the agent asks after every change and
//! publishes the answers, which also keeps the round trips on the device.

use std::collections::{HashMap, VecDeque};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::time::Duration;
use tokio::time::Instant;

/// Quiet time after the last change before diagnostics are asked, so fast typing does not
/// make the server check every intermediate text.
const DEBOUNCE: Duration = Duration::from_millis(150);

/// One question the session must send to the server.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DiagnosticsQuery {
    pub(crate) uri: String,
    /// The document version the answer is about.
    pub(crate) version: i64,
}

/// Open documents whose diagnostics have to be asked again, one at a time, so many open
/// files never pile up work ahead of what the user waits for.
#[derive(Debug, Default)]
pub(crate) struct DiagnosticsBridge {
    /// Documents to ask about, the most recently edited first.
    queue: VecDeque<String>,
    /// When the queue may be worked on.
    due: Option<Instant>,
    in_flight: bool,
    /// Version and content hash of what was published last, so unchanged answers for other
    /// documents are not sent again.
    published: HashMap<String, (i64, u64)>,
}

impl DiagnosticsBridge {
    /// A document changed. Every open document is asked again, because types cross files.
    pub(crate) fn changed(&mut self, uri: &str, documents: &super::proxy::Documents) {
        self.queue.clear();
        if documents.contains_key(uri) {
            self.queue.push_back(uri.to_string());
        } else {
            self.published.remove(uri);
        }
        self.queue
            .extend(documents.keys().filter(|open| *open != uri).cloned());
        self.schedule();
    }

    /// Something outside the open documents changed what the server would answer.
    pub(crate) fn refresh(&mut self, documents: &super::proxy::Documents) {
        for uri in documents.keys() {
            if !self.queue.contains(uri) {
                self.queue.push_back(uri.clone());
            }
        }
        self.schedule();
    }

    /// Forgets everything, because the window and with it its documents went away. An answer
    /// still on its way is dropped by the proxy.
    pub(crate) fn clear(&mut self) {
        *self = Self::default();
    }

    /// Restarts the quiet time while there is something to ask.
    fn schedule(&mut self) {
        self.due = (!self.queue.is_empty()).then(|| Instant::now() + DEBOUNCE);
    }

    /// When [`Self::next`] should be called.
    pub(crate) fn deadline(&self) -> Option<Instant> {
        self.due.filter(|_| !self.in_flight)
    }

    /// The next question, once the quiet time is over and the previous one was answered.
    pub(crate) fn next(&mut self, documents: &super::proxy::Documents) -> Option<DiagnosticsQuery> {
        if self
            .deadline()
            .is_none_or(|deadline| deadline > Instant::now())
        {
            return None;
        }
        while let Some(uri) = self.queue.pop_front() {
            if let Some(version) = documents.get(&uri) {
                self.in_flight = true;
                return Some(DiagnosticsQuery {
                    version: *version,
                    uri,
                });
            }
        }
        self.due = None;
        None
    }

    /// Takes the answer to `query`: the diagnostics' JSON, or `None` when the server failed
    /// it. Returns whether it has to be published.
    pub(crate) fn answered(
        &mut self,
        query: &DiagnosticsQuery,
        items: Option<&str>,
        documents: &super::proxy::Documents,
    ) -> bool {
        self.in_flight = false;
        let Some(items) = items else { return false };
        // Positions of an older text would mark the wrong code; a newer question is queued.
        if documents.get(&query.uri) != Some(&query.version) {
            return false;
        }
        let mut hasher = DefaultHasher::new();
        items.hash(&mut hasher);
        let state = (query.version, hasher.finish());
        self.published.insert(query.uri.clone(), state) != Some(state)
    }

    /// Asks again about a document whose question the server canceled because its state
    /// changed meanwhile, which it does instead of answering with outdated diagnostics.
    pub(crate) fn retry(&mut self, uri: String) {
        self.in_flight = false;
        if !self.queue.contains(&uri) {
            self.queue.push_back(uri);
        }
        self.schedule();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::language_server::proxy::Documents;

    /// Open documents at the given versions.
    fn documents(entries: &[(&str, i64)]) -> Documents {
        entries
            .iter()
            .map(|(uri, version)| (uri.to_string(), *version))
            .collect()
    }

    /// Changes are debounced, the edited document goes first and questions never overlap.
    #[tokio::test(start_paused = true)]
    async fn asks_the_edited_document_first_and_one_at_a_time() {
        let mut bridge = DiagnosticsBridge::default();
        let open = documents(&[("a", 1), ("b", 4)]);
        bridge.changed("b", &open);
        // Typing goes on, so nothing is asked yet.
        assert_eq!(bridge.next(&open), None);
        tokio::time::advance(DEBOUNCE).await;
        let query = bridge.next(&open).expect("the quiet time is over");
        // What the user edits matters most.
        assert_eq!((query.uri.as_str(), query.version), ("b", 4));
        // The next question waits for the answer, and no deadline spins the session.
        assert_eq!(bridge.deadline(), None);
        assert!(bridge.answered(&query, Some("[]"), &open));
        // Documents depending on the edited one are asked too.
        assert_eq!(bridge.next(&open).map(|query| query.uri), Some("a".into()));
    }

    /// Answers about an older text are dropped, unchanged ones are not repeated.
    #[tokio::test(start_paused = true)]
    async fn publishes_only_current_and_changed_answers() {
        let mut bridge = DiagnosticsBridge::default();
        let query = DiagnosticsQuery {
            uri: "a".into(),
            version: 1,
        };
        // The user typed on while the server was checking.
        assert!(!bridge.answered(&query, Some("[]"), &documents(&[("a", 2)])));
        let open = documents(&[("a", 1)]);
        assert!(bridge.answered(&query, Some("[]"), &open));
        // A refresh that changed nothing must not make the editor repaint.
        assert!(!bridge.answered(&query, Some("[]"), &open));
        assert!(bridge.answered(&query, Some("[1]"), &open));
    }
}
