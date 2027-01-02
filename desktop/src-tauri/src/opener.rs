//! Opens links in the user's browser or mail program.

use tauri::Url;

use crate::log::log;

/// Opens a link that the navigation policy found safe, without waiting for the program.
pub fn open(url: Url) {
    tauri::async_runtime::spawn(async move {
        if let Err(error) = open_with_system(&url).await {
            log!("The link was not opened: {error}");
        }
    });
}

/// Starts the system handler. Inside an AppImage the handler would inherit variables pointing
/// into the image, and browsers fail to start with its libraries.
async fn open_with_system(url: &Url) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    if std::env::var_os("APPDIR").is_some() {
        let status = tokio::process::Command::new("xdg-open")
            .arg(url.as_str())
            .env_clear()
            .envs(crate::environment::for_children())
            .stdin(std::process::Stdio::null())
            .status()
            .await
            .map_err(|error| error.to_string())?;
        return if status.success() {
            Ok(())
        } else {
            Err(format!("xdg-open ended with {status}"))
        };
    }
    tauri_plugin_opener::open_url(url, None::<&str>).map_err(|error| error.to_string())
}
