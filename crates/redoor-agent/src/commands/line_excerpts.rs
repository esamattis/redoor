//! Reads the code around known lines, such as the references a language server found.

use super::{
    search_stream::{MatchSink, SearchStream},
    text_lines::{ContextSize, ContextWindow, read_text_lines},
};
use crate::transfers::stream::StreamWriter;
use redoor_core::log;
use redoor_protocol::{
    api::search::{
        ContentGrepEvent, LINE_EXCERPTS_TIMEOUT_SECONDS, LineExcerptsFile, LineExcerptsRequest,
    },
    wire::{command::CommandErrorKind, log::Level, request::CommandError},
};
use std::{ops::ControlFlow, path::Path, sync::Arc, time::Duration};
use tokio::{fs::File, sync::Semaphore, time::Instant};
use tokio_util::sync::CancellationToken;

/// Streams the wanted lines of every file and returns the stream so the result can follow the
/// data.
///
/// It takes a content grep slot, because both read many files. As for grep, waiting for the slot
/// counts against the deadline.
pub(crate) async fn execute(
    request: LineExcerptsRequest,
    stream: StreamWriter,
    cancel: &CancellationToken,
    permit: Arc<Semaphore>,
) -> (StreamWriter, Result<(), CommandError>) {
    let started_at = Instant::now();
    let file_count = request.files.len();
    let mut output = SearchStream::new(stream, cancel, "Line excerpts");
    let result = read_files(request, &mut output, permit, started_at).await;
    if let Err(CommandError {
        kind: CommandErrorKind::Canceled,
        ..
    }) = &result
    {
        // Lets an operator confirm that abandoned requests free the agent.
        log!(
            Level::Debug,
            "Line excerpts canceled: files={file_count} elapsed_ms={}",
            started_at.elapsed().as_millis()
        );
    }
    (output.into_writer(), result)
}

/// Validates before it streams, so a bad request is the result alone; then reads the files in
/// the order sent while their lines stream.
async fn read_files(
    request: LineExcerptsRequest,
    output: &mut SearchStream<'_>,
    permit: Arc<Semaphore>,
    started_at: Instant,
) -> Result<(), CommandError> {
    request
        .validate()
        .map_err(|message| CommandError::new(CommandErrorKind::InvalidInput, message))?;
    output.ready().await?;

    let deadline = started_at + Duration::from_secs(LINE_EXCERPTS_TIMEOUT_SECONDS);
    output
        .run(|sink| async move {
            let mut omitted_long_lines = 0_u64;
            let read = async {
                let _permit = permit.acquire_owned().await.map_err(|_| {
                    CommandError::new(
                        CommandErrorKind::Internal,
                        "Line excerpts coordinator is unavailable",
                    )
                })?;
                for file in request.files {
                    if !send_file(file, request.context, &mut omitted_long_lines, &sink).await {
                        break;
                    }
                }
                Ok::<(), CommandError>(())
            };
            let timed_out = tokio::select! {
                biased;
                result = read => {
                    result?;
                    false
                }
                () = tokio::time::sleep_until(deadline) => true,
            };
            Ok(ContentGrepEvent::Done {
                timed_out,
                cancelled: false,
                truncated: false,
                omitted_long_lines,
                duration_ms: u64::try_from(started_at.elapsed().as_millis()).unwrap_or(u64::MAX),
            })
        })
        .await
}

/// Reads one file up to the context of its last wanted line, then sends its lines in order.
///
/// A file that is missing, unreadable, not a regular file or binary is skipped, because the
/// caller already has its locations and can show them without the code. Returns `false` when the
/// writer is gone and the reading should stop.
async fn send_file(
    file: LineExcerptsFile,
    context: u64,
    omitted_long_lines: &mut u64,
    sink: &MatchSink<ContentGrepEvent>,
) -> bool {
    let mut lines = file.lines;
    lines.sort_unstable();
    lines.dedup();
    let Some(last_line) = lines.last() else {
        return true;
    };
    let last_needed = last_line.saturating_add(context);
    let path = Path::new(&file.path);
    let Some(opened) = open_regular_file(path).await else {
        return true;
    };

    let context_lines = usize::try_from(context).unwrap_or(0);
    let context = ContextSize {
        before: context_lines,
        after: context_lines,
    };
    let is_wanted = |line_number: u64| lines.binary_search(&line_number).is_ok();
    let mut omitted = 0_u64;
    let mut window = ContextWindow::new(path, context, lines.len(), |line_number, _: &[u8]| {
        is_wanted(line_number)
    });
    let is_text = read_text_lines(opened, |line_number, line| {
        if line.is_none() && is_wanted(line_number) {
            omitted += 1;
        }
        window.retain_physical_line(line_number, line);
        if line_number >= last_needed {
            ControlFlow::Break(())
        } else {
            ControlFlow::Continue(())
        }
    })
    .await;
    if !is_text {
        return true;
    }

    *omitted_long_lines += omitted;
    for entry in window.into_matches() {
        if !sink.send(ContentGrepEvent::Match { entry }).await {
            return false;
        }
    }
    true
}

/// Opens a path only if it leads to a regular file.
///
/// The path is checked before it is opened, because merely opening a device can have effects.
/// The open does not block and the opened file is checked again, so a FIFO put in its place
/// meanwhile cannot hang the request either.
async fn open_regular_file(path: &Path) -> Option<File> {
    if !tokio::fs::metadata(path).await.ok()?.is_file() {
        return None;
    }
    let file = tokio::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(path)
        .await
        .ok()?;
    file.metadata().await.ok()?.is_file().then_some(file)
}

#[cfg(test)]
mod tests {
    use super::super::search_stream::test_support::{events, recording_writer};
    use super::super::text_lines::{MAX_PHYSICAL_LINE_BYTES, MAX_RETURNED_LINE_BYTES};
    use super::*;
    use redoor_core::test_support::TempDir;
    use redoor_protocol::api::search::{
        ContentGrepContextLine, ContentGrepMatch, MAX_EXCERPT_LINES, MAX_GREP_CONTEXT_LINES,
    };
    use std::os::unix::ffi::OsStrExt;

    /// The wanted lines of one file.
    fn wanted(path: impl AsRef<Path>, lines: &[u64]) -> LineExcerptsFile {
        LineExcerptsFile {
            path: path.as_ref().to_string_lossy().into_owned(),
            lines: lines.to_vec(),
        }
    }

    /// Runs a request with the given slots and returns its result with the events sent.
    async fn run(
        files: Vec<LineExcerptsFile>,
        context: u64,
        cancel: &CancellationToken,
        slots: usize,
    ) -> (Result<(), CommandError>, Vec<ContentGrepEvent>) {
        let (writer, recorder) = recording_writer();
        let request = LineExcerptsRequest { files, context };
        let (writer, result) =
            execute(request, writer, cancel, Arc::new(Semaphore::new(slots))).await;
        drop(writer);
        let frames = recorder.await.expect("the recorder finishes");
        (result, events(&frames))
    }

    /// Reads excerpts that must succeed; returns the matches and the omitted long lines.
    async fn excerpts(files: Vec<LineExcerptsFile>, context: u64) -> (Vec<ContentGrepMatch>, u64) {
        let (result, mut events) = run(files, context, &CancellationToken::new(), 1).await;
        result.expect("the request is valid");
        let Some(ContentGrepEvent::Done {
            timed_out: false,
            cancelled: false,
            truncated: false,
            omitted_long_lines,
            ..
        }) = events.pop()
        else {
            panic!("finished excerpts end with done");
        };
        let matches = events
            .into_iter()
            .map(|event| match event {
                ContentGrepEvent::Match { entry } => entry,
                ContentGrepEvent::Done { .. } => panic!("done is the last event"),
            })
            .collect();
        (matches, omitted_long_lines)
    }

    /// Writes a fixture and returns its path.
    async fn write(temp: &TempDir, name: &str, contents: impl AsRef<[u8]>) -> std::path::PathBuf {
        let path = temp.path().join(name);
        tokio::fs::write(&path, contents)
            .await
            .expect("fixture should be written");
        path
    }

    /// Line numbers of context lines, which is enough to tell the window.
    fn numbers(lines: &[ContentGrepContextLine]) -> Vec<u64> {
        lines.iter().map(|line| line.line_number).collect()
    }

    /// Verifies every wanted line gets its own context, cut at the file's edges, and that
    /// repeated and unsorted lines are answered once and in order.
    #[tokio::test]
    async fn each_wanted_line_has_its_own_context() {
        let temp = TempDir::create();
        let path = write(&temp, "a.txt", "one\r\ntwo\nthree\nfour\nfive\nsix").await;

        let (matches, _) = excerpts(vec![wanted(&path, &[6, 3, 1, 2, 3])], 2).await;

        let windows: Vec<_> = matches
            .iter()
            .map(|entry| {
                (
                    entry.line_number,
                    entry.line.as_str(),
                    numbers(&entry.before_context),
                    numbers(&entry.after_context),
                )
            })
            .collect();
        // Neighbors overlap without sharing context, and the last line needs no newline.
        assert_eq!(
            windows,
            [
                (1, "one", vec![], vec![2, 3]),
                (2, "two", vec![1], vec![3, 4]),
                (3, "three", vec![1, 2], vec![4, 5]),
                (6, "six", vec![4, 5], vec![]),
            ]
        );
        // The carriage return belongs to the line ending, in context too.
        assert_eq!(matches[1].before_context[0].line, "one");
        // The path comes back as it was sent, so the caller can assign the code to its rows.
        assert_eq!(matches[0].path, path.to_string_lossy());
    }

    /// Verifies files are answered in the order sent, with a line past the end and files
    /// without readable text left out.
    #[tokio::test]
    async fn unreadable_files_and_lines_are_skipped() {
        let temp = TempDir::create();
        let first = write(&temp, "z.txt", "z1\nz2\n").await;
        let last = write(&temp, "a.txt", "a1\na2\n").await;
        let nul = write(&temp, "nul.bin", b"text\nclean\0later\n").await;
        let magic = write(&temp, "magic.pdf", b"%PDF-1.7 without nul\n").await;
        let link = temp.path().join("link.txt");
        tokio::fs::symlink(&first, &link)
            .await
            .expect("link should be created");
        let fifo = temp.path().join("fifo");
        let fifo_name = std::ffi::CString::new(fifo.as_os_str().as_bytes()).expect("no NUL");
        // SAFETY: the path is a valid NUL-terminated string that outlives the call.
        assert_eq!(unsafe { libc::mkfifo(fifo_name.as_ptr(), 0o600) }, 0);

        let (matches, _) = excerpts(
            vec![
                wanted(&first, &[2, 3, u64::MAX]),
                wanted(temp.path().join("missing"), &[1]),
                wanted(temp.path(), &[1]),
                // Opening a FIFO without a writer would block until the deadline.
                wanted(&fifo, &[1]),
                wanted(&nul, &[1]),
                wanted(&magic, &[1]),
                wanted(&last, &[]),
                wanted(&link, &[1]),
                wanted(&last, &[1]),
            ],
            0,
        )
        .await;

        let lines: Vec<_> = matches.iter().map(|entry| entry.line.as_str()).collect();
        // Only existing lines of text files remain; a link to one counts as one.
        assert_eq!(lines, ["z2", "z1", "a1"]);
    }

    /// Verifies reading stops at the last needed line, so binary data far behind it is not
    /// even seen.
    #[tokio::test]
    async fn reading_stops_after_the_last_needed_line() {
        let temp = TempDir::create();
        let mut contents = b"wanted\nafter\n".to_vec();
        contents.extend("filler\n".repeat(20_000).into_bytes());
        contents.push(0);
        let path = write(&temp, "late.txt", contents).await;

        let (matches, _) = excerpts(vec![wanted(&path, &[1])], 1).await;

        // A read to the end would have found the NUL and dropped the line.
        assert_eq!(matches.len(), 1);
        assert_eq!(numbers(&matches[0].after_context), [2]);
    }

    /// Verifies long lines are cut in the answer and lines over the read limit are left out
    /// without moving the lines behind them.
    #[tokio::test]
    async fn long_lines_are_bounded() {
        let temp = TempDir::create();
        let contents = format!(
            "{}\n{}\nshort\n",
            "x".repeat(MAX_RETURNED_LINE_BYTES + 1),
            "y".repeat(MAX_PHYSICAL_LINE_BYTES + 1)
        );
        let path = write(&temp, "long.txt", contents).await;

        let (matches, omitted) = excerpts(vec![wanted(&path, &[1, 2, 3])], 2).await;

        // The oversized line has no row of its own and is no context of the others.
        assert_eq!(matches.len(), 2);
        assert_eq!(numbers(&matches[0].after_context), [3]);
        assert_eq!(omitted, 1);
        // The long line is cut, as a line and as context.
        assert!(matches[0].line_truncated && matches[1].before_context[0].line_truncated);
        assert_eq!(matches[0].line.len(), MAX_RETURNED_LINE_BYTES);
        // The omitted line still counts in the numbering.
        assert_eq!(
            (matches[1].line_number, matches[1].line.as_str()),
            (3, "short")
        );
        // An oversized line nobody asked for is not reported as missing.
        assert_eq!(excerpts(vec![wanted(&path, &[3])], 2).await.1, 0);
    }

    /// Verifies the agent checks a request itself and fails it before any data.
    #[tokio::test]
    async fn invalid_requests_are_rejected() {
        let many: Vec<u64> = (1..=MAX_EXCERPT_LINES as u64).collect();
        let cancel = CancellationToken::new();
        for (files, context) in [
            (vec![], 0),
            (vec![wanted("relative.txt", &[1])], 0),
            (vec![wanted("/a", &[1, 0])], 0),
            (vec![wanted("/a", &[1])], MAX_GREP_CONTEXT_LINES + 1),
            // The limit covers all files together.
            (vec![wanted("/a", &many), wanted("/b", &[1])], 0),
            // Files without lines must not get around it.
            (vec![wanted("/a", &[]); MAX_EXCERPT_LINES + 1], 0),
        ] {
            let (result, events) = run(files, context, &cancel, 1).await;
            assert_eq!(
                result.expect_err("the request is invalid").kind,
                CommandErrorKind::InvalidInput
            );
            // The error is the whole answer, so the server can turn it into a status.
            assert!(events.is_empty());
        }
        // Exactly the limits are still allowed.
        let (result, _) = run(
            vec![wanted("/missing", &many)],
            MAX_GREP_CONTEXT_LINES,
            &cancel,
            1,
        )
        .await;
        assert!(result.is_ok());
    }

    /// Verifies a cancel ends a request that waits for its slot, without a `done` line.
    #[tokio::test]
    async fn cancel_ends_the_request() {
        let cancel = CancellationToken::new();
        // Without a slot the request stays in flight until it is canceled.
        let request = run(vec![wanted("/a", &[1])], 0, &cancel, 0);
        let ((result, events), ()) = tokio::join!(request, async { cancel.cancel() });

        assert_eq!(
            result.expect_err("the request was canceled").kind,
            CommandErrorKind::Canceled
        );
        // A canceled answer must not look complete.
        assert!(events.is_empty());
    }

    /// Verifies the deadline also covers waiting for a slot and is reported in the summary.
    #[tokio::test(start_paused = true)]
    async fn deadline_is_reported() {
        let (result, events) = run(vec![wanted("/a", &[1])], 0, &CancellationToken::new(), 0).await;

        // Running out of time is an answer, not an error.
        assert!(result.is_ok());
        assert!(matches!(
            events[..],
            [ContentGrepEvent::Done {
                timed_out: true,
                duration_ms: 15_000..,
                ..
            }]
        ));
    }
}
