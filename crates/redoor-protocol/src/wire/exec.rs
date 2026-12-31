//! Execution requests and events shared by HTTP consumers and agent workers.
//!
//! Between the agent and the server only the final event is an [`ExecEvent`], sent as the
//! command's result. Output travels before it as raw bytes in stream frames, and the server
//! turns it into output events for HTTP consumers.

use serde::{Deserialize, Serialize};
use specta::Type;

/// Keeps argv separate from environment so execution never implies shell parsing.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct ExecRequest {
    pub argv: Vec<String>,
    pub cwd: Option<String>,
    #[serde(default)]
    pub env: std::collections::BTreeMap<String, String>,
    #[specta(type = Option<specta_typescript::Number>)]
    pub timeout_ms: Option<u64>,
}

impl ExecRequest {
    /// Rejects invalid process inputs before accepting remote work.
    pub fn validate(&self) -> Result<(), String> {
        if self.argv.first().is_none_or(|arg| arg.is_empty())
            || self.argv.iter().any(|arg| arg.contains('\0'))
        {
            return Err("argv requires a nonempty command and cannot contain NUL".into());
        }
        if self
            .cwd
            .as_ref()
            .is_some_and(|cwd| !cwd.starts_with('/') || cwd.contains('\0'))
        {
            return Err("cwd must be an absolute remote path without NUL".into());
        }
        if self
            .env
            .iter()
            .any(|(key, value)| key.is_empty() || key.contains(['=', '\0']) || value.contains('\0'))
        {
            return Err(
                "environment requires nonempty keys without '=' or NUL, and values without NUL"
                    .into(),
            );
        }
        if self
            .timeout_ms
            .is_some_and(|ms| ms == 0 || ms > 31_536_000_000)
        {
            return Err("timeout must be positive and at most 365 days".into());
        }
        Ok(())
    }
}

/// One execution event of the NDJSON body the server answers HTTP consumers with.
///
/// Output bytes travel as standard padded base64 strings: like a byte array they are
/// binary-safe and keep UTF-8 sequences split across reads intact, but they cost about 1.33×
/// the output size instead of the ~3.5× of a JSON number array.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ExecEvent {
    Stdout {
        #[serde(with = "base64_data")]
        #[specta(type = String)]
        data: Vec<u8>,
    },
    Stderr {
        #[serde(with = "base64_data")]
        #[specta(type = String)]
        data: Vec<u8>,
    },
    Exit {
        code: Option<i32>,
        signal: Option<i32>,
    },
    TimedOut,
    Canceled,
    Error {
        message: String,
    },
}

/// Serde adapter that writes output bytes as a standard padded base64 string.
mod base64_data {
    use base64::{Engine, display::Base64Display, engine::general_purpose::STANDARD};
    use serde::{Deserialize, Deserializer, Serializer};

    /// Streams the encoding into the serializer so no intermediate `String` is allocated.
    pub(super) fn serialize<S: Serializer>(data: &[u8], serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(&Base64Display::new(data, &STANDARD))
    }

    /// Decodes the base64 string back into raw bytes; the old number-array format is not
    /// accepted.
    pub(super) fn deserialize<'de, D: Deserializer<'de>>(
        deserializer: D,
    ) -> Result<Vec<u8>, D::Error> {
        let encoded = String::deserialize(deserializer)?;
        STANDARD
            .decode(encoded.as_bytes())
            .map_err(serde::de::Error::custom)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Verifies output is a standard padded base64 string that decodes back losslessly.
    #[test]
    fn output_data_is_padded_standard_base64() {
        let event = ExecEvent::Stdout {
            data: vec![0xfb, 0xff, b'h', b'i'],
        };
        let json = serde_json::to_string(&event).unwrap();
        // The standard alphabet uses `+`/`/` and pads to a multiple of four characters.
        assert_eq!(json, r#"{"type":"stdout","data":"+/9oaQ=="}"#);
        let decoded: ExecEvent = serde_json::from_str(&json).unwrap();
        // Binary bytes survive the round trip unchanged.
        assert!(matches!(decoded, ExecEvent::Stdout { data } if data == [0xfb, 0xff, b'h', b'i']));
    }

    /// Verifies the retired number-array encoding is rejected instead of misread.
    #[test]
    fn number_array_data_is_rejected() {
        // No compatibility is kept, so the old format must fail loudly.
        assert!(
            serde_json::from_str::<ExecEvent>(r#"{"type":"stdout","data":[104,105]}"#).is_err()
        );
    }
}
