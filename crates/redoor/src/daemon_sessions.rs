//! The sessions a managed agent's daemon leads for its shells and language servers, so that
//! quitting the desktop app can end them together with the daemon.
//!
//! Normally they end by themselves: the kernel hangs a terminal up when the daemon that holds
//! it dies. A program that ignores the hangup survives that, which a server wants (`nohup`)
//! but a quitting app does not.

use std::collections::HashSet;
use std::time::Duration;

use nix::sys::signal::{Signal, kill};
use nix::unistd::{Pid, getsid};
use sysinfo::{ProcessRefreshKind, ProcessStatus, ProcessesToUpdate, System};

/// How long programs may take to end after the hangup, for example to save a shell's history.
const HANGUP_GRACE: Duration = Duration::from_secs(1);
/// How often to look whether they ended.
const POLL_INTERVAL: Duration = Duration::from_millis(50);

/// Session ids, collected while the daemon lives: its children lose their link to it when it
/// dies, while a session keeps its id until its last member is gone.
#[derive(Debug, Default)]
pub(crate) struct DaemonSessions(HashSet<i32>);

impl DaemonSessions {
    /// Adds the sessions that the daemon's own children lead now.
    ///
    /// Only those: a program the daemon opened a file with belongs to the user's desktop, and
    /// one that moved to a session of its own, such as tmux, asked to be left alone.
    pub(crate) async fn collect(&mut self, daemon: Pid) {
        let found = tokio::task::spawn_blocking(move || {
            processes()
                .processes()
                .values()
                .filter(|process| process.parent().and_then(to_pid) == Some(daemon))
                .filter_map(|process| to_pid(process.pid()))
                .filter(|pid| getsid(Some(*pid)) == Ok(*pid))
                .map(Pid::as_raw)
                .collect::<Vec<_>>()
        })
        .await;
        self.0.extend(found.unwrap_or_default());
    }

    /// Waits a moment for the sessions of a daemon that is gone, then kills what is left.
    pub(crate) async fn end(self) {
        let deadline = tokio::time::Instant::now() + HANGUP_GRACE;
        let sessions = std::sync::Arc::new(self.0);
        loop {
            let wanted = sessions.clone();
            let members = tokio::task::spawn_blocking(move || members(&wanted))
                .await
                .unwrap_or_default();
            if members.is_empty() {
                return;
            }
            if tokio::time::Instant::now() >= deadline {
                for pid in members {
                    // A member that just exited is what the signal was meant to achieve.
                    let _ = kill(pid, Signal::SIGKILL);
                }
                return;
            }
            tokio::time::sleep(POLL_INTERVAL).await;
        }
    }
}

/// The living processes of `sessions`. Blocking.
fn members(sessions: &HashSet<i32>) -> Vec<Pid> {
    if sessions.is_empty() {
        return Vec::new();
    }
    processes()
        .processes()
        .values()
        // A zombie only waits to be reaped and cannot be killed.
        .filter(|process| process.status() != ProcessStatus::Zombie)
        .filter_map(|process| to_pid(process.pid()))
        .filter(|pid| getsid(Some(*pid)).is_ok_and(|session| sessions.contains(&session.as_raw())))
        .collect()
}

/// One listing of all processes. Blocking.
fn processes() -> System {
    let mut system = System::new();
    system.refresh_processes_specifics(
        ProcessesToUpdate::All,
        true,
        ProcessRefreshKind::nothing().without_tasks(),
    );
    system
}

/// The process id in the type the signal calls take.
fn to_pid(pid: sysinfo::Pid) -> Option<Pid> {
    i32::try_from(pid.as_u32()).ok().map(Pid::from_raw)
}
