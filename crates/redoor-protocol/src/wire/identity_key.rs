//! Identity keys of the server and of every agent.
//!
//! The agent token is one secret shared by all of a user's agents, so whoever has it could
//! add a device, pose as an existing one or pose as the server. Each side therefore also has
//! an ed25519 key of its own that never leaves its machine, and signs the handshake with it:
//!
//! 1. The server signs both nonces in its `101` answer, so the agent can check that it talks to
//!    the server it already knows before it sends anything about itself.
//! 2. The agent signs both nonces, its device id and the server key it saw in its `hello`, so
//!    the server knows which key speaks for the id, and a signature made for one server is
//!    useless at another.
//!
//! Signatures cover only the handshake. Someone who controls the traffic between the two, such
//! as a compromised reverse proxy, can pass the handshake through and change what follows it;
//! only TLS all the way to the server prevents that.

use super::agent_auth::{HandshakeNonces, to_hex};
use crate::ids::AgentId;
use aws_lc_rs::signature::{ED25519, Ed25519KeyPair, KeyPair, UnparsedPublicKey};
use base64::Engine;
use base64::engine::general_purpose::STANDARD_NO_PAD;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fmt;

/// Upgrade response header carrying the server's public key.
pub const SERVER_KEY_HEADER: &str = "x-redoor-server-key";
/// Upgrade response header carrying the server's signature over both nonces.
pub const SERVER_SIGNATURE_HEADER: &str = "x-redoor-server-signature";

/// Length of an ed25519 seed and of a public key.
pub const KEY_BYTES: usize = 32;
/// Length of an ed25519 signature.
const SIGNATURE_BYTES: usize = 64;

/// Domain-separation label of the server's signature.
const SERVER_LABEL: &str = "redoor server identity";
/// Domain-separation label of the agent's signature.
const AGENT_LABEL: &str = "redoor agent identity";

/// What the server signs: the label and both nonces, one per line.
fn server_message(nonces: &HandshakeNonces) -> String {
    format!(
        "{SERVER_LABEL}\n{}\n{}",
        nonces.agent.as_str(),
        nonces.server.as_str()
    )
}

/// What the agent signs: the label, both nonces, the server key it saw and its device id, one
/// per line. The id comes last because it is the only part without a fixed length, so no id
/// can make two different handshakes encode the same.
fn agent_message(
    nonces: &HandshakeNonces,
    server_key: &IdentityPublicKey,
    agent_id: &AgentId,
) -> String {
    format!(
        "{AGENT_LABEL}\n{}\n{}\n{server_key}\n{agent_id}",
        nonces.agent.as_str(),
        nonces.server.as_str()
    )
}

/// Decodes lowercase hex of exactly `N` bytes, the only form this protocol sends.
fn from_hex<const N: usize>(value: &str) -> Option<[u8; N]> {
    let digits = value.as_bytes();
    if digits.len() != N * 2 {
        return None;
    }
    let digit = |byte: u8| match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        _ => None,
    };
    let mut bytes = [0; N];
    for (byte, [high, low]) in bytes.iter_mut().zip(digits.as_chunks::<2>().0) {
        *byte = (digit(*high)? << 4) | digit(*low)?;
    }
    Some(bytes)
}

/// The private key of a server or an agent.
pub struct IdentityKey(Ed25519KeyPair);

impl fmt::Debug for IdentityKey {
    /// Shows only the public half, so a debug log cannot leak the key.
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_tuple("IdentityKey")
            .field(&self.public_key())
            .finish()
    }
}

impl IdentityKey {
    /// The key of `seed`, which is what is stored on disk.
    pub fn from_seed(seed: &[u8; KEY_BYTES]) -> Self {
        Self(Ed25519KeyPair::from_seed_unchecked(seed).expect("a seed of 32 bytes is a valid key"))
    }

    /// Parses the stored form written by [`Self::encode_seed`].
    pub fn parse_seed(value: &str) -> Option<Self> {
        from_hex(value).map(|seed| Self::from_seed(&seed))
    }

    /// The stored form of `seed`.
    pub fn encode_seed(seed: &[u8; KEY_BYTES]) -> String {
        to_hex(seed)
    }

    /// The public half, which the other side knows this one by.
    pub fn public_key(&self) -> IdentityPublicKey {
        IdentityPublicKey(
            self.0
                .public_key()
                .as_ref()
                .try_into()
                .expect("ed25519 public keys have 32 bytes"),
        )
    }

    /// The server's signature over a handshake, in the hex form of its header.
    pub fn sign_as_server(&self, nonces: &HandshakeNonces) -> String {
        to_hex(self.0.sign(server_message(nonces).as_bytes()).as_ref())
    }

    /// The agent's signature over a handshake with the server that presented `server_key`, in
    /// the hex form of the `hello`.
    pub fn sign_as_agent(
        &self,
        nonces: &HandshakeNonces,
        server_key: &IdentityPublicKey,
        agent_id: &AgentId,
    ) -> String {
        let message = agent_message(nonces, server_key, agent_id);
        to_hex(self.0.sign(message.as_bytes()).as_ref())
    }
}

/// The public key of a server or an agent; lowercase hex on the wire and on disk.
#[derive(Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct IdentityPublicKey([u8; KEY_BYTES]);

impl IdentityPublicKey {
    /// Parses the hex form, for the server's header.
    pub fn parse(value: &str) -> Option<Self> {
        from_hex(value).map(Self)
    }

    /// The short form people compare.
    pub fn fingerprint(&self) -> Fingerprint {
        Fingerprint(format!(
            "{FINGERPRINT_PREFIX}{}",
            STANDARD_NO_PAD.encode(Sha256::digest(self.0))
        ))
    }

    /// Whether `signature` is this server key's signature over the handshake.
    pub fn signed_as_server(&self, nonces: &HandshakeNonces, signature: &str) -> bool {
        self.verifies(&server_message(nonces), signature)
    }

    /// Whether `signature` is this agent key's signature over the handshake for `agent_id` with
    /// the server that presented `server_key`.
    pub fn signed_as_agent(
        &self,
        nonces: &HandshakeNonces,
        server_key: &IdentityPublicKey,
        agent_id: &AgentId,
        signature: &str,
    ) -> bool {
        self.verifies(&agent_message(nonces, server_key, agent_id), signature)
    }

    /// Checks one hex signature over `message`.
    fn verifies(&self, message: &str, signature: &str) -> bool {
        from_hex::<SIGNATURE_BYTES>(signature).is_some_and(|signature| {
            UnparsedPublicKey::new(&ED25519, &self.0)
                .verify(message.as_bytes(), &signature)
                .is_ok()
        })
    }
}

impl fmt::Display for IdentityPublicKey {
    /// The hex form used on the wire.
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&to_hex(&self.0))
    }
}

impl fmt::Debug for IdentityPublicKey {
    /// Shows the fingerprint, which is what logs and the UI name keys by.
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.fingerprint().as_str())
    }
}

impl From<IdentityPublicKey> for String {
    /// The hex form used on the wire.
    fn from(key: IdentityPublicKey) -> Self {
        key.to_string()
    }
}

impl TryFrom<String> for IdentityPublicKey {
    type Error = &'static str;

    /// Refuses anything but the exact hex form.
    fn try_from(value: String) -> Result<Self, Self::Error> {
        Self::parse(&value).ok_or("a public key must be 64 lowercase hex digits")
    }
}

/// Names the hash like ssh does, so the value is recognizable.
const FINGERPRINT_PREFIX: &str = "SHA256:";

/// `SHA256:` and the unpadded base64 SHA-256 of a public key, the form ssh shows.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(try_from = "String")]
pub struct Fingerprint(String);

impl Fingerprint {
    /// The text form.
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for Fingerprint {
    /// The text form.
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl std::str::FromStr for Fingerprint {
    type Err = String;

    /// Accepts only a complete fingerprint, so a shortened or mistyped one in a config is an
    /// error at startup instead of a server that can never match.
    fn from_str(value: &str) -> Result<Self, Self::Err> {
        value
            .strip_prefix(FINGERPRINT_PREFIX)
            .and_then(|digest| STANDARD_NO_PAD.decode(digest).ok())
            .filter(|digest| digest.len() == KEY_BYTES)
            .map(|_| Self(value.to_string()))
            .ok_or_else(|| {
                format!("'{value}' is not a key fingerprint; expected SHA256: and 43 base64 characters, as the server logs it at startup")
            })
    }
}

impl TryFrom<String> for Fingerprint {
    type Error = String;

    /// Lets a config file error name the line of a mistyped fingerprint.
    fn try_from(value: String) -> Result<Self, Self::Error> {
        value.parse()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wire::agent_auth::HandshakeNonce;

    /// Fixed nonces, so the encodings can be compared with other implementations.
    fn nonces() -> HandshakeNonces {
        HandshakeNonces {
            agent: HandshakeNonce::parse(&"ab".repeat(32)).unwrap(),
            server: HandshakeNonce::parse(&"cd".repeat(32)).unwrap(),
        }
    }

    /// A deterministic key per number.
    fn key(number: u8) -> IdentityKey {
        IdentityKey::from_seed(&[number; KEY_BYTES])
    }

    /// Verifies the derivation, fingerprint and signed text against fixed values, which the
    /// TypeScript test agents must reproduce byte for byte.
    #[test]
    fn encodings_are_stable() {
        // RFC 8032 test vector 1, so the stored seed keeps meaning the same key.
        let seed = "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60";
        let key = IdentityKey::parse_seed(seed).unwrap();
        let public = "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a";
        assert_eq!(key.public_key().to_string(), public);
        // A reloaded key must be the same key, or every restart would change the identity.
        assert_eq!(IdentityKey::encode_seed(&from_hex(seed).unwrap()), seed);
        // Computed outside this code, so the form users compare cannot change unnoticed.
        assert_eq!(
            key.public_key().fingerprint().as_str(),
            "SHA256:If4x36FUomFia/hUBG/SJxt77UtqvkWqWId+9H+XIbk"
        );
        let id = AgentId::parse("dev_aaaaaaaaaaaaaaaaaaaa").unwrap();
        // Label, agent nonce, server nonce, server key and id, separated by newlines.
        assert_eq!(
            agent_message(&nonces(), &key.public_key(), &id),
            format!(
                "redoor agent identity\n{}\n{}\n{public}\n{id}",
                "ab".repeat(32),
                "cd".repeat(32)
            )
        );
        assert_eq!(
            server_message(&nonces()),
            format!(
                "redoor server identity\n{}\n{}",
                "ab".repeat(32),
                "cd".repeat(32)
            )
        );
    }

    /// Verifies a signature is only good for its key, its handshake, its id and its server.
    #[test]
    fn signatures_are_bound_to_the_handshake() {
        let (server, agent) = (key(1), key(2));
        let id = AgentId::generate();
        let signature = server.sign_as_server(&nonces());
        assert!(server.public_key().signed_as_server(&nonces(), &signature));
        // Another key cannot have made it.
        assert!(!agent.public_key().signed_as_server(&nonces(), &signature));
        let mut other = nonces();
        other.agent = HandshakeNonce::generate();
        // A recorded answer is useless for another agent nonce.
        assert!(!server.public_key().signed_as_server(&other, &signature));

        let seen = server.public_key();
        let hello = agent.sign_as_agent(&nonces(), &seen, &id);
        let public = agent.public_key();
        assert!(public.signed_as_agent(&nonces(), &seen, &id, &hello));
        // The signature speaks for one device id only.
        assert!(!public.signed_as_agent(&nonces(), &seen, &AgentId::generate(), &hello));
        // A fake server cannot pass a signature made for its own key on to the real one.
        assert!(!public.signed_as_agent(&nonces(), &key(3).public_key(), &id, &hello));
        // One side's signature can never be used as the other's.
        assert!(!public.signed_as_server(&nonces(), &hello));
        // Malformed input is refused rather than panicking.
        for malformed in ["", "zz", &hello[2..], &hello.to_uppercase()] {
            assert!(!public.signed_as_agent(&nonces(), &seen, &id, malformed));
        }
    }

    /// Verifies only complete keys and fingerprints are accepted from peers and configs.
    #[test]
    fn parsing_accepts_only_the_generated_forms() {
        let public = key(1).public_key();
        assert_eq!(IdentityPublicKey::parse(&public.to_string()), Some(public));
        assert_eq!(IdentityPublicKey::parse("ab"), None);
        assert_eq!(
            IdentityPublicKey::parse(&public.to_string().to_uppercase()),
            None
        );
        let fingerprint = public.fingerprint();
        assert_eq!(fingerprint.as_str().parse(), Ok(fingerprint.clone()));
        // A truncated fingerprint would otherwise only show up as a server that never matches.
        assert!(fingerprint.as_str()[..20].parse::<Fingerprint>().is_err());
        assert!("MD5:abc".parse::<Fingerprint>().is_err());
        // A key in a debug log must not reveal the private half.
        assert_eq!(
            format!("{:?}", key(1)),
            format!("IdentityKey({fingerprint})")
        );
    }
}
