//! Binary framing for file/data transfers.

use serde::{Deserialize, Serialize};

pub const FRAME_MAGIC: &[u8; 4] = b"CTLK";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileTransferMeta {
    pub transfer_id: String,
    pub name: String,
    pub size: u64,
    pub mime: String,
    pub chunk_size: u32,
    pub checksum: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChunkHeader {
    pub transfer_id: String,
    pub index: u32,
    pub offset: u64,
    pub byte_length: u32,
}

/// Encode a length-prefixed JSON header followed by optional binary payload.
pub fn encode_frame(header_json: &str, payload: &[u8]) -> Vec<u8> {
    let header = header_json.as_bytes();
    let mut out = Vec::with_capacity(4 + 4 + header.len() + payload.len());
    out.extend_from_slice(FRAME_MAGIC);
    out.extend_from_slice(&(header.len() as u32).to_be_bytes());
    out.extend_from_slice(header);
    out.extend_from_slice(payload);
    out
}

/// Decode a frame; returns (header_json, payload).
pub fn decode_frame(bytes: &[u8]) -> Option<(String, Vec<u8>)> {
    if bytes.len() < 8 {
        return None;
    }
    if &bytes[0..4] != FRAME_MAGIC {
        return None;
    }
    let header_len = u32::from_be_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]) as usize;
    if bytes.len() < 8 + header_len {
        return None;
    }
    let header = String::from_utf8(bytes[8..8 + header_len].to_vec()).ok()?;
    let payload = bytes[8 + header_len..].to_vec();
    Some((header, payload))
}

pub fn sha256_hex(data: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(data);
    format!("{:x}", hasher.finalize())
}
