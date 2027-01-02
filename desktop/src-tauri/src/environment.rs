//! Environment of the programs the app starts.
//!
//! Terminals inherit the sidecar's environment, so what is meant for the app alone must not
//! reach it. An AppImage sets many variables that point into its mounted image: programs in a
//! terminal would load libraries from there and break when the app quits.

use std::{
    ffi::{OsStr, OsString},
    os::unix::ffi::{OsStrExt, OsStringExt},
    path::{Path, PathBuf},
};

/// Names of the AppImage runtime itself, which would make other programs think they are in one.
const APPIMAGE_VARIABLES: [&str; 4] = ["APPDIR", "APPIMAGE", "ARGV0", "OWD"];

/// Set by the image's start scripts to fixed values instead of paths.
const FIXED_VARIABLES: [&str; 2] = ["GTK_THEME", "PYTHONDONTWRITEBYTECODE"];

/// Namespace of the app's directories, unless `REDOOR_APP_NAME` picks another one.
pub const DEFAULT_APP_NAME: &str = "redoor-desktop";

/// The app name in effect. `REDOOR_APP_NAME=redoor` shares the directories of an installed server.
pub fn app_name() -> OsString {
    std::env::var_os("REDOOR_APP_NAME")
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| DEFAULT_APP_NAME.into())
}

/// Log file of the server, shown when it cannot tell about a problem itself.
pub fn server_log_path() -> Option<PathBuf> {
    let home = std::env::var_os("HOME").filter(|home| !home.is_empty())?;
    Some(
        Path::new(&home)
            .join(".local/share")
            .join(app_name())
            .join("server.log"),
    )
}

/// The environment for child processes, without the AppImage's additions.
pub fn for_children() -> Vec<(OsString, OsString)> {
    let image = std::env::var_os("APPDIR").map(PathBuf::from);
    clean(std::env::vars_os(), image.as_deref())
}

/// Removes everything that points into `image`; without an image nothing changes.
///
/// List variables such as `PATH` keep their other entries, so the user's own values survive.
pub fn clean(
    variables: impl Iterator<Item = (OsString, OsString)>,
    image: Option<&Path>,
) -> Vec<(OsString, OsString)> {
    let Some(image) = image.filter(|image| image.is_absolute() && *image != Path::new("/")) else {
        return variables.collect();
    };
    variables
        .filter(|(name, _)| {
            !APPIMAGE_VARIABLES
                .iter()
                .chain(&FIXED_VARIABLES)
                .any(|removed| name == removed)
        })
        .filter_map(|(name, value)| Some((name, without_image(value, image)?)))
        .collect()
}

/// Drops the entries of a `:` separated value that are inside `image`. `None` means that
/// nothing else was there and the variable should be unset.
fn without_image(value: OsString, image: &Path) -> Option<OsString> {
    let entries = || value.as_bytes().split(|byte| *byte == b':');
    let in_image = |entry: &&[u8]| Path::new(OsStr::from_bytes(entry)).starts_with(image);
    if !entries().any(|entry| in_image(&entry)) {
        return Some(value);
    }
    // The image's scripts append an unset variable as an empty entry, which would mean the
    // current directory in `PATH` and `LD_LIBRARY_PATH`.
    let kept: Vec<&[u8]> = entries()
        .filter(|entry| !entry.is_empty() && !in_image(entry))
        .collect();
    (!kept.is_empty()).then(|| OsString::from_vec(kept.join(&b':')))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Runs [`clean`] on readable pairs.
    fn cleaned(variables: &[(&str, &str)], image: Option<&str>) -> Vec<(String, String)> {
        clean(
            variables
                .iter()
                .map(|(name, value)| (name.into(), value.into())),
            image.map(Path::new),
        )
        .into_iter()
        .map(|(name, value)| (name.into_string().unwrap(), value.into_string().unwrap()))
        .collect()
    }

    /// Builds the expected pairs.
    fn pairs(variables: &[(&str, &str)]) -> Vec<(String, String)> {
        variables
            .iter()
            .map(|(name, value)| (name.to_string(), value.to_string()))
            .collect()
    }

    #[test]
    fn removes_only_what_points_into_the_image() {
        let result = cleaned(
            &[
                ("APPDIR", "/tmp/.mount_Red"),
                ("APPIMAGE", "/home/me/Redoor.AppImage"),
                ("GTK_THEME", "Adwaita:light"),
                ("PYTHONDONTWRITEBYTECODE", "1"),
                ("LD_LIBRARY_PATH", "/tmp/.mount_Red/usr/lib:"),
                ("PATH", "/tmp/.mount_Red/usr/bin:/usr/bin:/bin"),
                ("XDG_DATA_DIRS", "/tmp/.mount_Red/usr/share:/usr/share"),
                ("OTHER", "/tmp/.mount_Redux/bin"),
                ("EMPTY", ""),
                ("MESSAGE", "a::b"),
                ("REDOOR_APP_NAME", "redoor"),
                ("REDOOR_DESKTOP_USER", "me"),
            ],
            Some("/tmp/.mount_Red"),
        );
        // The user's own entries, similar paths and the variables the server reads must stay,
        // while a variable that held only the image disappears.
        assert_eq!(
            result,
            pairs(&[
                ("PATH", "/usr/bin:/bin"),
                ("XDG_DATA_DIRS", "/usr/share"),
                ("OTHER", "/tmp/.mount_Redux/bin"),
                ("EMPTY", ""),
                ("MESSAGE", "a::b"),
                ("REDOOR_APP_NAME", "redoor"),
                ("REDOOR_DESKTOP_USER", "me"),
            ])
        );
    }

    #[test]
    fn leaves_other_installations_alone() {
        let variables = [("GTK_THEME", "Breeze"), ("PATH", "/usr/bin")];
        // From a deb or rpm these are the user's own settings.
        assert_eq!(cleaned(&variables, None), pairs(&variables));
    }
}
