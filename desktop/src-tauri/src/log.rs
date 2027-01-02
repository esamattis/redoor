//! The shell's own log lines, which go to stderr next to the server's.

/// Writes one line to stderr. Unlike `eprintln!` it does not panic when stderr is closed,
/// which happens when the app outlives the terminal it was started from.
pub fn line(message: std::fmt::Arguments<'_>) {
    use std::io::Write;
    let _ = writeln!(std::io::stderr(), "[redoor-desktop] {message}");
}

/// Logs a formatted line through [`line()`].
macro_rules! log {
    ($($argument:tt)*) => { $crate::log::line(format_args!($($argument)*)) };
}

pub(crate) use log;
