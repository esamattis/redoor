//! Memory and CPU use of a language server with everything it started.

use super::process::ProcessTree;
use redoor_protocol::api::language_servers::LanguageServerUsage;
use std::collections::HashMap;
use std::time::{Duration, Instant};
use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System};

/// Shortest time a CPU percentage is computed over. Several windows may list servers at
/// once, and the clock ticks of `/proc` are too coarse for the moments between them.
const MIN_SAMPLE_INTERVAL: Duration = Duration::from_millis(500);

/// CPU time of every member at one moment.
struct CpuSample {
    at: Instant,
    /// Milliseconds by process id and start time, so a reused id is not mistaken for the
    /// process that had it before.
    processes: HashMap<(u32, u64), u64>,
}

/// Measures one server, remembering the previous sample to turn CPU time into a rate.
#[derive(Default)]
pub(crate) struct UsageSampler {
    previous: Option<CpuSample>,
    cpu_percent: Option<f64>,
}

/// Lists every process with what the samplers read. Blocking.
pub(crate) fn list_processes() -> System {
    let mut system = System::new();
    system.refresh_processes_specifics(
        ProcessesToUpdate::All,
        true,
        ProcessRefreshKind::nothing()
            .with_cpu()
            .with_memory()
            .without_tasks(),
    );
    system
}

impl UsageSampler {
    /// Measures `tree` in a listing taken now; `None` when nothing of it is visible.
    pub(crate) fn sample(
        &mut self,
        system: &System,
        tree: ProcessTree,
    ) -> Option<LanguageServerUsage> {
        let members: Vec<_> = tree
            .members(system)
            .into_iter()
            .filter_map(|pid| system.process(pid))
            .collect();
        if members.is_empty() {
            return None;
        }
        self.update_cpu(
            Instant::now(),
            members
                .iter()
                .map(|process| {
                    (
                        (process.pid().as_u32(), process.start_time()),
                        process.accumulated_cpu_time(),
                    )
                })
                .collect(),
        );
        Some(LanguageServerUsage {
            memory_bytes: members.iter().map(|process| process.memory()).sum(),
            cpu_percent: self.cpu_percent,
            process_count: u32::try_from(members.len()).unwrap_or(u32::MAX),
        })
    }

    /// Computes the rate since the previous sample, keeping it while that is too recent.
    fn update_cpu(&mut self, now: Instant, processes: HashMap<(u32, u64), u64>) {
        if let Some(previous) = &self.previous {
            let elapsed = now.saturating_duration_since(previous.at);
            if elapsed < MIN_SAMPLE_INTERVAL {
                return;
            }
            // A process unknown to the previous sample started since, so all its time counts.
            // What an exited one used since then is lost, which only makes the rate too low.
            let used: u64 = processes
                .iter()
                .map(|(process, time)| {
                    time.saturating_sub(previous.processes.get(process).copied().unwrap_or(0))
                })
                .sum();
            self.cpu_percent = Some(used as f64 / 10.0 / elapsed.as_secs_f64());
        }
        self.previous = Some(CpuSample { at: now, processes });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The rate covers new children, ignores reused ids and holds between close samples.
    #[test]
    fn cpu_is_the_rate_between_samples() {
        let mut sampler = UsageSampler::default();
        let start = Instant::now();
        sampler.update_cpu(start, HashMap::from([((1, 10), 5_000)]));
        // One sample says nothing about the current load.
        assert_eq!(sampler.cpu_percent, None);
        let second = start + Duration::from_secs(1);
        sampler.update_cpu(second, HashMap::from([((1, 10), 6_000), ((2, 11), 500)]));
        // One busy core plus a new child at half a core.
        assert_eq!(sampler.cpu_percent, Some(150.0));
        sampler.update_cpu(second + Duration::from_millis(10), HashMap::new());
        // Another window listing right after must not see a rate over 10 ms.
        assert_eq!(sampler.cpu_percent, Some(150.0));
        sampler.update_cpu(
            second + Duration::from_secs(2),
            HashMap::from([((1, 99), 200)]),
        );
        // The id was reused by a younger process, whose own time is all that counts.
        assert_eq!(sampler.cpu_percent, Some(10.0));
    }

    /// A real process shows up with its child.
    #[tokio::test]
    async fn samples_the_tree_of_a_real_process() {
        let command = ["sh", "-c", "sleep 300 & wait"].map(String::from);
        let path = std::env::var_os("PATH").unwrap();
        let server =
            super::super::process::spawn(&command, "/", &path, &Default::default()).unwrap();
        let tree = server.tree.unwrap();
        let usage = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let usage = UsageSampler::default().sample(&list_processes(), tree);
                if let Some(usage) = usage.filter(|usage| usage.process_count == 2) {
                    return usage;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("the shell and its child are counted");
        tree.signal(nix::sys::signal::Signal::SIGKILL).await;
        // Every running process has some resident memory.
        assert!(usage.memory_bytes > 0);
    }
}
