//! Finds the language servers that fit a file, without running anything of its project.
//!
//! Opening a file must be safe in any repository, so everything here is learned by reading
//! files. The one program that runs is the user's own login shell, once and in the home
//! directory, to read the `PATH` a terminal would have: agents started by a service manager
//! or over SSH get a minimal one that lacks tools such as rustup's.

use super::process::{ProcessTree, find_in_path, is_executable, new_session};
use nix::sys::signal::Signal;
use redoor_core::log;
use redoor_protocol::{
    api::language_servers::{
        DiscoverLanguageServerResponse, LanguageServerCandidate, LanguageServerDiscoverySpec,
    },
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

/// Built-in config id for TypeScript 7+'s `tsc --lsp`.
pub(crate) const TYPESCRIPT_CONFIG_ID: &str = "typescript";
/// Built-in config id for `rust-analyzer`.
pub(crate) const RUST_ANALYZER_CONFIG_ID: &str = "rust_analyzer";
/// Portable default command program for TypeScript.
const DEFAULT_TYPESCRIPT_PROGRAM: &str = "./node_modules/.bin/tsc";
/// Extensions `tsc --lsp` serves when a caller asks for built-in autodiscovery.
const TYPESCRIPT_EXTENSIONS: [&str; 8] = ["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"];
/// First TypeScript release with a built-in language server.
const FIRST_TYPESCRIPT_WITH_SERVER: u32 = 7;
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

/// Whether `path` has an extension served by TypeScript.
fn is_typescript_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| TYPESCRIPT_EXTENSIONS.contains(&extension))
}

/// Built-in discovery spec for a file when the caller passed no explicit server list.
fn builtin_specs_for_path(path: &Path) -> Vec<LanguageServerDiscoverySpec> {
    if is_typescript_extension(path) {
        vec![LanguageServerDiscoverySpec {
            id: TYPESCRIPT_CONFIG_ID.into(),
            name: "TypeScript".into(),
            group: Some("typescript".into()),
            command: vec![
                DEFAULT_TYPESCRIPT_PROGRAM.into(),
                "--lsp".into(),
                "--stdio".into(),
            ],
            root_markers: vec!["node_modules/typescript/package.json".into()],
            scope_path: None,
            path: None,
        }]
    } else if path.extension().is_some_and(|extension| extension == "rs") {
        vec![LanguageServerDiscoverySpec {
            id: RUST_ANALYZER_CONFIG_ID.into(),
            name: "rust-analyzer".into(),
            group: Some("rust".into()),
            command: vec!["rust-analyzer".into()],
            root_markers: vec!["Cargo.toml".into()],
            scope_path: None,
            path: None,
        }]
    } else {
        vec![]
    }
}

/// The server that would serve a project, as found by reading files.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Installation {
    /// The program, or why there is none.
    pub(crate) program: Result<PathBuf, String>,
    pub(crate) version: Option<String>,
}

/// Finds the servers for `path` from `specs` (or built-in specs when empty).
///
/// Servers of one group exclude each other, so each group gives one candidate: the first
/// installed match, since a preferred server that is missing must not hide one that works. Only
/// when none is installed is the first match reported, with its problem. Groups keep the order
/// in which `specs` first names them.
pub(crate) async fn discover(
    path: &Path,
    specs: &[LanguageServerDiscoverySpec],
    login_path: &LoginPath,
) -> DiscoverLanguageServerResponse {
    let fallback;
    let specs = if specs.is_empty() {
        fallback = builtin_specs_for_path(path);
        fallback.as_slice()
    } else {
        specs
    };
    let mut groups: Vec<Vec<LanguageServerCandidate>> = vec![];
    for spec in specs {
        let Some(candidate) = match_spec(path, spec, login_path).await else {
            continue;
        };
        let group = groups
            .iter_mut()
            .find(|group| candidate.group.is_some() && group[0].group == candidate.group);
        match group {
            Some(group) => group.push(candidate),
            None => groups.push(vec![candidate]),
        }
    }
    let mut found = DiscoverLanguageServerResponse {
        candidates: vec![],
        alternatives: vec![],
    };
    for mut group in groups {
        let preferred = group
            .iter()
            .position(|candidate| candidate.executable.is_some())
            .unwrap_or(0);
        found.candidates.push(group.remove(preferred));
        found.alternatives.append(&mut group);
    }
    found
}

/// Checks one definition against a file; `None` when the file is not inside a project of it.
async fn match_spec(
    path: &Path,
    spec: &LanguageServerDiscoverySpec,
    login_path: &LoginPath,
) -> Option<LanguageServerCandidate> {
    let root = project_root(path, spec).await?;
    let project_root = root.to_str()?.to_string();
    let path = match &spec.path {
        Some(path) => OsString::from(path),
        None => login_path.get().await,
    };
    let Installation { program, version } =
        resolve_installation(&spec.id, &spec.command, &root, &path).await;
    let (executable, problem) = match program {
        Ok(program) => (Some(program.to_string_lossy().into_owned()), None),
        Err(problem) => (None, Some(problem)),
    };
    Some(LanguageServerCandidate {
        config_id: spec.id.clone(),
        name: spec.name.clone(),
        // An empty name is how a cleared text field arrives, and means no group.
        group: spec.group.clone().filter(|group| !group.is_empty()),
        project_root,
        executable,
        version,
        problem,
    })
}

/// Whether a command uses the premade TypeScript program that benefits from native binary
/// lookup and version checks.
pub(crate) fn is_default_typescript_command(config_id: &str, command: &[String]) -> bool {
    config_id == TYPESCRIPT_CONFIG_ID
        && command.first().map(String::as_str) == Some(DEFAULT_TYPESCRIPT_PROGRAM)
}

/// Resolves the executable of a server command for `root` without running anything.
pub(crate) async fn resolve_installation(
    config_id: &str,
    command: &[String],
    root: &Path,
    path: &OsString,
) -> Installation {
    let Some(program) = command.first() else {
        return Installation {
            program: Err("No command configured".into()),
            version: None,
        };
    };
    // Built-in TypeScript hook: verify version >= 7 and prefer the native binary.
    if is_default_typescript_command(config_id, command) {
        return typescript_installation(root).await;
    }
    if program.contains('/') {
        let candidate = root.join(program);
        let program = if is_executable(&candidate).await {
            Ok(candidate)
        } else {
            Err(format!("{program} was not found or is not executable"))
        };
        return Installation {
            program,
            version: None,
        };
    }
    if let Some(found) = find_in_path(program, path).await {
        return Installation {
            program: Ok(found),
            version: None,
        };
    }
    // rustup installs rust-analyzer in ~/.cargo/bin, which may not be in a minimal PATH.
    if program == "rust-analyzer" {
        if let Some(found) = cargo_bin_rust_analyzer().await {
            return Installation {
                program: Ok(found),
                version: None,
            };
        }
        return Installation {
            program: Err("rust-analyzer was not found in PATH or ~/.cargo/bin".into()),
            version: None,
        };
    }
    Installation {
        program: Err(format!("{program} was not found in PATH")),
        version: None,
    }
}

/// Resolves the project root for `path` according to `spec`.
///
/// Built-in Rust configs prefer an outer `Cargo.toml` declaring `[workspace]` over an inner
/// crate's `Cargo.toml`. Generic configs with `root_markers` pick the nearest ancestor
/// containing any marker. Configs with no `root_markers` run at `spec.scope_path` (when it
/// contains `path`) or the file's parent directory.
async fn project_root(path: &Path, spec: &LanguageServerDiscoverySpec) -> Option<PathBuf> {
    if spec.root_markers.is_empty() {
        if let Some(scope) = spec.scope_path.as_deref() {
            let scope = Path::new(scope);
            if scope.is_absolute() && path.starts_with(scope) && is_dir(scope).await {
                return Some(normalize_path(scope));
            }
        }
        return path.parent().map(normalize_path);
    }
    if spec.id == RUST_ANALYZER_CONFIG_ID
        && spec.root_markers.len() == 1
        && spec.root_markers[0] == "Cargo.toml"
    {
        return cargo_root(path).await;
    }
    for directory in path.ancestors().skip(1) {
        for marker in &spec.root_markers {
            if exists(&directory.join(marker)).await {
                return Some(normalize_path(directory));
            }
        }
    }
    None
}

/// Rebuilds a path from its components to drop trailing slashes and `.` segments.
fn normalize_path(path: &Path) -> PathBuf {
    path.components().collect()
}

/// The package a `.rs` file belongs to, or the workspace around it, since rust-analyzer
/// wants to load the whole workspace once. A package the workspace excludes stands alone, as
/// it does for Cargo: opened with the workspace, rust-analyzer would know nothing about it.
async fn cargo_root(path: &Path) -> Option<PathBuf> {
    let mut package: Option<PathBuf> = None;
    for directory in path.ancestors().skip(1) {
        let Some(manifest) = read_manifest(&directory.join("Cargo.toml")).await else {
            continue;
        };
        if declares_workspace(&manifest) {
            return match package {
                Some(package) if excludes_package(&manifest, directory, &package) => Some(package),
                _ => Some(normalize_path(directory)),
            };
        }
        package.get_or_insert_with(|| normalize_path(directory));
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

/// Whether the workspace manifest in `root` keeps `package` out, by Cargo's rules: both lists
/// name directories with everything below them, and a member is one in spite of an exclusion.
fn excludes_package(manifest: &str, root: &Path, package: &Path) -> bool {
    let Ok(manifest) = manifest.parse::<toml_edit::DocumentMut>() else {
        return false;
    };
    let lists = |key: &str| {
        manifest
            .get("workspace")
            .and_then(|workspace| workspace.get(key))
            .and_then(toml_edit::Item::as_array)
            .is_some_and(|paths| {
                paths
                    .iter()
                    .filter_map(toml_edit::Value::as_str)
                    .any(|path| package.starts_with(normalize_path(&root.join(path))))
            })
    };
    lists("exclude") && !lists("members")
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

/// Finds rust-analyzer where rustup puts it.
async fn cargo_bin_rust_analyzer() -> Option<PathBuf> {
    let program = redoor_core::paths::home()
        .ok()?
        .join(".cargo/bin/rust-analyzer");
    is_executable(&program).await.then_some(program)
}

/// Whether `path` exists (file or directory), following links.
async fn exists(path: &Path) -> bool {
    tokio::fs::metadata(path).await.is_ok()
}

/// Whether `path` is a directory, following links.
async fn is_dir(path: &Path) -> bool {
    tokio::fs::metadata(path)
        .await
        .is_ok_and(|metadata| metadata.is_dir())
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
    use redoor_core::test_support::TempDir;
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

    /// Discovers the one built-in server of a file without a login shell; `path` is what it
    /// would report.
    async fn find(file: &Path, path: &Path) -> Option<LanguageServerCandidate> {
        let found = discover(file, &[], &LoginPath::fixed(path)).await;
        // Each language has a single built-in server.
        assert!(found.candidates.len() <= 1 && found.alternatives.is_empty());
        found.candidates.into_iter().next()
    }

    /// A server definition for projects marked by `marker`, run by a program from `PATH`.
    fn spec(id: &str, group: Option<&str>, marker: &str) -> LanguageServerDiscoverySpec {
        LanguageServerDiscoverySpec {
            id: id.into(),
            name: id.into(),
            group: group.map(str::to_string),
            command: vec![id.into()],
            root_markers: vec![marker.into()],
            scope_path: None,
            path: None,
        }
    }

    /// The config ids of candidates, in order.
    fn ids(candidates: &[LanguageServerCandidate]) -> Vec<&str> {
        candidates
            .iter()
            .map(|candidate| candidate.config_id.as_str())
            .collect()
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
        assert_eq!(candidate.config_id, TYPESCRIPT_CONFIG_ID);
        assert_eq!(candidate.name, "TypeScript");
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

    /// Cargo treats an excluded package as a project of its own.
    #[tokio::test]
    async fn excluded_packages_are_not_part_of_the_workspace() {
        let (_directory, root) = fixture();
        write(
            &root.join("Cargo.toml"),
            "[workspace]\nmembers = [\"tools/member\"]\nexclude = [\"./tools\"]\n",
        );
        for package in ["tools/alone", "tools/member", "toolsmith"] {
            write(&root.join(package).join("Cargo.toml"), "[package]\n");
        }
        for (package, expected) in [
            // rust-analyzer would answer nothing for it from the workspace's root.
            ("tools/alone", root.join("tools/alone")),
            // Listed as a member too, which wins.
            ("tools/member", root.clone()),
            // Only shares the beginning of the excluded name.
            ("toolsmith", root.clone()),
        ] {
            let found = cargo_root(&root.join(package).join("src/main.rs")).await;
            assert_eq!(found, Some(expected), "{package}");
        }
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

    /// Generic custom specs match by root markers or fall back to their scope path.
    #[tokio::test]
    async fn custom_spec_discovers_by_root_markers_and_scope_fallback() {
        let (_directory, root) = fixture();
        let marker = root.join("was-executed");
        let bin = root.join("bin");
        write_program(&bin.join("gopls"), &marker);
        let worktree = root.join("worktrees/feat-a");
        write(&worktree.join("go.mod"), "module example.com/a\n");
        let file = worktree.join("cmd/main.go");

        let spec = LanguageServerDiscoverySpec {
            id: "gopls".into(),
            name: "gopls".into(),
            group: None,
            command: vec!["gopls".into()],
            root_markers: vec!["go.mod".into(), "go.work".into()],
            scope_path: Some(root.join("worktrees").to_str().unwrap().into()),
            path: None,
        };
        let found = discover(&file, std::slice::from_ref(&spec), &LoginPath::fixed(&bin)).await;
        let candidate = &found.candidates[0];
        // Root markers separate each worktree's server root from the broader config scope.
        assert_eq!(candidate.config_id, "gopls");
        assert_eq!(candidate.project_root, worktree.to_str().unwrap());
        assert_eq!(candidate.executable.as_deref(), bin.join("gopls").to_str());

        // A program that only the config's own `PATH` has can be started, so it is offered.
        let mut own_path = spec.clone();
        own_path.path = Some(bin.to_str().unwrap().into());
        let elsewhere = LoginPath::fixed(root.join("elsewhere"));
        let found = discover(&file, &[spec, own_path], &elsewhere).await;
        assert_eq!(found.candidates[0].executable, None);
        assert_eq!(
            found.candidates[1].executable.as_deref(),
            bin.join("gopls").to_str()
        );

        // Without root markers, the server runs at the config's own scope path.
        let no_markers = LanguageServerDiscoverySpec {
            id: "custom".into(),
            name: "Custom".into(),
            group: None,
            command: vec!["gopls".into()],
            root_markers: vec![],
            scope_path: Some(root.join("worktrees").to_str().unwrap().into()),
            path: None,
        };
        let found = discover(&file, &[no_markers], &LoginPath::fixed(&bin)).await;
        let candidate = &found.candidates[0];
        assert_eq!(
            candidate.project_root,
            root.join("worktrees").to_str().unwrap()
        );
        assert!(!marker.exists());
    }

    /// A group offers its first installed match, and servers of other groups come along.
    #[tokio::test]
    async fn each_group_gives_its_first_installed_server() {
        let (_directory, root) = fixture();
        let marker = root.join("was-executed");
        let bin = root.join("bin");
        write(&root.join("project.toml"), "");
        for program in ["unmatched", "second", "third", "companion", "blank"] {
            write_program(&bin.join(program), &marker);
        }
        let file = root.join("src/main.foo");
        let specs = [
            spec("missing-linter", Some("lint"), "project.toml"),
            spec("unmatched", Some("main"), "other.toml"),
            spec("first", Some("main"), "project.toml"),
            spec("companion", None, "project.toml"),
            spec("second", Some("main"), "project.toml"),
            spec("third", Some("main"), "project.toml"),
            spec("other-companion", None, "project.toml"),
            spec("blank", Some(""), "project.toml"),
        ];
        let found = discover(&file, &specs, &LoginPath::fixed(&bin)).await;
        // "first" is preferred but not installed, so it must not hide "second". Servers
        // without a group, also a blank one, never exclude each other.
        assert_eq!(
            ids(&found.candidates),
            [
                "missing-linter",
                "second",
                "companion",
                "other-companion",
                "blank"
            ]
        );
        // Everything else that matches can be switched to; "unmatched" has no project here.
        assert_eq!(ids(&found.alternatives), ["first", "third"]);
        // A group without any installed server still explains what is missing.
        assert!(found.candidates[0].problem.is_some());
        assert_eq!(found.candidates[1].group.as_deref(), Some("main"));
        assert_eq!(found.candidates[4].group, None);

        let empty = LoginPath::fixed(root.join("empty"));
        let found = discover(&file, &specs[1..], &empty).await;
        // With nothing installed the most preferred match names the problem.
        assert_eq!(found.candidates[0].config_id, "first");
        assert!(found.candidates[0].problem.is_some());
        assert!(!marker.exists());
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
