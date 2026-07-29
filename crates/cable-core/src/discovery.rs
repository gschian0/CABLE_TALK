//! mDNS discovery for `_cabletalk._tcp.local.`

use crate::{DEFAULT_SIGNALING_PORT, SERVICE_TYPE};
use anyhow::Result;
use mdns_sd::{ServiceDaemon, ServiceInfo};
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscoveredPeer {
    pub id: String,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub fullname: String,
}

pub struct DiscoveryService {
    daemon: ServiceDaemon,
    peers: Arc<RwLock<HashMap<String, DiscoveredPeer>>>,
    registered: RwLock<Option<String>>,
}

impl DiscoveryService {
    pub fn new() -> Result<Self> {
        let daemon = ServiceDaemon::new()?;
        Ok(Self {
            daemon,
            peers: Arc::new(RwLock::new(HashMap::new())),
            registered: RwLock::new(None),
        })
    }

    pub fn advertise(&self, instance_name: &str, peer_id: &str, port: u16) -> Result<()> {
        let host_name = format!("{}.local.", instance_name.replace(' ', "-").to_lowercase());
        let properties = [("peer_id", peer_id), ("proto", "cabletalk/1")];
        let service = ServiceInfo::new(
            SERVICE_TYPE,
            instance_name,
            &host_name,
            "",
            port,
            &properties[..],
        )?
        .enable_addr_auto();

        let fullname = service.get_fullname().to_string();
        self.daemon.register(service)?;
        *self.registered.write() = Some(fullname);
        Ok(())
    }

    pub fn browse(&self) -> Result<()> {
        let receiver = self.daemon.browse(SERVICE_TYPE)?;
        let peers = self.peers.clone();
        std::thread::spawn(move || {
            while let Ok(event) = receiver.recv() {
                match event {
                    mdns_sd::ServiceEvent::ServiceResolved(info) => {
                        let addrs: Vec<String> = info
                            .get_addresses()
                            .iter()
                            .map(|a| a.to_string())
                            .collect();
                        let host = addrs
                            .into_iter()
                            .next()
                            .unwrap_or_else(|| info.get_hostname().trim_end_matches('.').to_string());
                        let peer_id = info
                            .get_property_val_str("peer_id")
                            .unwrap_or("unknown")
                            .to_string();
                        let fullname = info.get_fullname().to_string();
                        let peer = DiscoveredPeer {
                            id: peer_id.clone(),
                            name: fullname
                                .split('.')
                                .next()
                                .unwrap_or("peer")
                                .to_string(),
                            host,
                            port: info.get_port(),
                            fullname,
                        };
                        peers.write().insert(peer_id, peer);
                    }
                    mdns_sd::ServiceEvent::ServiceRemoved(_, fullname) => {
                        peers.write().retain(|_, p| p.fullname != fullname);
                    }
                    _ => {}
                }
            }
        });
        Ok(())
    }

    pub fn list_peers(&self) -> Vec<DiscoveredPeer> {
        self.peers.read().values().cloned().collect()
    }

    pub fn wait_briefly(&self, ms: u64) {
        std::thread::sleep(Duration::from_millis(ms));
    }

    pub fn default_port() -> u16 {
        DEFAULT_SIGNALING_PORT
    }
}
