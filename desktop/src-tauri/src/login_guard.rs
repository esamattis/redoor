//! Notices when signing in does not help, so a page and the shell cannot send each other in
//! circles between `/login` and the app.

use std::{
    collections::HashMap,
    time::{Duration, Instant},
};

/// Sign-ins of one window allowed within [`WINDOW`]; a server restart needs one or two.
const LIMIT: usize = 4;

/// Covers several rounds of a loop: the page itself asks at most once per 10 seconds.
const WINDOW: Duration = Duration::from_secs(60);

/// Recent sign-ins by window label.
#[derive(Debug, Default)]
pub struct LoginGuard {
    /// Times within [`WINDOW`], oldest first.
    recent: HashMap<String, Vec<Instant>>,
}

impl LoginGuard {
    /// Records a sign-in and answers whether it may go ahead.
    pub fn allow(&mut self, window: &str, now: Instant) -> bool {
        let times = self.recent.entry(window.to_owned()).or_default();
        times.retain(|time| now.duration_since(*time) < WINDOW);
        times.push(now);
        times.len() <= LIMIT
    }

    /// Forgets a window that closed or whose user asked to try again.
    pub fn forget(&mut self, window: &str) {
        self.recent.remove(window);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stops_loops_but_not_occasional_sign_ins() {
        let mut guard = LoginGuard::default();
        let mut now = Instant::now();
        // The page waits this long between its sign-ins, so slower loops do not exist.
        let round = Duration::from_secs(10);
        for _ in 0..LIMIT {
            // A few in a row happen when the server restarts under an open page.
            assert!(guard.allow("main", now));
            now += round;
        }
        // One more means the sessions do not stick.
        assert!(!guard.allow("main", now));
        // Another window is not part of that loop.
        assert!(guard.allow("window-2", now));
        // Much later sign-ins are unrelated to it.
        now += WINDOW;
        assert!(guard.allow("main", now));

        for _ in 0..LIMIT {
            guard.allow("main", now);
        }
        guard.forget("main");
        // Retry must get a real second chance.
        assert!(guard.allow("main", now));
    }
}
