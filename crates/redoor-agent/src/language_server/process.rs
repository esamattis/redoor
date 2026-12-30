//! Starting a language server's process and ending it with everything it started.
//!
//! Servers run helpers: rust-analyzer starts `cargo` and proc-macro servers, partly in
//! process groups of their own, and those outlive their parent. Each server therefore leads
//! its own OS session, whose members can be found even after the server itself is gone.

use nix::{
    sys::{
        signal::{Signal, kill},
        wait::{WaitPidFlag, WaitStatus, waitpid},
    },
    unistd::{Pid, getsid},
};
use redoor_core::process::AGENT_TOKEN_ENV;
use std::collections::{BTreeMap, HashSet};
use std::ffi::OsString;
use std::os::unix::process::ExitStatusExt;
use std::path::Path;
use std::process::{ExitStatus, Stdio};
use std::time::{Duration, Instant};
use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::process::Command;
use tokio::sync::oneshot;

/// Everything a session needs from its server, abstracted from the process so sessions can
/// be tested with a scripted peer.
pub(crate) struct ServerIo {
    pub(crate) stdin: Box<dyn AsyncWrite + Send + Unpin>,
    pub(crate) stdout: Box<dyn AsyncRead + Send + Unpin>,
    pub(crate) stderr: Box<dyn AsyncRead + Send + Unpin>,
    /// How the process ended, for people; sent once.
    pub(crate) exit: oneshot::Receiver<String>,
    /// `None` in tests.
    pub(crate) tree: Option<ProcessTree>,
}

/// Starts `command` in `root` with the login `path` and the extra variables `env`.
pub(crate) fn spawn(
    command: &[String],
    root: &str,
    path: &OsString,
    env: &BTreeMap<String, String>,
) -> std::io::Result<ServerIo> {
    let (program, arguments) = command
        .split_first()
        .ok_or_else(|| std::io::Error::other("the command is empty"))?;
    let mut process = Command::new(program);
    process
        .args(arguments)
        .current_dir(root)
        .env("PATH", path)
        .envs(env)
        // Last, so nothing above can put it back: with the token the process could pass as
        // the server.
        .env_remove(AGENT_TOKEN_ENV)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    new_session(&mut process);
    let mut child = process.spawn()?;
    let missing = || std::io::Error::other("the process has no pipes");
    let stdin = child.stdin.take().ok_or_else(missing)?;
    let stdout = child.stdout.take().ok_or_else(missing)?;
    let stderr = child.stderr.take().ok_or_else(missing)?;
    let leader = child
        .id()
        .and_then(|id| i32::try_from(id).ok())
        .ok_or_else(|| std::io::Error::other("the process has no id"))?;
    let (exited, exit) = oneshot::channel();
    tokio::spawn(async move {
        let _ = exited.send(match child.wait().await {
            Ok(status) => exit_message(status),
            Err(error) => format!("Lost track of the process: {error}"),
        });
    });
    Ok(ServerIo {
        stdin: Box::new(stdin),
        stdout: Box::new(stdout),
        stderr: Box::new(stderr),
        exit,
        tree: Some(ProcessTree { leader }),
    })
}

/// Makes the process lead its own OS session, away from the agent's terminal and signals.
pub(crate) fn new_session(command: &mut Command) {
    // SAFETY: this closure runs after fork and before exec, so it calls only `setsid` and
    // converts its errno without touching locks or shared runtime state.
    unsafe {
        command.pre_exec(|| {
            nix::unistd::setsid()
                .map(|_| ())
                .map_err(std::io::Error::from)
        });
    }
}

/// Describes how a process ended.
fn exit_message(status: ExitStatus) -> String {
    match (status.code(), status.signal()) {
        (Some(code), _) => format!("Exited with code {code}"),
        (None, Some(signal)) => format!("Ended by signal {signal}"),
        (None, None) => "Exited".to_string(),
    }
}

/// A process that leads its own OS session, and everything it started.
#[derive(Debug, Clone, Copy)]
pub(crate) struct ProcessTree {
    leader: i32,
}

impl ProcessTree {
    /// The tree led by `leader`, which was started with [`new_session`].
    pub(crate) fn led_by(leader: i32) -> Self {
        Self { leader }
    }

    /// Process id of the server itself.
    pub(crate) fn leader(self) -> i32 {
        self.leader
    }

    /// Members in a process listing: the session, plus descendants that left it.
    pub(crate) fn members(self, system: &System) -> Vec<sysinfo::Pid> {
        let leader = Pid::from_raw(self.leader);
        let mut members: HashSet<sysinfo::Pid> = system
            .processes()
            .keys()
            .filter(|pid| {
                i32::try_from(pid.as_u32())
                    .is_ok_and(|pid| getsid(Some(Pid::from_raw(pid))) == Ok(leader))
            })
            .copied()
            .collect();
        loop {
            let before = members.len();
            let children: Vec<_> = system
                .processes()
                .iter()
                .filter(|(_, process)| {
                    process
                        .parent()
                        .is_some_and(|parent| members.contains(&parent))
                })
                .map(|(pid, _)| *pid)
                .collect();
            members.extend(children);
            if members.len() == before {
                return members.into_iter().collect();
            }
        }
    }

    /// Collects the killed server so it does not stay a zombie when the agent re-executes: the
    /// new image keeps the process id, and with it the child, but knows nothing to wait for.
    ///
    /// Blocks until the process is gone, at most `limit`, so one stuck in the kernel cannot
    /// hold up a restart. The runtime may win the race to collect it, which is just as good.
    pub(crate) fn reap(self, limit: Duration) {
        let deadline = Instant::now() + limit;
        while let Ok(WaitStatus::StillAlive) =
            waitpid(Pid::from_raw(self.leader), Some(WaitPidFlag::WNOHANG))
        {
            if Instant::now() >= deadline {
                return;
            }
            std::thread::sleep(Duration::from_millis(1));
        }
    }

    /// Signals every member without blocking the runtime.
    pub(crate) async fn signal(self, signal: Signal) {
        let _ = tokio::task::spawn_blocking(move || signal_trees(&[self], signal)).await;
    }
}

/// Signals every member of the trees with one process listing. Blocking.
pub(crate) fn signal_trees(trees: &[ProcessTree], signal: Signal) {
    let mut system = System::new();
    system.refresh_processes_specifics(
        ProcessesToUpdate::All,
        true,
        ProcessRefreshKind::nothing().without_tasks(),
    );
    for pid in trees.iter().flat_map(|tree| tree.members(&system)) {
        if let Ok(pid) = i32::try_from(pid.as_u32()) {
            // A member that just exited is what the signal was meant to achieve.
            let _ = kill(Pid::from_raw(pid), signal);
        }
    }
}

/// Finds `name` in the absolute directories of `path`.
///
/// Relative entries are skipped: they would be looked up in the project, whose files must
/// never decide what is executed.
pub(crate) async fn find_in_path(name: &str, path: &OsString) -> Option<std::path::PathBuf> {
    for directory in std::env::split_paths(path).filter(|directory| directory.is_absolute()) {
        let candidate = directory.join(name);
        if is_executable(&candidate).await {
            return Some(candidate);
        }
    }
    None
}

/// Whether `path` is a file somebody may execute.
pub(crate) async fn is_executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    tokio::fs::metadata(path)
        .await
        .is_ok_and(|metadata| metadata.is_file() && metadata.permissions().mode() & 0o111 != 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncBufReadExt, BufReader};

    /// Stopping reaches helpers in their own process group, after the server itself exited.
    #[tokio::test]
    async fn signal_reaches_the_whole_session() {
        // `set -m` puts the background job into a process group of its own, as
        // rust-analyzer does with cargo.
        let script = "set -m; sleep 300 & echo $!; exit 3";
        let command = ["sh", "-c", script].map(String::from);
        let path = std::env::var_os("PATH").unwrap();
        let server = spawn(&command, "/", &path, &BTreeMap::new()).unwrap();
        let mut line = String::new();
        BufReader::new(server.stdout)
            .read_line(&mut line)
            .await
            .unwrap();
        let helper = Pid::from_raw(line.trim().parse().unwrap());
        // The exit code is what the user is shown for a crash.
        assert_eq!(server.exit.await.unwrap(), "Exited with code 3");
        // The helper outlives its parent, which is why the session is searched.
        assert!(kill(helper, None).is_ok());

        server.tree.unwrap().signal(Signal::SIGKILL).await;
        tokio::time::timeout(Duration::from_secs(10), async {
            while getsid(Some(helper)).is_ok() && !is_zombie(helper).await {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("the helper must be killed with the server");
    }

    /// Whether a killed process only waits to be reaped, for hosts whose init is slow to.
    async fn is_zombie(pid: Pid) -> bool {
        tokio::fs::read_to_string(format!("/proc/{pid}/stat"))
            .await
            .is_ok_and(|stat| stat.contains(") Z "))
    }

    /// The project's own directory never supplies the program.
    #[tokio::test]
    async fn relative_path_entries_are_skipped() {
        // `sh` exists in both, but only the absolute entry may be used.
        let found = find_in_path("sh", &OsString::from(".:bin:/bin")).await;
        assert_eq!(found, Some("/bin/sh".into()));
        assert_eq!(find_in_path("sh", &OsString::from("bin::.")).await, None);
    }
}
