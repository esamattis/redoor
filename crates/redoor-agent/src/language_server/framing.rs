//! The two framings of JSON-RPC: `Content-Length` headers on a language server's pipes, and
//! one message per line between the agent and the browser.
//!
//! Both decoders take arbitrary slices of the byte stream and bound what they buffer, so
//! neither a broken server nor a broken client can grow the agent's memory.

use bytes::{Buf, BufMut, Bytes, BytesMut};

/// Largest LSP message accepted in either direction.
pub(crate) const MAX_MESSAGE_BYTES: usize = 32 * 1024 * 1024;
/// Largest header block; real ones are a few dozen bytes, so anything longer is not LSP.
const MAX_HEADER_BYTES: usize = 8 * 1024;
/// Ends the header block.
const HEADER_END: &[u8] = b"\r\n\r\n";

/// One decoded frame of a language server's output.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ServerFrame {
    Message(Bytes),
    /// A message above [`MAX_MESSAGE_BYTES`], skipped without buffering it.
    Oversized(usize),
}

/// The server wrote something that is not LSP framing, so the rest of its output cannot be
/// interpreted either.
#[derive(Debug, PartialEq, Eq, thiserror::Error)]
#[error("wrote something to stdout that is not a language server message")]
pub(crate) struct NotLsp;

/// Where the decoder is in the stream.
#[derive(Debug, Clone, Copy)]
enum DecoderState {
    Header,
    Body { length: usize },
    Skip { length: usize, left: usize },
}

/// Splits a language server's stdout into messages.
#[derive(Debug)]
pub(crate) struct ServerDecoder {
    buffer: BytesMut,
    state: DecoderState,
}

impl ServerDecoder {
    /// Starts at the beginning of a server's output.
    pub(crate) fn new() -> Self {
        Self {
            buffer: BytesMut::new(),
            state: DecoderState::Header,
        }
    }

    /// Adds bytes as they were read; call [`Self::next`] until it yields nothing afterwards.
    pub(crate) fn push(&mut self, data: &[u8]) {
        self.buffer.put_slice(data);
    }

    /// Takes the next complete message, if all of it arrived.
    pub(crate) fn next(&mut self) -> Result<Option<ServerFrame>, NotLsp> {
        loop {
            match self.state {
                DecoderState::Header => {
                    let Some(end) = find(&self.buffer, HEADER_END) else {
                        if self.buffer.len() > MAX_HEADER_BYTES {
                            return Err(NotLsp);
                        }
                        return Ok(None);
                    };
                    let length = content_length(&self.buffer[..end]).ok_or(NotLsp)?;
                    self.buffer.advance(end + HEADER_END.len());
                    self.state = if length > MAX_MESSAGE_BYTES {
                        DecoderState::Skip {
                            length,
                            left: length,
                        }
                    } else {
                        DecoderState::Body { length }
                    };
                }
                DecoderState::Body { length } => {
                    if self.buffer.len() < length {
                        return Ok(None);
                    }
                    self.state = DecoderState::Header;
                    return Ok(Some(ServerFrame::Message(
                        self.buffer.split_to(length).freeze(),
                    )));
                }
                DecoderState::Skip { length, left } => {
                    let skipped = left.min(self.buffer.len());
                    self.buffer.advance(skipped);
                    if skipped < left {
                        self.state = DecoderState::Skip {
                            length,
                            left: left - skipped,
                        };
                        return Ok(None);
                    }
                    self.state = DecoderState::Header;
                    return Ok(Some(ServerFrame::Oversized(length)));
                }
            }
        }
    }
}

/// Position of `needle` in `haystack`.
fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

/// Reads the body length from a header block; other headers mean nothing to us.
fn content_length(header: &[u8]) -> Option<usize> {
    std::str::from_utf8(header)
        .ok()?
        .split("\r\n")
        .filter_map(|line| line.split_once(':'))
        .find(|(name, _)| name.trim().eq_ignore_ascii_case("content-length"))?
        .1
        .trim()
        .parse()
        .ok()
}

/// The header block to write before a message of `length` bytes.
pub(crate) fn header(length: usize) -> String {
    format!("Content-Length: {length}\r\n\r\n")
}

/// The browser sent a message above [`MAX_MESSAGE_BYTES`]. Skipping it would leave the server
/// with another document than the editor shows, so the attachment has to end.
#[derive(Debug, PartialEq, Eq, thiserror::Error)]
#[error("the window sent a language server message that is too large")]
pub(crate) struct LineTooLong;

/// Splits the browser's byte stream into one message per line.
#[derive(Debug)]
pub(crate) struct LineDecoder {
    buffer: BytesMut,
    /// Bytes already searched for a newline, so a message spanning many frames is not
    /// searched again from its start for each of them.
    searched: usize,
    limit: usize,
}

impl LineDecoder {
    /// Starts at the beginning of an attachment's input.
    pub(crate) fn new() -> Self {
        Self::with_limit(MAX_MESSAGE_BYTES)
    }

    /// A decoder with its own limit, so tests need no 32 MiB messages.
    fn with_limit(limit: usize) -> Self {
        Self {
            buffer: BytesMut::new(),
            searched: 0,
            limit,
        }
    }

    /// Adds one frame's bytes; call [`Self::next`] until it yields nothing afterwards.
    pub(crate) fn push(&mut self, data: &[u8]) {
        self.buffer.put_slice(data);
    }

    /// Takes the next complete line without its newline, skipping empty ones.
    pub(crate) fn next(&mut self) -> Result<Option<Bytes>, LineTooLong> {
        loop {
            let newline = self.buffer[self.searched..]
                .iter()
                .position(|byte| *byte == b'\n')
                .map(|position| self.searched + position);
            let length = newline.unwrap_or(self.buffer.len());
            if length > self.limit {
                return Err(LineTooLong);
            }
            if newline.is_none() {
                self.searched = length;
                return Ok(None);
            }
            self.searched = 0;
            let line = self.buffer.split_to(length).freeze();
            self.buffer.advance(1);
            if !line.is_empty() {
                return Ok(Some(line));
            }
        }
    }
}

/// Turns one message into a line for the browser.
///
/// A server may pretty-print. A raw line break inside a JSON string is invalid JSON, so in a
/// parsed message every one is insignificant whitespace and can become a space.
pub(crate) fn to_line(message: &[u8]) -> Bytes {
    let mut line = BytesMut::with_capacity(message.len() + 1);
    line.extend(message.iter().map(|byte| match byte {
        b'\n' | b'\r' => b' ',
        byte => *byte,
    }));
    line.put_u8(b'\n');
    line.freeze()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Encodes a message as a server would write it.
    fn frame(body: &str) -> Vec<u8> {
        format!("{}{body}", header(body.len())).into_bytes()
    }

    /// Takes every complete message currently decodable.
    fn drain(decoder: &mut ServerDecoder) -> Vec<ServerFrame> {
        std::iter::from_fn(|| decoder.next().unwrap()).collect()
    }

    /// Pipes split and merge messages at any byte.
    #[test]
    fn server_messages_survive_any_split() {
        let mut stream = frame("{\"a\":1}");
        stream.extend(frame("{\"b\":\"å\"}"));
        for size in [1, 2, 7, stream.len()] {
            let mut decoder = ServerDecoder::new();
            let mut messages = Vec::new();
            for piece in stream.chunks(size) {
                decoder.push(piece);
                messages.extend(drain(&mut decoder));
            }
            // Both messages come out whole however the bytes were cut, multi-byte text too.
            assert_eq!(
                messages,
                [
                    ServerFrame::Message(Bytes::from_static(b"{\"a\":1}")),
                    ServerFrame::Message(Bytes::from("{\"b\":\"å\"}")),
                ]
            );
        }
    }

    /// Servers may send other headers and any case.
    #[test]
    fn other_headers_are_ignored() {
        let mut decoder = ServerDecoder::new();
        decoder.push(b"Content-Type: x\r\ncontent-length: 2\r\n\r\n{}");
        // The length is found whatever surrounds it.
        assert_eq!(
            decoder.next().unwrap(),
            Some(ServerFrame::Message(Bytes::from_static(b"{}")))
        );
    }

    /// An oversized message is skipped as it arrives and the next one is still read.
    #[test]
    fn oversized_server_message_is_skipped_without_buffering() {
        let mut decoder = ServerDecoder::new();
        let length = MAX_MESSAGE_BYTES + 1;
        decoder.push(header(length).as_bytes());
        let piece = vec![b'x'; 1024 * 1024];
        let mut left = length;
        while left > 0 {
            let size = left.min(piece.len());
            decoder.push(&piece[..size]);
            left -= size;
            let frames = drain(&mut decoder);
            // Skipped bytes never accumulate, which is the point of the bound.
            assert!(decoder.buffer.is_empty());
            if left == 0 {
                // The caller learns that something was lost.
                assert_eq!(frames, [ServerFrame::Oversized(length)]);
            }
        }
        decoder.push(&frame("{}"));
        // The stream stays in step after the skipped body.
        assert_eq!(drain(&mut decoder).len(), 1);
    }

    /// Output that is not LSP ends decoding instead of waiting forever.
    #[test]
    fn text_on_stdout_is_an_error() {
        let mut decoder = ServerDecoder::new();
        decoder.push(b"Usage: tsc [options]\r\n\r\n");
        // Help text has no length header.
        assert_eq!(decoder.next(), Err(NotLsp));
        let mut decoder = ServerDecoder::new();
        decoder.push(&vec![b'x'; MAX_HEADER_BYTES + 1]);
        // Endless output without a header end must not be buffered.
        assert_eq!(decoder.next(), Err(NotLsp));
    }

    /// Frame boundaries mean nothing to the browser's line stream.
    #[test]
    fn lines_survive_any_split() {
        let stream = b"{\"a\":1}\n\n{\"b\":2}\n{\"c\"";
        for size in [1, 3, stream.len()] {
            let mut decoder = LineDecoder::new();
            let mut lines = Vec::new();
            for piece in stream.chunks(size) {
                decoder.push(piece);
                lines.extend(std::iter::from_fn(|| decoder.next().unwrap()));
            }
            // Complete lines come out once, blank ones are skipped, the rest waits.
            assert_eq!(lines, [&b"{\"a\":1}"[..], &b"{\"b\":2}"[..]]);
        }
    }

    /// A message without an end cannot grow the buffer past the limit.
    #[test]
    fn long_lines_are_refused_with_and_without_newline() {
        for tail in [&b""[..], &b"\n"[..]] {
            let mut decoder = LineDecoder::with_limit(4);
            decoder.push(b"12345");
            decoder.push(tail);
            // The limit applies whether or not the newline has arrived.
            assert_eq!(decoder.next(), Err(LineTooLong));
        }
        let mut decoder = LineDecoder::with_limit(4);
        decoder.push(b"1234\n");
        // A message of exactly the limit passes.
        assert_eq!(decoder.next().unwrap().as_deref(), Some(&b"1234"[..]));
    }

    /// Pretty-printed messages still become one line with the same meaning.
    #[test]
    fn pretty_printed_messages_become_one_line() {
        let line = to_line(b"{\r\n  \"a\": \"x\\ny\"\n}");
        // Only the final newline is left.
        assert_eq!(line.iter().filter(|byte| **byte == b'\n').count(), 1);
        // The escaped newline inside the string is untouched.
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&line).unwrap(),
            serde_json::json!({"a": "x\ny"})
        );
    }
}
