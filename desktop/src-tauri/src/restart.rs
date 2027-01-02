//! Decides whether a sidecar that ended is started again.

use std::{
    collections::VecDeque,
    time::{Duration, Instant},
};

/// Exit code of a server that was asked to restart; its terminals keep running meanwhile.
const RESTART_EXIT_CODE: i32 = 75;

/// Crashes within [`CRASH_WINDOW`] after which the user is asked instead.
const CRASH_LIMIT: usize = 3;

/// Old crashes say nothing about whether another start will work.
const CRASH_WINDOW: Duration = Duration::from_secs(60);

/// What to do after the sidecar ended.
#[derive(Debug, PartialEq, Eq)]
pub enum AfterExit {
    /// Start it again after the delay.
    Restart(Duration),
    /// Show the error page and wait for Retry.
    GiveUp,
}

/// Remembers how the sidecar has behaved since the app started or the user pressed Retry.
#[derive(Debug, Default)]
pub struct RestartPolicy {
    /// A server that never got ready fails for a lasting reason, such as a directory in use.
    was_ready: bool,
    /// Times of the recent crashes, oldest first.
    crashes: VecDeque<Instant>,
}

impl RestartPolicy {
    /// Records that the server accepted connections.
    pub fn ready(&mut self) {
        self.was_ready = true;
    }

    /// Decides after an exit with `code`, which is `None` when a signal ended the process.
    pub fn after_exit(&mut self, code: Option<i32>, now: Instant) -> AfterExit {
        if !self.was_ready {
            return AfterExit::GiveUp;
        }
        if code == Some(RESTART_EXIT_CODE) {
            return AfterExit::Restart(Duration::ZERO);
        }
        self.crashes
            .retain(|time| now.duration_since(*time) < CRASH_WINDOW);
        self.crashes.push_back(now);
        match u32::try_from(self.crashes.len()) {
            Ok(crashes) if self.crashes.len() <= CRASH_LIMIT => {
                AfterExit::Restart(Duration::from_millis(250) * crashes)
            }
            _ => AfterExit::GiveUp,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_failed_first_start_is_shown_at_once() {
        // Repeating it would only delay the message, e.g. that another server runs.
        for code in [Some(1), Some(RESTART_EXIT_CODE), None] {
            assert_eq!(
                RestartPolicy::default().after_exit(code, Instant::now()),
                AfterExit::GiveUp
            );
        }
    }

    #[test]
    fn requested_restarts_are_unlimited() {
        let mut policy = RestartPolicy::default();
        policy.ready();
        for _ in 0..20 {
            // The user asked for each of these, so they are not failures.
            assert_eq!(
                policy.after_exit(Some(RESTART_EXIT_CODE), Instant::now()),
                AfterExit::Restart(Duration::ZERO)
            );
        }
    }

    #[test]
    fn repeated_crashes_give_up_until_they_are_old() {
        let mut policy = RestartPolicy::default();
        policy.ready();
        let start = Instant::now();
        for _ in 0..CRASH_LIMIT {
            // A single crash should be invisible apart from a short reconnect.
            assert!(matches!(
                policy.after_exit(None, start),
                AfterExit::Restart(_)
            ));
        }
        // A server that keeps crashing needs the user.
        assert_eq!(policy.after_exit(None, start), AfterExit::GiveUp);
        // A crash long after that is a new problem.
        assert!(matches!(
            policy.after_exit(Some(1), start + CRASH_WINDOW),
            AfterExit::Restart(_)
        ));
    }
}
