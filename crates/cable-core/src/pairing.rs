//! Pairing code generation and verification.

use rand::Rng;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use parking_lot::Mutex;

const CODE_ALPHABET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

pub fn generate_pairing_code() -> String {
    let mut rng = rand::thread_rng();
    (0..6)
        .map(|_| {
            let idx = rng.gen_range(0..CODE_ALPHABET.len());
            CODE_ALPHABET[idx] as char
        })
        .collect()
}

pub fn hash_secret(code: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(code.trim().to_uppercase().as_bytes());
    hasher.update(b"|cable-talk-v1");
    format!("{:x}", hasher.finalize())
}

pub fn verify_pairing_code(expected: &str, provided: &str) -> bool {
    expected.trim().eq_ignore_ascii_case(provided.trim())
}

#[derive(Debug, Default)]
pub struct PairingState {
    inner: Mutex<Inner>,
}

#[derive(Debug, Default)]
struct Inner {
    /// peer_id -> accepted code hash (pinned after first trust)
    trusted: HashMap<String, String>,
    active_code: Option<String>,
}

impl PairingState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set_active_code(&self, code: String) {
        self.inner.lock().active_code = Some(code);
    }

    pub fn active_code(&self) -> Option<String> {
        self.inner.lock().active_code.clone()
    }

    pub fn rotate_code(&self) -> String {
        let code = generate_pairing_code();
        self.set_active_code(code.clone());
        code
    }

    pub fn try_pair(&self, peer_id: &str, code: &str) -> bool {
        let mut g = self.inner.lock();
        if let Some(hash) = g.trusted.get(peer_id) {
            return hash == &hash_secret(code) || g.active_code.as_ref().is_some_and(|c| verify_pairing_code(c, code));
        }
        let ok = g
            .active_code
            .as_ref()
            .is_some_and(|c| verify_pairing_code(c, code));
        if ok {
            g.trusted.insert(peer_id.to_string(), hash_secret(code));
        }
        ok
    }

    pub fn is_trusted(&self, peer_id: &str) -> bool {
        self.inner.lock().trusted.contains_key(peer_id)
    }

    pub fn pin_peer(&self, peer_id: &str, code: &str) {
        self.inner
            .lock()
            .trusted
            .insert(peer_id.to_string(), hash_secret(code));
    }
}
