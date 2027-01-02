//! The page shown while no server can be reached.
//!
//! It is plain HTML from the shell's own scheme, because the UI comes from the server.

use std::path::Path;

use tauri::http::{Response, header};

use crate::{environment, navigation::SHELL_SCHEME, sidecar::Failure};

/// Address of the error page.
pub fn error_url() -> tauri::Url {
    shell_url("error")
}

/// Address of the page shown while the server starts again after Retry.
pub fn starting_url() -> tauri::Url {
    shell_url("starting")
}

/// Builds an address the shell answers itself.
fn shell_url(page: &str) -> tauri::Url {
    tauri::Url::parse(&format!("{SHELL_SCHEME}://localhost/{page}"))
        .expect("the scheme and page names are valid")
}

/// Answers a request for one of the shell's pages.
pub fn respond(path: &str, failure: Option<&Failure>) -> Response<Vec<u8>> {
    let body = match failure {
        Some(failure) if path == "/error" => {
            render_failure(failure, environment::server_log_path().as_deref())
        }
        _ => "<p>Starting Redoor…</p>".to_owned(),
    };
    Response::builder()
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        // The page shows text from outside, so nothing in it may ever run or load.
        .header(
            header::CONTENT_SECURITY_POLICY,
            "default-src 'none'; style-src 'unsafe-inline'",
        )
        .body(document(&body).into_bytes())
        .expect("the headers are valid")
}

/// Renders the failure, the log location and Retry, which the navigation policy intercepts.
fn render_failure(failure: &Failure, log: Option<&Path>) -> String {
    let details = if failure.details.is_empty() {
        String::new()
    } else {
        format!("<pre>{}</pre>", escape(&failure.details))
    };
    let log = log
        .map(|log| {
            format!(
                "<p>Server log: <code>{}</code></p>",
                escape(&log.to_string_lossy())
            )
        })
        .unwrap_or_default();
    format!(
        "<h1>Redoor is not running</h1>
<p>{}</p>
{details}
{log}
<p><a href=\"{}\" role=\"button\">Retry</a></p>",
        escape(&failure.message),
        shell_url("retry"),
    )
}

/// Wraps the content in a page that looks like the app in both color schemes.
fn document(body: &str) -> String {
    format!(
        "<!doctype html>
<html lang=\"en\">
<meta charset=\"utf-8\">
<meta name=\"viewport\" content=\"width=device-width\">
<title>Redoor</title>
<style>
:root {{ color-scheme: light dark; }}
body {{
    max-width: 44rem; margin: 0 auto; padding: 12vh 1.5rem 2rem;
    font: 15px/1.5 system-ui, sans-serif;
    background: light-dark(#f8fafc, #020617); color: light-dark(#0f172a, #e2e8f0);
}}
h1 {{ font-size: 1.4rem; }}
pre {{
    max-height: 45vh; overflow: auto; padding: .75rem; border-radius: .4rem;
    white-space: pre-wrap; overflow-wrap: anywhere;
    background: light-dark(#e2e8f0, #0f172a);
}}
code {{ overflow-wrap: anywhere; user-select: all; }}
a {{
    display: inline-block; padding: .5rem 1.25rem; border-radius: .4rem;
    background: #2563eb; color: white; text-decoration: none;
}}
</style>
<main>
{body}
</main>
</html>"
    )
}

/// Makes text safe inside HTML elements.
fn escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shows_the_reason_as_text() {
        let failure = Failure {
            message: "It ended.".into(),
            details: "<b>in use</b> & locked".into(),
        };
        let page = render_failure(&failure, Some(Path::new("/home/a<b/server.log")));
        // Output of the server and paths must not become markup.
        assert!(page.contains("&lt;b&gt;in use&lt;/b&gt; &amp; locked"));
        assert!(page.contains("/home/a&lt;b/server.log"));
        // Without this exact address the navigation policy does not notice the button.
        assert!(page.contains("href=\"redoor-shell://localhost/retry\""));
    }
}
