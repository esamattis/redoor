//! Finds the language server that fits a file, without running anything of its project.
//!
//! Opening a file must be safe in any repository, so everything here is learned by reading
//! files. The one program that runs is the user's own login shell, once and in the home
//! directory, to read the `PATH` a terminal would have: agents started by a service manager
//! or over SSH get a minimal one that lacks tools such as rustup's.

use super::process::{ProcessTree, find_in_path, is_executable, new_session};
use crate::commands::git::worktree_list;
use nix::sys::signal::Signal;
use redoor_core::log;
use redoor_protocol::{
    api::language_servers::{LanguageServerCandidate, LanguageServerKind},
    wire::log::Level,
};
use serde::Deserialize;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::sync::Mutex;
use tokio::time::Instant;

/// Extensions `tsc --lsp` serves.
const TYPESCRIPT_EXTENSIONS: [&str; 8] = ["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"];
/// First TypeScript release with a built-in language server.
const FIRST_TYPESCRIPT_WITH_SERVER: u32 = 7;
/// Arguments that make `tsc` a language server.
const TYPESCRIPT_ARGUMENTS: [&str; 2] = ["--lsp", "--stdio"];
/// Largest manifest that is read; real ones are far smaller.
const MAX_MANIFEST_BYTES: u64 = 1024 * 1024;
/// How long the login shell may take. Profiles can be slow, but discovery waits for it.
const LOGIN_SHELL_TIMEOUT: Duration = Duration::from_secs(5);
/// Surrounds the `PATH` in the login shell's output, because profiles print greetings.
const PATH_MARKER: &str = "__REDOOR_PATH__";

/// How long the agent's own `PATH` is used after the login shell did not tell its one. Long
/// enough that a slow profile does not delay every opened file, short enough that a passing
/// problem does not last.
const LOGIN_SHELL_RETRY_DELAY: Duration = Duration::from_secs(60);
/// Most output of the login shell that is searched for its `PATH`.
const MAX_LOGIN_OUTPUT_BYTES: usize = 1024 * 1024;

/// The `PATH` of the user's login shell, read once per agent process unless that fails.
#[derive(Clone, Default)]
pub(crate) struct LoginPath(Arc<Mutex<LoginPathState>>);

/// What is known about the login shell's `PATH`.
#[derive(Default)]
enum LoginPathState {
    #[default]
    Unknown,
    Known(OsString),
    /// The shell did not tell; it is asked again after the given time.
    Failed(Instant),
}

impl LoginPath {
    /// A fixed `PATH`, so tests do not depend on the user's shell.
    #[cfg(test)]
    pub(crate) fn fixed(path: impl Into<OsString>) -> Self {
        Self(Arc::new(Mutex::new(LoginPathState::Known(path.into()))))
    }

    /// The login shell's `PATH`, or the agent's own when the shell does not tell.
    pub(crate) async fn get(&self) -> OsString {
        let shell = std::env::var_os("SHELL").unwrap_or_else(|| OsString::from("sh"));
        self.get_or_read(|| read_login_path(shell))
            .await
            .or_else(|| std::env::var_os("PATH"))
            .unwrap_or_default()
    }

    /// The known `PATH`, or the result of `read` unless that failed recently. Callers that
    /// come meanwhile wait for the same attempt.
    async fn get_or_read<F>(&self, read: impl FnOnce() -> F) -> Option<OsString>
    where
        F: Future<Output = Option<OsString>>,
    {
        let mut state = self.0.lock().await;
        match &*state {
            LoginPathState::Known(path) => return Some(path.clone()),
            LoginPathState::Failed(retry_at) if Instant::now() < *retry_at => return None,
            LoginPathState::Failed(_) | LoginPathState::Unknown => {}
        }
        let path = read().await;
        *state = match &path {
            Some(path) => LoginPathState::Known(path.clone()),
            None => {
                log!(
                    Level::Warning,
                    "The login shell did not report its PATH; language servers use the agent's for now"
                );
                LoginPathState::Failed(Instant::now() + LOGIN_SHELL_RETRY_DELAY)
            }
        };
        path
    }
}

/// Runs the login shell to read its `PATH`.
///
/// Interactive like a terminal's shell, because version managers are often set up in
/// `.bashrc` or `.zshrc`. `sh` prints the value, so the user's shell needs no particular
/// syntax.
async fn read_login_path(shell: OsString) -> Option<OsString> {
    let script = format!(r#"sh -c 'printf %s "{PATH_MARKER}${{PATH}}{PATH_MARKER}"'"#);
    let mut command = tokio::process::Command::new(shell);
    command
        .args(["-l", "-i", "-c", &script])
        .current_dir(redoor_core::paths::home().ok()?)
        .env("TERM", "dumb")
        .env_remove(redoor_core::process::AGENT_TOKEN_ENV)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    new_session(&mut command);
    let mut child = command.spawn().ok()?;
    let tree = ProcessTree::led_by(i32::try_from(child.id()?).ok()?);
    let stdout = child.stdout.take()?;
    let path = tokio::time::timeout(LOGIN_SHELL_TIMEOUT, read_marked_path(stdout))
        .await
        .ok()
        .flatten();
    if path.is_none() {
        // A profile that waits for something must not keep its processes around. After an
        // answer they are left alone, since a profile may start agents that are meant to stay.
        tree.signal(Signal::SIGKILL).await;
    }
    path
}

/// Reads the shell's output up to the closing marker, not to its end, which never comes when
/// the profile leaves a background process with the pipe open.
async fn read_marked_path(mut output: impl AsyncRead + Unpin) -> Option<OsString> {
    let mut text = Vec::new();
    let mut buffer = [0; 4096];
    while text.len() < MAX_LOGIN_OUTPUT_BYTES {
        let count = output.read(&mut buffer).await.ok()?;
        if count == 0 {
            return None;
        }
        text.extend_from_slice(&buffer[..count]);
        if let Some(path) = marked_path(&String::from_utf8_lossy(&text)) {
            return Some(path);
        }
    }
    None
}

/// Takes the marked `PATH` out of everything the shell printed.
fn marked_path(output: &str) -> Option<OsString> {
    let (_, rest) = output.split_once(PATH_MARKER)?;
    let (path, _) = rest.split_once(PATH_MARKER)?;
    (!path.is_empty()).then(|| OsString::from(path))
}

/// Whether `path` is a file `tsc` serves.
pub(crate) fn is_typescript(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| TYPESCRIPT_EXTENSIONS.contains(&extension))
}

/// The server that would serve a project, as found by reading files.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Installation {
    /// The program, or why there is none.
    pub(crate) program: Result<PathBuf, String>,
    pub(crate) version: Option<String>,
}

/// Finds the server for the file at `path`; `None` when its language is not supported or it
/// is not inside a project.
pub(crate) async fn discover(
    path: &Path,
    login_path: &LoginPath,
) -> Option<LanguageServerCandidate> {
    let (kind, root) = if is_typescript(path) {
        (LanguageServerKind::Typescript, typescript_root(path).await?)
    } else if path.extension().is_some_and(|extension| extension == "rs") {
        (LanguageServerKind::RustAnalyzer, cargo_root(path).await?)
    } else {
        return None;
    };
    let project_root = root.to_str()?.to_string();
    let Installation { program, version } = installation(kind, &root, login_path).await;
    let (executable, problem) = match program {
        Ok(program) => (Some(program.to_string_lossy().into_owned()), None),
        Err(problem) => (None, Some(problem)),
    };
    Some(LanguageServerCandidate {
        kind,
        config_root: config_root(&project_root).await,
        project_root,
        executable,
        version,
        problem,
    })
}

/// Finds the installed server of `kind` for the project in `root`.
pub(crate) async fn installation(
    kind: LanguageServerKind,
    root: &Path,
    login_path: &LoginPath,
) -> Installation {
    match kind {
        LanguageServerKind::Typescript => typescript_installation(root).await,
        LanguageServerKind::RustAnalyzer => Installation {
            program: rust_analyzer(login_path)
                .await
                .ok_or_else(|| "rust-analyzer was not found in PATH or ~/.cargo/bin".to_string()),
            // It could only be read by running it.
            version: None,
        },
    }
}

/// Arguments that make the discovered program of `kind` a language server.
pub(crate) fn arguments(kind: LanguageServerKind) -> &'static [&'static str] {
    match kind {
        LanguageServerKind::Typescript => &TYPESCRIPT_ARGUMENTS,
        LanguageServerKind::RustAnalyzer => &[],
    }
}

/// Where the settings of the project in `root` are keyed, so every worktree of a repository
/// shares them, also when it is reached through a link.
pub(crate) async fn config_root(root: &str) -> String {
    worktree_list::path_in_main_worktree(root.to_string())
        .await
        .unwrap_or_else(|| root.to_string())
}

/// Nearest ancestor of `path` with TypeScript installed.
async fn typescript_root(path: &Path) -> Option<PathBuf> {
    for directory in path.ancestors().skip(1) {
        if is_file(&directory.join("node_modules/typescript/package.json")).await {
            return Some(directory.to_path_buf());
        }
    }
    None
}

/// The package a `.rs` file belongs to, or the workspace around it, since rust-analyzer
/// wants to load the whole workspace once.
async fn cargo_root(path: &Path) -> Option<PathBuf> {
    let mut package = None;
    for directory in path.ancestors().skip(1) {
        let Some(manifest) = read_manifest(&directory.join("Cargo.toml")).await else {
            continue;
        };
        if declares_workspace(&manifest) {
            return Some(directory.to_path_buf());
        }
        package.get_or_insert_with(|| directory.to_path_buf());
    }
    package
}

/// Whether a `Cargo.toml` has a `[workspace]` table, in any of its spellings.
fn declares_workspace(manifest: &str) -> bool {
    manifest.lines().any(|line| {
        line.trim_start()
            .strip_prefix('[')
            .map(str::trim_start)
            .and_then(|table| table.strip_prefix("workspace"))
            .is_some_and(|rest| rest.trim_start().starts_with([']', '.']))
    })
}

/// Finds the server of the project's own TypeScript, preferring the platform's native
/// binary so no Node.js is needed.
async fn typescript_installation(root: &Path) -> Installation {
    /// The part of a `package.json` read here.
    #[derive(Deserialize)]
    struct Package {
        version: String,
    }
    let failed = |version, problem: String| Installation {
        program: Err(problem),
        version,
    };
    let package = root.join("node_modules/typescript");
    let version = read_manifest(&package.join("package.json"))
        .await
        .and_then(|manifest| serde_json::from_str::<Package>(&manifest).ok())
        .map(|package| package.version);
    let Some(version) = version else {
        return failed(None, "TypeScript is not installed in this project".into());
    };
    let major = version
        .split('.')
        .next()
        .and_then(|major| major.parse::<u32>().ok());
    if major.is_none_or(|major| major < FIRST_TYPESCRIPT_WITH_SERVER) {
        let problem = format!(
            "TypeScript {version} has no built-in language server; version {FIRST_TYPESCRIPT_WITH_SERVER} or later is needed"
        );
        return failed(Some(version), problem);
    }
    if let Some(program) = native_typescript(&package).await {
        return Installation {
            program: Ok(program),
            version: Some(version),
        };
    }
    let script = root.join("node_modules/.bin/tsc");
    if is_executable(&script).await {
        return Installation {
            program: Ok(script),
            version: Some(version),
        };
    }
    failed(
        Some(version),
        "The installed TypeScript package has no tsc program for this device".into(),
    )
}

/// Finds the native `tsc` the package would start, by Node's own lookup: the platform
/// package in the `node_modules` of any directory above the package's real location, which
/// covers npm, Yarn and pnpm layouts.
async fn native_typescript(package: &Path) -> Option<PathBuf> {
    let real = tokio::fs::canonicalize(package).await.ok()?;
    let os = match std::env::consts::OS {
        "macos" => "darwin",
        // No Android build is published, but the static Linux one runs in Termux.
        "android" => "linux",
        os => os,
    };
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        arch => arch,
    };
    let program = format!("node_modules/@typescript/typescript-{os}-{arch}/lib/tsc");
    for directory in real.ancestors() {
        let candidate = directory.join(&program);
        if is_executable(&candidate).await {
            return Some(candidate);
        }
    }
    None
}

/// Finds rust-analyzer in the login `PATH`, then where rustup puts it.
async fn rust_analyzer(login_path: &LoginPath) -> Option<PathBuf> {
    const NAME: &str = "rust-analyzer";
    if let Some(program) = find_in_path(NAME, &login_path.get().await).await {
        return Some(program);
    }
    let program = redoor_core::paths::home()
        .ok()?
        .join(".cargo/bin")
        .join(NAME);
    is_executable(&program).await.then_some(program)
}

/// Whether `path` is a regular file, following links.
async fn is_file(path: &Path) -> bool {
    tokio::fs::metadata(path)
        .await
        .is_ok_and(|metadata| metadata.is_file())
}

/// Reads a manifest of sensible size.
async fn read_manifest(path: &Path) -> Option<String> {
    let metadata = tokio::fs::metadata(path).await.ok()?;
    if !metadata.is_file() || metadata.len() > MAX_MANIFEST_BYTES {
        return None;
    }
    tokio::fs::read_to_string(path).await.ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use redoor_core::test_support::{TempDir, git_command};
    use std::os::unix::fs::PermissionsExt;

    /// Writes a file and its directories.
    fn write(path: &Path, content: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, content).unwrap();
    }

    /// Writes a program that would leave `marker` behind if anything ran it.
    fn write_program(path: &Path, marker: &Path) {
        write(path, &format!("#!/bin/sh\ntouch '{}'\n", marker.display()));
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    /// The canonical path of a fixture, as projects report it.
    fn fixture() -> (TempDir, PathBuf) {
        let directory = TempDir::create();
        let root = directory.path().canonicalize().unwrap();
        (directory, root)
    }

    /// Discovers without a login shell; `path` is what it would report.
    async fn find(file: &Path, path: &Path) -> Option<LanguageServerCandidate> {
        discover(file, &LoginPath::fixed(path)).await
    }

    /// Name of the platform package for this test host.
    fn platform_package() -> String {
        let os = if cfg!(target_os = "macos") {
            "darwin"
        } else {
            std::env::consts::OS
        };
        let arch = if cfg!(target_arch = "aarch64") {
            "arm64"
        } else {
            "x64"
        };
        format!("typescript-{os}-{arch}")
    }

    /// A pnpm-style TypeScript install is found from a nested file, native binary first, and
    /// neither it nor the script nor a program named like the server is executed.
    #[tokio::test]
    async fn finds_typescript_without_running_anything() {
        let (_directory, root) = fixture();
        let marker = root.join("was-executed");
        let store = root.join("node_modules/.pnpm/typescript@7.1.0/node_modules");
        write(
            &store.join("typescript/package.json"),
            r#"{"version": "7.1.0-beta"}"#,
        );
        let native = store
            .join("@typescript")
            .join(platform_package())
            .join("lib/tsc");
        write_program(&native, &marker);
        std::os::unix::fs::symlink(
            store.join("typescript"),
            root.join("node_modules/typescript"),
        )
        .unwrap();
        let script = root.join("node_modules/.bin/tsc");
        write_program(&script, &marker);
        write_program(&root.join("bin/tsc"), &marker);
        // A nested package without its own TypeScript uses the one above it.
        write(&root.join("packages/app/package.json"), "{}");
        let file = root.join("packages/app/src/main.tsx");

        let candidate = find(&file, &root.join("bin")).await.unwrap();
        assert_eq!(candidate.kind, LanguageServerKind::Typescript);
        assert_eq!(candidate.project_root, root.to_str().unwrap());
        // The native binary needs no Node.js on PATH.
        assert_eq!(candidate.executable.as_deref(), native.to_str());
        assert_eq!(candidate.version.as_deref(), Some("7.1.0-beta"));

        std::fs::remove_file(&native).unwrap();
        let candidate = find(&file, &root.join("bin")).await.unwrap();
        // Without a platform package the script still works where Node.js exists.
        assert_eq!(candidate.executable.as_deref(), script.to_str());
        // Opening a file of an untrusted repository must be harmless.
        assert!(!marker.exists());
    }

    /// Older TypeScript is recognized and explained instead of being offered.
    #[tokio::test]
    async fn typescript_before_seven_is_a_problem() {
        let (_directory, root) = fixture();
        write(
            &root.join("node_modules/typescript/package.json"),
            r#"{"version": "5.9.3"}"#,
        );
        write_program(&root.join("node_modules/.bin/tsc"), &root.join("marker"));
        let candidate = find(&root.join("a.js"), &root).await.unwrap();
        // Its tsc has no --lsp option, so starting it could only fail.
        assert_eq!(candidate.executable, None);
        assert_eq!(candidate.version.as_deref(), Some("5.9.3"));
        assert!(candidate.problem.unwrap().contains("5.9.3"));
        // Without any TypeScript there is no project to serve.
        let (_other, other) = fixture();
        assert_eq!(find(&other.join("a.ts"), &other).await, None);
    }

    /// A workspace member is served by its workspace, a lone package by itself.
    #[tokio::test]
    async fn rust_root_is_the_enclosing_workspace() {
        let (_directory, root) = fixture();
        let marker = root.join("was-executed");
        write(&root.join("Cargo.toml"), "[workspace]\nmembers = [\"a\"]\n");
        write(&root.join("a/Cargo.toml"), "[package]\nname = \"a\"\n");
        let bin = root.join("bin");
        write_program(&bin.join("rust-analyzer"), &marker);
        let candidate = find(&root.join("a/src/lib.rs"), &bin).await.unwrap();
        // One server for all members, instead of one per crate.
        assert_eq!(candidate.project_root, root.to_str().unwrap());
        assert_eq!(
            candidate.executable.as_deref(),
            bin.join("rust-analyzer").to_str()
        );
        // The version stays unknown because only running it would tell.
        assert_eq!(candidate.version, None);
        assert!(!marker.exists());

        std::fs::write(root.join("Cargo.toml"), "[package]\nname = \"x\"\n").unwrap();
        let candidate = find(&root.join("a/src/lib.rs"), &bin).await.unwrap();
        // Without a workspace the nearest package is the project.
        assert_eq!(candidate.project_root, root.join("a").to_str().unwrap());
        // Languages without a supported server are left alone.
        assert_eq!(find(&root.join("a/build.py"), &bin).await, None);
    }

    /// Linked worktrees share the settings of the main one.
    #[tokio::test]
    async fn linked_worktree_maps_to_the_main_worktree() {
        let (_directory, root) = fixture();
        let main = root.join("main");
        let linked = root.join("linked");
        write(&main.join("sub/Cargo.toml"), "[package]\nname = \"a\"\n");
        for arguments in [
            vec!["init", "-q"],
            vec!["add", "."],
            vec!["commit", "-q", "-m", "x"],
            vec!["worktree", "add", "-q", "../linked"],
        ] {
            let status = git_command()
                .args(["-c", "user.name=t", "-c", "user.email=t@example.invalid"])
                .args(&arguments)
                .current_dir(&main)
                .status()
                .unwrap();
            assert!(status.success(), "git {arguments:?} failed");
        }
        let expected = main.join("sub");
        let link = root.join("link");
        std::os::unix::fs::symlink(&main, &link).unwrap();
        for worktree in [&main, &linked, &link] {
            let candidate = find(&worktree.join("sub/src/lib.rs"), &root).await.unwrap();
            // The server runs on the files of the checkout that is open.
            assert_eq!(
                candidate.project_root,
                worktree.join("sub").to_str().unwrap()
            );
            // The user configures the project once.
            assert_eq!(candidate.config_root, expected.to_str().unwrap());
        }
    }

    /// Workspace tables are recognized in every form Cargo accepts, and nothing else is.
    #[test]
    fn workspace_tables_are_recognized() {
        for manifest in [
            "[workspace]",
            " [ workspace ] # x",
            "[workspace.dependencies]",
        ] {
            assert!(declares_workspace(manifest), "{manifest}");
        }
        for manifest in [
            "[package]\nworkspace = \"..\"",
            "# [workspace]",
            "[workspaces]",
        ] {
            assert!(!declares_workspace(manifest), "{manifest}");
        }
    }

    /// A profile that starts a background process with the pipe open does not cost a timeout.
    #[tokio::test]
    async fn background_process_does_not_delay_the_login_path() {
        let (_directory, root) = fixture();
        let shell = root.join("shell");
        let pid_file = root.join("pid");
        write(
            &shell,
            &format!(
                "#!/bin/sh\nsleep 300 &\necho $! > '{}'\nexec sh -c \"$4\"\n",
                pid_file.display()
            ),
        );
        std::fs::set_permissions(&shell, std::fs::Permissions::from_mode(0o755)).unwrap();
        // The timeout would answer `None`, so an answer proves that the end was not awaited.
        assert!(read_login_path(shell.into()).await.is_some());
        let pid = std::fs::read_to_string(pid_file).unwrap();
        let background = nix::unistd::Pid::from_raw(pid.trim().parse().unwrap());
        // Something the user's profile starts on purpose, such as an ssh-agent, survives.
        assert!(nix::sys::signal::kill(background, Signal::SIGKILL).is_ok());
    }

    /// A failure is retried after a while, and a success is kept.
    #[tokio::test(start_paused = true)]
    async fn failed_login_path_is_retried_after_a_delay() {
        let path = LoginPath::default();
        assert_eq!(path.get_or_read(|| async { None }).await, None);
        let answer = || async { Some(OsString::from("/found")) };
        // A profile that takes the whole timeout must not do so for every opened file.
        assert_eq!(path.get_or_read(answer).await, None);
        tokio::time::advance(LOGIN_SHELL_RETRY_DELAY).await;
        assert_eq!(path.get_or_read(answer).await, Some("/found".into()));
        // From now on the shell is not asked again.
        assert_eq!(
            path.get_or_read(|| async { None }).await,
            Some("/found".into())
        );
    }

    /// Greetings of a profile around the value do not matter.
    #[test]
    fn path_is_taken_from_between_the_markers() {
        let output = format!("Welcome!\n{PATH_MARKER}/a:/b{PATH_MARKER}\nbye");
        assert_eq!(marked_path(&output), Some(OsString::from("/a:/b")));
        // A shell that printed something else leaves the agent's own PATH in use.
        assert_eq!(marked_path("Welcome!"), None);
    }
}
