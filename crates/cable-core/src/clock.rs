//! Shared media clock: Cristian/NTP-style offset estimation.

use parking_lot::RwLock;
use std::cmp::Ordering;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Copy)]
pub struct ClockSample {
    pub seq: u64,
    pub t0: f64,
    pub t1: f64,
    pub t2: f64,
    pub rtt_ms: f64,
    pub offset_ms: f64,
}

#[derive(Debug)]
pub struct SharedClock {
    start: Instant,
    offset_ms: RwLock<f64>,
    rtt_ms: RwLock<f64>,
    samples: RwLock<Vec<ClockSample>>,
    max_samples: usize,
}

impl Default for SharedClock {
    fn default() -> Self {
        Self::new()
    }
}

impl SharedClock {
    pub fn new() -> Self {
        Self {
            start: Instant::now(),
            offset_ms: RwLock::new(0.0),
            rtt_ms: RwLock::new(0.0),
            samples: RwLock::new(Vec::new()),
            max_samples: 32,
        }
    }

    /// Local monotonic-ish wall time in milliseconds since Unix epoch.
    pub fn local_now_ms() -> f64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or(Duration::ZERO)
            .as_secs_f64()
            * 1000.0
    }

    /// Elapsed ms since this clock instance was created.
    pub fn elapsed_ms(&self) -> f64 {
        self.start.elapsed().as_secs_f64() * 1000.0
    }

    /// Estimated peer-aligned time: local + offset.
    pub fn cable_now_ms(&self) -> f64 {
        Self::local_now_ms() + *self.offset_ms.read()
    }

    pub fn offset_ms(&self) -> f64 {
        *self.offset_ms.read()
    }

    pub fn rtt_ms(&self) -> f64 {
        *self.rtt_ms.read()
    }

    /// Apply a pong: t0=sender send, t1=receiver recv, t2=sender recv of pong.
    pub fn apply_pong(&self, seq: u64, t0: f64, t1: f64, t2: f64) -> ClockSample {
        let rtt = (t2 - t0).max(0.0);
        // Offset of remote relative to local: remote_time ≈ t1, local midpoint ≈ (t0+t2)/2
        let offset = t1 - (t0 + t2) / 2.0;
        let sample = ClockSample {
            seq,
            t0,
            t1,
            t2,
            rtt_ms: rtt,
            offset_ms: offset,
        };

        {
            let mut samples = self.samples.write();
            samples.push(sample);
            if samples.len() > self.max_samples {
                let drain = samples.len() - self.max_samples;
                samples.drain(0..drain);
            }
            // Prefer lowest-RTT samples for offset (classic NTP heuristic)
            let mut ranked = samples.clone();
            ranked.sort_by(|a, b| a.rtt_ms.partial_cmp(&b.rtt_ms).unwrap_or(Ordering::Equal));
            let take = ranked.len().clamp(1, 8);
            let avg_offset: f64 =
                ranked.iter().take(take).map(|s| s.offset_ms).sum::<f64>() / take as f64;
            let avg_rtt: f64 =
                ranked.iter().take(take).map(|s| s.rtt_ms).sum::<f64>() / take as f64;
            *self.offset_ms.write() = avg_offset;
            *self.rtt_ms.write() = avg_rtt;
        }

        sample
    }

    pub fn samples(&self) -> Vec<ClockSample> {
        self.samples.read().clone()
    }
}
