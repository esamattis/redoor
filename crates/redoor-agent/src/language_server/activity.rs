//! What a language server is busy with, so the editor can say why results are missing.
//!
//! Servers report work in two ways: `$/progress` per task, and rust-analyzer's
//! `experimental/serverStatus`, which also covers the moments between its tasks. Both are
//! reduced to the one activity shown to people, and reports are thinned out, because
//! indexing sends hundreds of them per second.

use redoor_protocol::api::language_servers::LanguageServerActivity;
use serde::Deserialize;
use serde_json::{Value, value::RawValue};
use std::collections::VecDeque;
use std::time::Duration;
use tokio::sync::watch;
use tokio::time::Instant;

/// Tasks followed at once; the oldest ones are forgotten above it.
const MAX_TASKS: usize = 64;
/// Longest text shown, in characters; servers put whole command lines there.
const MAX_TEXT_CHARS: usize = 200;
/// Shortest time between two updates while work goes on.
const UPDATE_INTERVAL: Duration = Duration::from_millis(250);
/// Shown when a server says it is not ready without naming a task.
const UNNAMED_WORK: &str = "Loading project";

/// Parameters of `$/progress`. Tokens of partial results carry other values, which are not
/// progress and fail to parse.
#[derive(Deserialize)]
struct ProgressParams {
    token: Value,
    value: Progress,
}

/// One work-done progress report.
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum Progress {
    Begin {
        title: String,
        message: Option<String>,
        percentage: Option<u32>,
    },
    Report {
        message: Option<String>,
        percentage: Option<u32>,
    },
    End {},
}

/// Parameters of rust-analyzer's `experimental/serverStatus`.
#[derive(Deserialize)]
struct ServerStatus {
    #[serde(default)]
    health: String,
    /// Whether no work is left that would change the answers.
    #[serde(default = "quiescent_by_default")]
    quiescent: bool,
    message: Option<String>,
}

/// A status that does not mention work means there is none.
fn quiescent_by_default() -> bool {
    true
}

/// Everything a server currently works on.
#[derive(Debug, Default)]
pub(crate) struct ActivityTracker {
    /// Running tasks by token, oldest first.
    tasks: VecDeque<(String, LanguageServerActivity)>,
    /// The server reported work of its own, whether or not a task names it.
    busy: bool,
    /// The last health problem, so a repeated status is logged once.
    problem: Option<String>,
}

impl ActivityTracker {
    /// Applies the parameters of a `$/progress` notification.
    pub(crate) fn progress(&mut self, params: &RawValue) {
        let Ok(ProgressParams { token, value }) = serde_json::from_str(params.get()) else {
            return;
        };
        let token = token.to_string();
        match value {
            Progress::Begin {
                title,
                message,
                percentage,
            } => {
                self.tasks.retain(|(known, _)| *known != token);
                if self.tasks.len() >= MAX_TASKS {
                    self.tasks.pop_front();
                }
                let activity = LanguageServerActivity {
                    title: shorten(&title),
                    message: message.as_deref().and_then(shorten_message),
                    percentage: percentage.map(|percentage| percentage.min(100)),
                };
                self.tasks.push_back((token, activity));
            }
            Progress::Report {
                message,
                percentage,
            } => {
                if let Some((_, task)) = self.tasks.iter_mut().find(|(known, _)| *known == token) {
                    // Left out means unchanged.
                    if let Some(message) = message {
                        task.message = shorten_message(&message);
                    }
                    if let Some(percentage) = percentage {
                        task.percentage = Some(percentage.min(100));
                    }
                }
            }
            Progress::End {} => self.tasks.retain(|(known, _)| *known != token),
        }
    }

    /// Applies an `experimental/serverStatus` notification; returns a health problem that
    /// was not reported before, for the log.
    pub(crate) fn server_status(&mut self, params: &RawValue) -> Option<String> {
        let status: ServerStatus = serde_json::from_str(params.get()).ok()?;
        self.busy = !status.quiescent;
        let problem = matches!(status.health.as_str(), "warning" | "error").then(|| {
            let message = status.message.unwrap_or_default();
            format!("Server health is {}: {message}", status.health)
        });
        let changed = problem != self.problem;
        self.problem.clone_from(&problem);
        problem.filter(|_| changed)
    }

    /// What to show: the task started last, which is usually what the older ones wait for.
    pub(crate) fn current(&self) -> Option<LanguageServerActivity> {
        self.tasks
            .back()
            .map(|(_, activity)| activity.clone())
            .or_else(|| {
                self.busy.then(|| LanguageServerActivity {
                    title: UNNAMED_WORK.to_string(),
                    message: None,
                    percentage: None,
                })
            })
    }
}

/// Bounds a text for display.
fn shorten(text: &str) -> String {
    let mut characters = text.trim().chars();
    let mut short: String = characters.by_ref().take(MAX_TEXT_CHARS).collect();
    if characters.next().is_some() {
        short.push('…');
    }
    short
}

/// Bounds a message; an empty one says nothing.
fn shorten_message(text: &str) -> Option<String> {
    Some(shorten(text)).filter(|text| !text.is_empty())
}

/// Publishes the current activity at a bounded rate.
///
/// The value is kept without a window too, so one that attaches in the middle of the work
/// sees it at once.
pub(crate) struct ActivityPublisher {
    sender: watch::Sender<Option<LanguageServerActivity>>,
    current: Option<LanguageServerActivity>,
    published_at: Option<Instant>,
}

impl ActivityPublisher {
    /// Starts with a quiet server.
    pub(crate) fn new() -> Self {
        Self {
            sender: watch::Sender::new(None),
            current: None,
            published_at: None,
        }
    }

    /// Follows the published value.
    pub(crate) fn subscribe(&self) -> watch::Receiver<Option<LanguageServerActivity>> {
        self.sender.subscribe()
    }

    /// Whether the published value is behind the current one.
    fn is_behind(&self) -> bool {
        *self.sender.borrow() != self.current
    }

    /// Takes the newest value. [`Self::publish_due`] has to be called afterwards and at
    /// [`Self::deadline`], so the last value is never held back for good.
    pub(crate) fn update(&mut self, activity: Option<LanguageServerActivity>) {
        self.current = activity;
    }

    /// When the current value may be published; `None` when it already is. The end of all
    /// work is due at once, because that is what people wait for.
    pub(crate) fn deadline(&self) -> Option<Instant> {
        self.is_behind().then(|| match self.published_at {
            Some(at) if self.current.is_some() => at + UPDATE_INTERVAL,
            _ => Instant::now(),
        })
    }

    /// Publishes the current value if it is due; returns whether it did.
    pub(crate) fn publish_due(&mut self) -> bool {
        if self
            .deadline()
            .is_none_or(|deadline| deadline > Instant::now())
        {
            return false;
        }
        self.published_at = Some(Instant::now());
        self.sender.send_replace(self.current.clone());
        true
    }

    /// The published value.
    pub(crate) fn published(&self) -> Option<LanguageServerActivity> {
        self.sender.borrow().clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// Encodes notification parameters.
    fn raw(value: Value) -> Box<RawValue> {
        serde_json::value::to_raw_value(&value).unwrap()
    }

    /// Applies one progress report for `token`.
    fn progress(tracker: &mut ActivityTracker, token: Value, value: Value) {
        tracker.progress(&raw(json!({"token": token, "value": value})));
    }

    /// Title and message of what is shown.
    fn shown(tracker: &ActivityTracker) -> Option<(String, Option<String>)> {
        tracker
            .current()
            .map(|activity| (activity.title, activity.message))
    }

    /// Overlapping tasks show the newest one and fall back to the older when it ends.
    #[test]
    fn overlapping_tasks_show_the_most_recently_started() {
        let mut tracker = ActivityTracker::default();
        let begin = |title: &str| json!({"kind": "begin", "title": title, "percentage": 5});
        progress(&mut tracker, json!("index"), begin("Indexing"));
        progress(&mut tracker, json!(1), begin("cargo check"));
        progress(
            &mut tracker,
            json!("index"),
            json!({"kind": "report", "message": "1/2 (serde)"}),
        );
        // A report of the older task does not bring it to the front.
        assert_eq!(shown(&tracker), Some(("cargo check".into(), None)));
        progress(&mut tracker, json!(1), json!({"kind": "end"}));
        let current = tracker.current().unwrap();
        // The older one is still running, with what it reported meanwhile.
        assert_eq!(current.message.as_deref(), Some("1/2 (serde)"));
        // A report without a percentage leaves the last one valid.
        assert_eq!(current.percentage, Some(5));
        // Results streamed under a token are not work to show.
        progress(&mut tracker, json!("partial"), json!([1, 2]));
        progress(&mut tracker, json!("index"), json!({"kind": "end"}));
        assert_eq!(tracker.current(), None);
    }

    /// Being busy without a task is still shown, and health problems are logged once.
    #[test]
    fn server_status_covers_work_without_a_task() {
        let mut tracker = ActivityTracker::default();
        let status = |health: &str, quiescent: bool| {
            raw(json!({"health": health, "quiescent": quiescent, "message": "no sysroot"}))
        };
        assert_eq!(tracker.server_status(&status("ok", false)), None);
        assert_eq!(shown(&tracker), Some((UNNAMED_WORK.into(), None)));
        progress(
            &mut tracker,
            json!(1),
            json!({"kind": "begin", "title": "Building"}),
        );
        // A named task says more.
        assert_eq!(shown(&tracker), Some(("Building".into(), None)));
        progress(&mut tracker, json!(1), json!({"kind": "end"}));
        let problem = tracker.server_status(&status("warning", true));
        assert_eq!(tracker.current(), None);
        // The reason helps to fix the project.
        assert!(problem.is_some_and(|text| text.contains("no sysroot")));
        // rust-analyzer repeats its status often.
        assert_eq!(tracker.server_status(&status("warning", true)), None);
    }

    /// A server cannot grow the tracker or the texts without bound.
    #[test]
    fn tasks_and_texts_are_bounded() {
        let mut tracker = ActivityTracker::default();
        for token in 0..MAX_TASKS + 5 {
            progress(
                &mut tracker,
                json!(token),
                json!({"kind": "begin", "title": "å".repeat(1000), "percentage": 900}),
            );
        }
        assert_eq!(tracker.tasks.len(), MAX_TASKS);
        let current = tracker.current().unwrap();
        // One character more marks that something was cut.
        assert_eq!(current.title.chars().count(), MAX_TEXT_CHARS + 1);
        assert_eq!(current.percentage, Some(100));
    }

    /// Reports are thinned out, but the last value and the end always arrive.
    #[tokio::test(start_paused = true)]
    async fn updates_are_coalesced_without_losing_the_last_one() {
        let mut publisher = ActivityPublisher::new();
        let activity = |percentage| {
            Some(LanguageServerActivity {
                title: "Indexing".into(),
                message: None,
                percentage: Some(percentage),
            })
        };
        let mut published = 0;
        for percentage in 0..=50 {
            publisher.update(activity(percentage));
            published += usize::from(publisher.publish_due());
            tokio::time::advance(Duration::from_millis(10)).await;
        }
        // Half a second of reports is at most the first one and two more.
        assert_eq!(published, 3);
        publisher.update(activity(51));
        let deadline = publisher.deadline().expect("the last value is not out yet");
        assert!(!publisher.publish_due());
        tokio::time::sleep_until(deadline).await;
        // No further report comes, so the deadline has to deliver it.
        assert!(publisher.publish_due());
        assert_eq!(publisher.published(), activity(51));
        assert_eq!(publisher.deadline(), None);

        publisher.update(None);
        // The end does not wait for the interval.
        assert!(publisher.publish_due());
        assert_eq!(publisher.published(), None);
    }
}
