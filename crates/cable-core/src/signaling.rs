//! Local WebSocket signaling server for SDP/ICE exchange.

use crate::pairing::PairingState;
use anyhow::Result;
use futures_util::{SinkExt, StreamExt};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::broadcast;
use tokio_tungstenite::{accept_async, tungstenite::Message};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum WireMessage {
    Hello {
        #[serde(rename = "peerId", alias = "peer_id")]
        peer_id: String,
        name: String,
        role: String,
    },
    Ready {
        #[serde(rename = "peerId", alias = "peer_id")]
        peer_id: String,
    },
    Offer {
        sdp: String,
        from: String,
    },
    Answer {
        sdp: String,
        from: String,
    },
    Ice {
        candidate: String,
        #[serde(default, rename = "sdpMid", alias = "sdp_mid")]
        sdp_mid: Option<String>,
        #[serde(default, rename = "sdpMLineIndex", alias = "sdp_m_line_index")]
        sdp_m_line_index: Option<u32>,
        from: String,
    },
    Pair {
        code: String,
        from: String,
    },
    PairOk {
        from: String,
    },
    PairFail {
        reason: String,
    },
    Bye {
        from: String,
    },
    Error {
        message: String,
    },
    /// Server → clients: room state
    Peers {
        peers: Vec<String>,
    },
}

#[derive(Clone)]
pub struct SignalingConfig {
    pub bind: SocketAddr,
    pub pairing: Arc<PairingState>,
    pub require_pair: bool,
}

struct Hub {
    tx: broadcast::Sender<String>,
    peers: Mutex<HashMap<String, String>>, // peer_id -> name
}

pub struct SignalingServer {
    config: SignalingConfig,
    hub: Arc<Hub>,
}

impl SignalingServer {
    pub fn new(config: SignalingConfig) -> Self {
        let (tx, _) = broadcast::channel(256);
        Self {
            config,
            hub: Arc::new(Hub {
                tx,
                peers: Mutex::new(HashMap::new()),
            }),
        }
    }

    pub fn local_addr_hint(&self) -> SocketAddr {
        self.config.bind
    }

    pub async fn run(self) -> Result<()> {
        let listener = TcpListener::bind(self.config.bind).await?;
        tracing::info!("signaling listening on {}", self.config.bind);

        loop {
            let (stream, addr) = listener.accept().await?;
            let hub = self.hub.clone();
            let pairing = self.config.pairing.clone();
            let require_pair = self.config.require_pair;
            tokio::spawn(async move {
                if let Err(e) = handle_conn(stream, addr, hub, pairing, require_pair).await {
                    tracing::warn!("conn {addr} ended: {e:#}");
                }
            });
        }
    }
}

async fn handle_conn(
    stream: TcpStream,
    addr: SocketAddr,
    hub: Arc<Hub>,
    pairing: Arc<PairingState>,
    require_pair: bool,
) -> Result<()> {
    let ws = accept_async(stream).await?;
    let (mut sink, mut stream) = ws.split();
    let mut rx = hub.tx.subscribe();
    let mut peer_id: Option<String> = None;
    let mut paired = !require_pair;

    loop {
        tokio::select! {
            msg = stream.next() => {
                match msg {
                    Some(Ok(Message::Text(text))) => {
                        let parsed: Result<WireMessage, _> = serde_json::from_str(&text);
                        match parsed {
                            Ok(WireMessage::Hello { peer_id: id, name, role }) => {
                                peer_id = Some(id.clone());
                                // Host owns this signaling server — allow SDP/ICE without pairing itself.
                                if role.eq_ignore_ascii_case("host") {
                                    paired = true;
                                }
                                hub.peers.lock().insert(id.clone(), name);
                                let peers: Vec<String> = hub.peers.lock().keys().cloned().collect();
                                let _ = hub.tx.send(serde_json::to_string(&WireMessage::Peers { peers })?);
                                // echo ready
                                let ready = serde_json::to_string(&WireMessage::Ready { peer_id: id })?;
                                sink.send(Message::Text(ready.into())).await?;
                            }
                            Ok(WireMessage::Pair { code, from }) => {
                                if pairing.try_pair(&from, &code) {
                                    paired = true;
                                    let ok = serde_json::to_string(&WireMessage::PairOk {
                                        from: from.clone(),
                                    })?;
                                    // Guest must receive pair-ok on their own socket; broadcast
                                    // alone is filtered out because from == guest peer id.
                                    sink.send(Message::Text(ok.clone().into())).await?;
                                    let _ = hub.tx.send(ok);
                                } else {
                                    let fail = serde_json::to_string(&WireMessage::PairFail {
                                        reason: "invalid pairing code".into(),
                                    })?;
                                    sink.send(Message::Text(fail.into())).await?;
                                }
                            }
                            Ok(m) => {
                                if !paired && matches!(m, WireMessage::Offer { .. } | WireMessage::Answer { .. } | WireMessage::Ice { .. }) {
                                    tracing::warn!(
                                        "dropping SDP/ICE from {addr} — not paired yet"
                                    );
                                    let fail = serde_json::to_string(&WireMessage::Error {
                                        message: "pair required before SDP/ICE".into(),
                                    })?;
                                    sink.send(Message::Text(fail.into())).await?;
                                    continue;
                                }
                                // Relay to others
                                let _ = hub.tx.send(serde_json::to_string(&m)?);
                            }
                            Err(e) => {
                                tracing::debug!("bad json from {addr}: {e}");
                            }
                        }
                    }
                    Some(Ok(Message::Ping(p))) => {
                        sink.send(Message::Pong(p)).await?;
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Err(e)) => return Err(e.into()),
                    _ => {}
                }
            }
            Ok(relay) = rx.recv() => {
                // Successful pairing unlocks SDP/ICE on every connection in the room.
                if relay.contains("\"type\":\"pair-ok\"") {
                    paired = true;
                }
                if let Some(pid) = &peer_id {
                    // Skip own SDP/ICE echoes; pair-ok for self is delivered directly above.
                    if relay.contains(&format!("\"from\":\"{pid}\""))
                        && !relay.contains("\"type\":\"pair-ok\"")
                    {
                        continue;
                    }
                }
                sink.send(Message::Text(relay.into())).await?;
            }
        }
    }

    if let Some(id) = peer_id {
        hub.peers.lock().remove(&id);
        let _ = hub.tx.send(serde_json::to_string(&WireMessage::Bye { from: id })?);
    }
    Ok(())
}
