use cable_core::{
    DiscoveryService, PairingState, SharedClock, SignalingConfig, SignalingServer,
    DEFAULT_SIGNALING_PORT,
};
use parking_lot::RwLock;
use std::net::{Ipv4Addr, SocketAddr};
use std::sync::Arc;
use uuid::Uuid;

pub struct AppState {
    pub peer_id: String,
    pub display_name: String,
    pub pairing: Arc<PairingState>,
    pub clock: Arc<SharedClock>,
    pub discovery: Arc<RwLock<Option<Arc<DiscoveryService>>>>,
    pub host_running: Arc<RwLock<bool>>,
    pub host_port: Arc<RwLock<u16>>,
    signaling_abort: Arc<RwLock<Option<tokio::sync::watch::Sender<bool>>>>,
}

impl AppState {
    pub fn new() -> Self {
        let peer_id = Uuid::new_v4().to_string();
        let display_name = hostname::get()
            .ok()
            .and_then(|h| h.into_string().ok())
            .unwrap_or_else(|| "cable-peer".into());
        let pairing = Arc::new(PairingState::new());
        pairing.rotate_code();

        Self {
            peer_id,
            display_name,
            pairing,
            clock: Arc::new(SharedClock::new()),
            discovery: Arc::new(RwLock::new(None)),
            host_running: Arc::new(RwLock::new(false)),
            host_port: Arc::new(RwLock::new(DEFAULT_SIGNALING_PORT)),
            signaling_abort: Arc::new(RwLock::new(None)),
        }
    }

    pub fn bootstrap_discovery(&self) {
        match DiscoveryService::new() {
            Ok(svc) => {
                let svc = Arc::new(svc);
                if let Err(e) = svc.browse() {
                    tracing::warn!("mDNS browse failed: {e:#}");
                }
                *self.discovery.write() = Some(svc);
            }
            Err(e) => tracing::warn!("mDNS init failed (firewall/permissions?): {e:#}"),
        }
    }

    pub async fn start_host(&self, port: Option<u16>) -> Result<u16, String> {
        if *self.host_running.read() {
            return Ok(*self.host_port.read());
        }
        let port = port.unwrap_or(DEFAULT_SIGNALING_PORT);
        let bind = SocketAddr::from((Ipv4Addr::UNSPECIFIED, port));
        let pairing = self.pairing.clone();
        let server = SignalingServer::new(SignalingConfig {
            bind,
            pairing,
            require_pair: true,
        });

        let (tx, mut rx) = tokio::sync::watch::channel(false);
        *self.signaling_abort.write() = Some(tx);
        *self.host_port.write() = port;
        *self.host_running.write() = true;

        // Advertise on mDNS
        if let Some(disc) = self.discovery.read().clone() {
            let name = format!("CableTalk-{}", &self.display_name);
            if let Err(e) = disc.advertise(&name, &self.peer_id, port) {
                tracing::warn!("mDNS advertise failed: {e:#}");
            }
        }

        tokio::spawn(async move {
            tokio::select! {
                res = server.run() => {
                    if let Err(e) = res {
                        tracing::error!("signaling server error: {e:#}");
                    }
                }
                _ = rx.changed() => {
                    tracing::info!("signaling server stop requested");
                }
            }
        });

        // Brief settle so the listener is bound before the local UI connects.
        tokio::time::sleep(std::time::Duration::from_millis(120)).await;
        Ok(port)
    }

    pub fn stop_host(&self) {
        if let Some(tx) = self.signaling_abort.write().take() {
            let _ = tx.send(true);
        }
        *self.host_running.write() = false;
    }
}
