//! Decides what happens when a page wants to go somewhere.
//!
//! The webview shows only the app itself. Anything else belongs in the user's browser, where
//! other sites have their own sessions and cannot be mistaken for Redoor.

use tauri::Url;

use crate::protocol::LoginRequest;

/// Scheme of the pages the shell renders itself, which must work while no server runs.
pub const SHELL_SCHEME: &str = "redoor-shell";

/// Outcome of a navigation the page asked for.
#[derive(Debug, PartialEq, Eq)]
pub enum Decision {
    /// Load it in the same webview.
    Allow,
    /// The page wants the login form; sign in through the control channel instead.
    SignIn(LoginRequest),
    /// The user pressed Retry on the error page.
    Retry,
    /// Hand it to the system browser or mail program.
    OpenExternally,
    /// Neither a page of the app nor something safe to hand to another program.
    Deny,
}

/// Whether both URLs belong to the same scheme, host and port.
fn same_origin(left: &Url, right: &Url) -> bool {
    left.origin().is_tuple() && left.origin() == right.origin()
}

/// Decides about a navigation of pages that came from the server at `server`, if there was one,
/// and whether that `runs` now.
///
/// While it is being restarted its pages are still the app's own and must not open in the
/// browser. A sign-in waits for the server; other pages cannot load and are not tried, because
/// another program may have taken the port.
///
/// Frames ask here too and cannot be told apart from the page, so the `about:` documents and
/// blobs that previews are made of must be allowed.
pub fn decide(url: &Url, server: Option<&Url>, runs: bool) -> Decision {
    match url.scheme() {
        SHELL_SCHEME if url.path() == "/retry" => Decision::Retry,
        SHELL_SCHEME => Decision::Allow,
        "about" if matches!(url.path(), "blank" | "srcdoc") => Decision::Allow,
        "blob" => match (Url::parse(url.path()), server) {
            (Ok(inner), Some(server)) if same_origin(&inner, server) => Decision::Allow,
            _ => Decision::Deny,
        },
        "http" | "https" => match server {
            Some(server) if same_origin(url, server) => match login_request(url) {
                Some(request) => Decision::SignIn(request),
                None if runs => Decision::Allow,
                None => Decision::Deny,
            },
            _ => Decision::OpenExternally,
        },
        "mailto" => Decision::OpenExternally,
        _ => Decision::Deny,
    }
}

/// Reads what the page wanted from the login page, or `None` for any other page.
fn login_request(url: &Url) -> Option<LoginRequest> {
    if !url
        .path()
        .trim_end_matches('/')
        .eq_ignore_ascii_case("/login")
    {
        return None;
    }
    let mut request = LoginRequest::default();
    for (name, value) in url.query_pairs() {
        match name.as_ref() {
            "redirect" if is_safe_redirect(&value) => request.redirect = Some(value.into_owned()),
            "fresh" => request.fresh = value == "true",
            _ => {}
        }
    }
    Some(request)
}

/// Same rule as the server's, checked here so that it never has to refuse a sign-in.
fn is_safe_redirect(path: &str) -> bool {
    path.starts_with('/')
        && !path.starts_with("//")
        && !path.starts_with("/\\")
        && !path.chars().any(char::is_control)
        && !path
            .split(['?', '#', '/'])
            .nth(1)
            .is_some_and(|first| first.eq_ignore_ascii_case("login"))
}

/// Path to return to after the server of a page moved or came back; `None` for pages that
/// are not the app's own, such as the error page.
pub fn resume_path(page: &Url, server: &Url) -> Option<String> {
    if !same_origin(page, server) {
        return None;
    }
    let mut path = page.path().to_owned();
    for (separator, part) in [('?', page.query()), ('#', page.fragment())] {
        if let Some(part) = part {
            path.push(separator);
            path.push_str(part);
        }
    }
    (is_safe_redirect(&path) && !path.starts_with("/api/")).then_some(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Decides as if the server ran at the port used by the tests below.
    fn decide_at_server(url: &str) -> Decision {
        decide(
            &Url::parse(url).unwrap(),
            Some(&Url::parse("http://127.0.0.1:4000").unwrap()),
            true,
        )
    }

    /// Shorthand for the sign-in outcome.
    fn sign_in(redirect: Option<&str>, fresh: bool) -> Decision {
        Decision::SignIn(LoginRequest {
            redirect: redirect.map(str::to_owned),
            fresh,
        })
    }

    #[test]
    fn keeps_the_app_and_its_frames_in_the_webview() {
        for url in [
            "http://127.0.0.1:4000/",
            "http://127.0.0.1:4000/api/v1/desktop/login?token=x",
            "http://127.0.0.1:4000/loginish",
            "about:blank",
            "about:srcdoc",
            "blob:http://127.0.0.1:4000/0b5f",
            "redoor-shell://localhost/error",
        ] {
            // Denying any of these would break the app, its previews or the error page.
            assert_eq!(decide_at_server(url), Decision::Allow, "{url}");
        }
    }

    #[test]
    fn sends_other_sites_to_the_browser() {
        for url in [
            "https://example.com/",
            // Another port is another program, and `localhost` can be one too.
            "http://127.0.0.1:4001/",
            "http://localhost:4000/",
            "http://127.0.0.1:4000@example.com/login",
            "mailto:someone@example.com",
        ] {
            // None of these may load where the user expects Redoor.
            assert_eq!(decide_at_server(url), Decision::OpenExternally, "{url}");
        }
        for url in [
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,hi",
            "blob:https://example.com/0b5f",
            "ssh://example.com",
            "about:config",
        ] {
            // Opening these with a system handler could run or reveal local things.
            assert_eq!(decide_at_server(url), Decision::Deny, "{url}");
        }
    }

    #[test]
    fn turns_the_login_page_into_a_sign_in() {
        let login = "http://127.0.0.1:4000/login";
        // The page continues where it was, including its query and hash.
        assert_eq!(
            decide_at_server(&format!("{login}?redirect=%2Fd%2F1%3Fa%3Db%23c")),
            sign_in(Some("/d/1?a=b#c"), false)
        );
        // A fresh sign-in is what asks the user for confirmation.
        assert_eq!(
            decide_at_server(&format!("{login}?fresh=true&redirect=%2Ftokens")),
            sign_in(Some("/tokens"), true)
        );
        // The UI finds its login page in any case, so it must not slip through here.
        assert_eq!(
            decide_at_server("http://127.0.0.1:4000/LOGIN"),
            sign_in(None, false)
        );
        for redirect in [
            "https:%2F%2Fevil.example",
            "%2F%2Fevil.example",
            "%2F%5Cevil",
            "%2Flogin",
            "%2Flogin%3Fredirect%3D%2F",
        ] {
            // Unsafe and looping redirects fall back to the start page.
            assert_eq!(
                decide_at_server(&format!("{login}?redirect={redirect}")),
                sign_in(None, false),
                "{redirect}"
            );
        }
    }

    #[test]
    fn without_a_server_only_the_shell_pages_open() {
        let page = Url::parse("http://127.0.0.1:4000/").unwrap();
        // Another program may have taken the port, so it must not load in the app.
        assert_eq!(decide(&page, None, false), Decision::OpenExternally);
        let retry = Url::parse("redoor-shell://localhost/retry").unwrap();
        // Retry is the only way out of the error page, which has no access to the shell otherwise.
        assert_eq!(decide(&retry, None, false), Decision::Retry);
    }

    #[test]
    fn a_restarting_server_keeps_its_pages_out_of_the_browser() {
        let server = Url::parse("http://127.0.0.1:4000").unwrap();
        let decide = |url: &str| decide(&Url::parse(url).unwrap(), Some(&server), false);
        // The page asks for this when the new server refuses its old session.
        assert_eq!(
            decide("http://127.0.0.1:4000/login?redirect=%2Fd"),
            sign_in(Some("/d"), false)
        );
        // A reload cannot work yet, and the browser would only show an error.
        assert_eq!(decide("http://127.0.0.1:4000/d"), Decision::Deny);
        // Other links do not depend on the server.
        assert_eq!(decide("https://example.com/"), Decision::OpenExternally);
    }

    #[test]
    fn resumes_only_pages_of_the_app() {
        let server = Url::parse("http://127.0.0.1:4000").unwrap();
        let resume = |page: &str| resume_path(&Url::parse(page).unwrap(), &server);
        // The full location is needed to get back to the same file or terminal.
        assert_eq!(
            resume("http://127.0.0.1:4000/d/1?path=%2Fa%20b#L3").as_deref(),
            Some("/d/1?path=%2Fa%20b#L3")
        );
        // A page left behind by the error page or a used sign-in URL is not worth returning to.
        assert_eq!(resume("redoor-shell://localhost/error"), None);
        assert_eq!(
            resume("http://127.0.0.1:4000/api/v1/desktop/login?token=x"),
            None
        );
    }
}
