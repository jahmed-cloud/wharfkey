//! CPU and memory of running containers. CPU is measured between two samples, because
//! `podman stats` only reports the average since the container started.

use std::collections::{BTreeMap, HashMap};
use std::sync::Mutex;

use serde::Serialize;

#[derive(Debug, Clone, PartialEq)]
pub struct Sample {
    pub id: String,
    /// Seconds of processor time since the container started.
    pub cpu: Option<f64>,
    pub memory: f64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Load {
    /// 100 is one full processor core. None until there are two samples.
    pub cpu: Option<f64>,
    /// 0: the engine does not report it.
    pub memory: f64,
}

/// Go durations such as "2m39.25s", "115.4ms", "1h2m3s" -> seconds.
pub fn duration_seconds(text: &str) -> Option<f64> {
    let mut total = None;
    let mut rest = text.trim();
    while !rest.is_empty() {
        let end = rest.find(|c: char| !c.is_ascii_digit() && c != '.')?;
        let number: f64 = rest[..end].parse().ok()?;
        let units = [("ms", 1e-3), ("us", 1e-6), ("µs", 1e-6), ("μs", 1e-6), ("ns", 1e-9), ("h", 3600.0), ("m", 60.0), ("s", 1.0)];
        let (unit, seconds) = units.iter().find(|(u, _)| rest[end..].starts_with(u))?;
        total = Some(total.unwrap_or(0.0) + number * seconds);
        rest = &rest[end + unit.len()..];
    }
    total
}

/// "97.41MB", "1.2GiB" -> bytes.
pub fn size_bytes(text: &str) -> f64 {
    let text = text.trim().to_lowercase();
    let Some(end) = text.find(|c: char| !c.is_ascii_digit() && c != '.') else { return 0.0 };
    let power = match text[end..].trim_start().chars().next() {
        Some('k') => 1,
        Some('m') => 2,
        Some('g') => 3,
        Some('t') => 4,
        _ => 0,
    };
    let base: f64 = if text.contains('i') { 1024.0 } else { 1000.0 };
    text[..end].parse::<f64>().unwrap_or(0.0) * base.powi(power)
}

#[derive(Default)]
struct Memory {
    previous: HashMap<String, (f64, i64)>, // processor seconds, and when that was
    last: BTreeMap<String, Load>,
    at: i64,
}

#[derive(Default)]
pub struct Stats(Mutex<Memory>);

impl Stats {
    /// Several open tabs share one sample.
    pub fn recent(&self, now: i64) -> Option<BTreeMap<String, Load>> {
        let m = self.0.lock().unwrap();
        (now - m.at < 4000).then(|| m.last.clone())
    }

    /// rows: connection, its samples, and when they were taken.
    pub fn add(&self, rows: Vec<(String, Vec<Sample>, i64)>) -> BTreeMap<String, Load> {
        let mut m = self.0.lock().unwrap();
        let mut out = BTreeMap::new();
        let mut next = HashMap::new();
        for (conn, samples, at) in rows {
            m.at = m.at.max(at);
            for s in samples {
                let key = format!("{conn}:{}", s.id.chars().take(12).collect::<String>());
                let cpu = s.cpu.and_then(|cpu| {
                    let (before, then) = m.previous.get(&key)?;
                    let seconds = (at - then) as f64 / 1000.0;
                    (cpu >= *before && seconds > 0.5).then(|| (cpu - before) / seconds * 100.0)
                });
                if let Some(cpu) = s.cpu {
                    next.insert(key.clone(), (cpu, at));
                }
                out.insert(key, Load { cpu, memory: s.memory });
            }
        }
        m.previous = next;
        m.last = out.clone();
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn durations_and_sizes() {
        assert_eq!(duration_seconds("2m39.25s"), Some(159.25));
        assert_eq!(duration_seconds("500ms"), Some(0.5));
        assert_eq!(duration_seconds("1h0m1s"), Some(3601.0));
        assert_eq!(duration_seconds(""), None);
        assert_eq!((size_bytes("1.5MB"), size_bytes(" 1GiB "), size_bytes("0B"), size_bytes("--")), (1_500_000.0, 1_073_741_824.0, 0.0, 0.0));
    }

    #[test]
    fn cpu_is_measured_between_two_samples() {
        let stats = Stats::default();
        let sample = |cpu: f64| vec![Sample { id: "a".repeat(64), cpu: Some(cpu), memory: 0.0 }];
        let mut read = |cpu, at| stats.add(vec![("podman".into(), sample(cpu), at)])["podman:aaaaaaaaaaaa"].cpu;
        assert_eq!(read(10.0, 10_000), None, "one sample is not enough");
        assert_eq!(read(11.0, 15_000), Some(20.0), "1 s of CPU in 5 s");
        assert_eq!(read(0.2, 20_000), None, "the container was restarted");
        assert!(stats.recent(22_000).is_some() && stats.recent(25_000).is_none());
    }
}
