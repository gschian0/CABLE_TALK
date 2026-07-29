use crate::state::AppState;
use cable_core::DiscoveredPeer;
use serde::Serialize;
use tauri::State;

#[derive(Serialize)]
pub struct Identity {
    pub peer_id: String,
    pub name: String,
    pub pairing_code: Option<String>,
    pub host_running: bool,
    pub host_port: u16,
}

#[derive(Serialize)]
pub struct ClockSnapshot {
    pub local_now_ms: f64,
    pub cable_now_ms: f64,
    pub offset_ms: f64,
    pub rtt_ms: f64,
}

#[derive(Serialize)]
pub struct LocalAddress {
    pub ip: String,
    pub iface: String,
    pub is_link_local: bool,
    pub is_private: bool,
    pub is_thunderbolt: bool,
    pub hint: String,
}

#[tauri::command]
pub fn get_identity(state: State<'_, AppState>) -> Identity {
    Identity {
        peer_id: state.peer_id.clone(),
        name: state.display_name.clone(),
        pairing_code: state.pairing.active_code(),
        host_running: *state.host_running.read(),
        host_port: *state.host_port.read(),
    }
}

#[tauri::command]
pub async fn host_session(state: State<'_, AppState>, port: Option<u16>) -> Result<u16, String> {
    state.start_host(port).await
}

#[tauri::command]
pub fn stop_host(state: State<'_, AppState>) {
    state.stop_host();
}

#[tauri::command]
pub fn start_discovery(state: State<'_, AppState>) -> Result<(), String> {
    if state.discovery.read().is_none() {
        state.bootstrap_discovery();
    }
    Ok(())
}

#[tauri::command]
pub fn list_discovered_peers(state: State<'_, AppState>) -> Vec<DiscoveredPeer> {
    state
        .discovery
        .read()
        .as_ref()
        .map(|d| d.list_peers())
        .unwrap_or_default()
}

#[tauri::command]
pub fn get_pairing_code(state: State<'_, AppState>) -> Option<String> {
    state.pairing.active_code()
}

#[tauri::command]
pub fn rotate_pairing_code(state: State<'_, AppState>) -> String {
    state.pairing.rotate_code()
}

#[tauri::command]
pub fn get_local_addresses() -> Vec<LocalAddress> {
    let mut out = Vec::new();
    if let Ok(list) = local_ip_address::list_afinet_netifas() {
        for (name, ip) in list {
            push_addr(&mut out, name, ip.to_string());
        }
    }
    if out.is_empty() {
        if let Ok(ip) = local_ip_address::local_ip() {
            push_addr(&mut out, "default".into(), ip.to_string());
        }
    }
    out.sort_by(|a, b| (&a.iface, &a.ip).cmp(&(&b.iface, &b.ip)));
    out.dedup_by(|a, b| a.ip == b.ip && a.iface == b.iface);
    out
}

fn is_thunderbolt_iface(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    n.contains("thunderbolt")
        || n.contains("usb4")
        || n.contains("tb3")
        || n.contains("tb4")
        || n.starts_with("bridge") // macOS Thunderbolt Bridge is often bridge0
}

fn push_addr(out: &mut Vec<LocalAddress>, iface: String, ip: String) {
    if ip.contains(':') {
        return; // skip v6 for now in UI list
    }
    let is_link_local = ip.starts_with("169.254.");
    let is_thunderbolt = is_thunderbolt_iface(&iface);
    let is_private = ip.starts_with("10.")
        || ip.starts_with("192.168.")
        || ip.starts_with("172.16.")
        || ip.starts_with("172.17.")
        || ip.starts_with("172.18.")
        || ip.starts_with("172.19.")
        || ip.starts_with("172.2")
        || ip.starts_with("172.30.")
        || ip.starts_with("172.31.")
        || is_link_local;
    // APIPA 169.254 on Wi-Fi/Bluetooth is NOT Thunderbolt — only TB-named ifaces count.
    let hint = if is_thunderbolt {
        "thunderbolt".into()
    } else if is_link_local {
        "apipa-link-local".into()
    } else if is_private {
        "lan-private".into()
    } else {
        "other".into()
    };
    out.push(LocalAddress {
        ip,
        iface,
        is_link_local,
        is_private,
        is_thunderbolt,
        hint,
    });
}

#[tauri::command]
pub fn classify_link_hint(state: State<'_, AppState>) -> String {
    let addrs = get_local_addresses();
    if addrs.iter().any(|a| a.is_thunderbolt) {
        return "thunderbolt".into();
    }
    if addrs
        .iter()
        .any(|a| a.is_private && !a.is_link_local)
        || *state.host_running.read()
    {
        return "wifi".into();
    }
    "unknown".into()
}

#[tauri::command]
pub fn get_clock_snapshot(state: State<'_, AppState>) -> ClockSnapshot {
    ClockSnapshot {
        local_now_ms: cable_core::SharedClock::local_now_ms(),
        cable_now_ms: state.clock.cable_now_ms(),
        offset_ms: state.clock.offset_ms(),
        rtt_ms: state.clock.rtt_ms(),
    }
}

#[tauri::command]
pub fn apply_clock_pong(
    state: State<'_, AppState>,
    seq: u64,
    t0: f64,
    t1: f64,
    t2: f64,
) -> ClockSnapshot {
    state.clock.apply_pong(seq, t0, t1, t2);
    get_clock_snapshot(state)
}
