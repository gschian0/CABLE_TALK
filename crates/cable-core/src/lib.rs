//! CABLE_TALK core library: signaling, pairing, clock sync helpers, framing.

pub mod clock;
pub mod discovery;
pub mod framing;
pub mod pairing;
pub mod signaling;

pub use clock::{ClockSample, SharedClock};
pub use discovery::{DiscoveredPeer, DiscoveryService};
pub use framing::{ChunkHeader, FileTransferMeta, FRAME_MAGIC};
pub use pairing::{generate_pairing_code, verify_pairing_code, PairingState};
pub use signaling::{SignalingConfig, SignalingServer};

pub const PROTOCOL_VERSION: u32 = 1;
pub const DEFAULT_SIGNALING_PORT: u16 = 7842;
pub const SERVICE_TYPE: &str = "_cabletalk._tcp.local.";
