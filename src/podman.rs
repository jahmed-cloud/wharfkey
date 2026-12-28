//! Podman on this PC: containers through the podman command.

use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use futures_util::future::BoxFuture;
use serde::Serialize;
use serde_json::Value;

use crate::autostart::Engine;
use crate::stats::{duration_seconds, size_bytes, Sample};
use crate::util::{is_on, pause, stop_order, clean_err, describe_port, detect_logins, first, list, text, Env, Error, Exec, Item, Ran, Result};

#[derive(Debug, Clone, Default, Serialize)]
pub struct Machine {
    #[serde(skip_serializing_if = "String::is_empty")]
    pub name: String,
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct Listing {
    pub ok: bool,
    pub installed: bool,
    pub error: String,
    pub machine: Option<Machine>,
    pub items: Vec<Item>,
}

pub struct Podman {
    exec: Exec,
    details: Mutex<HashMap<String, (Env, String, String)>>, // id -> settings and health
}

fn args(parts: &[&str]) -> Vec<String> {
    parts.iter().map(|p| p.to_string()).collect()
}

impl Podman {
    pub fn new(exec: Exec) -> Podman {
        Podman { exec, details: Mutex::default() }
    }

    async fn podman(&self, parts: &[&str], timeout_ms: u64) -> Ran {
        (self.exec)(args(parts), timeout_ms).await
    }

    pub async fn machine_state(&self) -> Machine {
        // "machine inspect --format json" does not give JSON on every version; "list" does.
        let r = self.podman(&["machine", "list", "--format", "json"], 20_000).await;
        let state = |s: &str| Machine { state: s.into(), ..Machine::default() };
        if r.not_found {
            return state("not installed");
        }
        if r.code != 0 {
            return Machine { error: Some(clean_err(&r.err)), ..state("unknown") };
        }
        let Ok(found) = serde_json::from_str::<Value>(&r.out) else { return state("unknown") };
        let machines = found.as_array().cloned().unwrap_or_default();
        let Some(m) = machines.iter().find(|m| m["Default"] == true).or(machines.first()) else { return state("not created") };
        let now = if m["Starting"] == true { "starting" } else if m["Running"] == true { "running" } else { "stopped" };
        Machine { name: text(m, "Name"), ..state(now) }
    }

    /// "restart" fixes a machine that says "running" but refuses connections (common after sleep).
    pub async fn machine_action(&self, action: &str) -> Result<()> {
        for step in if action == "restart" { vec!["stop", "start"] } else { vec![action] } {
            let r = self.podman(&["machine", step], 300_000).await;
            let said = r.both.to_lowercase();
            if r.code != 0 && !["already running", "already stopped", "not running"].iter().any(|w| said.contains(w)) {
                return Err(Error::new(first(clean_err(&r.err), &format!("podman machine {step} failed"))));
            }
        }
        self.details.lock().unwrap().clear();
        Ok(())
    }

    pub async fn list(&self) -> Listing {
        let ps = self.podman(&["ps", "-a", "--format", "json"], 30_000).await;
        if ps.not_found {
            return Listing { error: "podman is not installed".into(), machine: Some(Machine { state: "not installed".into(), ..Machine::default() }), ..Listing::default() };
        }
        let failed = |error: String, machine: Machine| Listing { installed: true, error, machine: Some(machine), ..Listing::default() };
        if ps.code != 0 {
            return failed(first(clean_err(&ps.err), "podman ps failed"), self.machine_state().await);
        }
        let out = if ps.out.trim().is_empty() { "[]" } else { &ps.out };
        let Ok(rows) = serde_json::from_str::<Value>(out) else {
            return failed("Could not read podman output".into(), self.machine_state().await);
        };
        let rows: Vec<Value> = rows.as_array().cloned().unwrap_or_default().into_iter().filter(|r| r["IsInfra"] != true).collect();
        let missing: Vec<String> = {
            let known = self.details.lock().unwrap();
            rows.iter().map(|r| text(r, "Id")).filter(|id| !known.contains_key(id)).collect()
        };
        if !missing.is_empty() {
            let mut call = args(&["inspect", "--format", "json"]);
            call.extend(missing);
            let r = (self.exec)(call, 30_000).await;
            if let (0, Ok(found)) = (r.code, serde_json::from_str::<Value>(&r.out)) {
                let mut known = self.details.lock().unwrap();
                for c in found.as_array().into_iter().flatten() {
                    // A name in Podman 5, a number before that.
                    let signal = match &c["Config"]["StopSignal"] {
                        Value::Number(n) => n.to_string(),
                        other => other.as_str().unwrap_or_default().to_string(),
                    };
                    known.insert(text(c, "Id"), (Env::from_list(list(c, "Config/Env")), text(c, "State/Health/Status"), signal));
                }
            }
        }
        let mut known = self.details.lock().unwrap();
        known.retain(|id, _| rows.iter().any(|r| r["Id"].as_str() == Some(id)));
        let none = (Env::default(), String::new(), String::new());
        let items = rows.iter().map(|r| item(r, known.get(&text(r, "Id")).unwrap_or(&none))).collect();
        Listing { ok: true, installed: true, items, ..Listing::default() }
    }

    pub async fn item_action(&self, name: &str, action: &str) -> Result<()> {
        let mut call = vec![action];
        if action == "stop" {
            call.extend(["-t", "10"]);
        }
        call.push(name);
        let result = self.done(&call, action, 180_000).await;
        if result.as_ref().is_err_and(|e| e.message.contains("paused")) {
            self.done(&["unpause", name], "unpause", 30_000).await?;
            return if action == "start" { Ok(()) } else { self.done(&call, action, 180_000).await };
        }
        result
    }

    /// A compose project lives in one pod: let podman start it in dependency order. Stopping goes by
    /// container: "podman pod stop" says OK and stops nothing once a container of the pod has ended,
    /// as a finished setup job has (seen with podman 5.8).
    pub async fn group_action(&self, members: &[Item], action: &str) -> Result<()> {
        if action == "stop" {
            return self.stop_group(members).await;
        }
        let pod = members.first().map(|m| m.pod.as_str()).filter(|p| !p.is_empty() && members.iter().all(|m| m.pod == *p));
        let mut call = if pod.is_some() { vec!["pod", action] } else { vec![action] };
        match pod {
            Some(pod) => call.push(pod),
            None => call.extend(members.iter().map(|m| m.name.as_str())),
        }
        self.done(&call, action, 300_000).await
    }

    /// However it is asked, Podman stops the containers of a pod one after the other, ten seconds for
    /// each that does not listen. Sending all of them the signal to end does work at the same time. So
    /// that comes first, and only those that are still there after ten seconds are ended by force.
    async fn stop_group(&self, members: &[Item]) -> Result<()> {
        for group in stop_order(members) {
            let names: Vec<&str> = group.iter().map(|m| m.name.as_str()).collect();
            if let [only] = names[..] {
                self.item_action(only, "stop").await?;
                continue;
            }
            let mut signals: Vec<&str> = group.iter().map(|m| if m.stop_signal.is_empty() { "SIGTERM" } else { m.stop_signal.as_str() }).collect();
            signals.sort_unstable();
            signals.dedup();
            for signal in signals {
                let these = group.iter().filter(|m| m.stop_signal == signal || (m.stop_signal.is_empty() && signal == "SIGTERM")).map(|m| m.name.as_str());
                let call: Vec<&str> = ["kill", "--signal", signal].into_iter().chain(these).collect();
                self.podman(&call, 20_000).await; // one that has just ended is no problem
            }
            let until = Instant::now() + Duration::from_secs(10);
            let mut left = names.clone();
            while Instant::now() < until {
                let now = self.list().await;
                if now.ok {
                    left.retain(|n| now.items.iter().any(|i| i.name == *n && is_on(&i.state)));
                }
                if left.is_empty() {
                    break;
                }
                pause(300).await;
            }
            if !left.is_empty() {
                let call: Vec<&str> = ["kill", "--signal", "SIGKILL"].into_iter().chain(left).collect();
                self.podman(&call, 20_000).await;
            }
            // So Podman knows that it was meant, also for one that ended by itself in the meantime.
            let call: Vec<&str> = ["stop", "-t", "5"].into_iter().chain(names).collect();
            self.done(&call, "stop", 120_000).await?;
        }
        Ok(())
    }

    async fn done(&self, call: &[&str], action: &str, timeout_ms: u64) -> Result<()> {
        let r = self.podman(call, timeout_ms).await;
        if r.code == 0 { Ok(()) } else { Err(Error::new(first(clean_err(&r.err), &format!("podman {action} failed")))) }
    }

    pub async fn logs(&self, name: &str, tail: u32, times: bool) -> String {
        let tail = tail.to_string();
        let mut call = vec!["logs", "--tail", &tail];
        if times {
            call.push("--timestamps");
        }
        call.push(name);
        let r = self.podman(&call, 30_000).await;
        first(r.both, &clean_err(&r.err))
    }

    pub async fn stats(&self) -> Vec<Sample> {
        let r = self.podman(&["stats", "--no-stream", "--format", "json"], 15_000).await;
        let rows: Value = if r.code == 0 { serde_json::from_str(&r.out).unwrap_or_default() } else { Value::Null };
        let sample = |s: &Value| Sample { id: text(s, "id"), cpu: duration_seconds(&text(s, "cpu_time")), memory: size_bytes(text(s, "mem_usage").split('/').next().unwrap_or_default()) };
        rows.as_array().into_iter().flatten().map(sample).collect()
    }
}

/// Podman 5 writes the health behind the time, as "Up 2 minutes (healthy)". What was read once from the
/// settings would stay "starting" for ever.
fn health_now(status: &str) -> Option<&str> {
    let (_, sign) = status.strip_suffix(')')?.rsplit_once('(')?;
    ["healthy", "unhealthy", "starting"].contains(&sign).then_some(sign)
}

fn item(r: &Value, (env, health, stop_signal): &(Env, String, String)) -> Item {
    let id = text(r, "Id");
    let name = r["Names"][0].as_str().filter(|n| !n.is_empty()).map(String::from).unwrap_or_else(|| id.chars().take(12).collect());
    let label = |key: &str| r["Labels"][key].as_str().unwrap_or_default().to_string();
    let either = |a: &str, b: &str| first(label(a), &label(b));
    let number = |p: &Value, key: &str| p[key].as_u64().unwrap_or(0) as u32;
    let (logins, secrets) = detect_logins(env);

    let mut published = Vec::new();
    let mut inside = HashSet::new();
    for p in list(r, "Ports") {
        let (host, container, protocol) = (number(p, "host_port"), number(p, "container_port"), text(p, "protocol"));
        for i in 0..number(p, "range").max(1) {
            if host > 0 {
                inside.insert(format!("{}/{protocol}", container + i));
                published.push(describe_port(&text(p, "host_ip"), host + i, container + i, &protocol, env, "localhost"));
            }
        }
    }
    let mut exposed: Vec<(u32, &Value)> = r["ExposedPorts"].as_object().into_iter().flatten().map(|(k, v)| (k.parse().unwrap_or(0), v)).collect();
    exposed.sort_by_key(|e| e.0);
    let internal = exposed.iter().flat_map(|(port, protocols)| protocols.as_array().into_iter().flatten().map(move |p| format!("{port}/{}", p.as_str().unwrap_or_default())));
    let internal = internal.filter(|p| !inside.contains(p)).collect();

    let mut label_url = label("portal.url");
    if let Some(p) = published.first() {
        label_url = label_url.replacen("{port}", &p.host_port.to_string(), 1);
    }
    let project = either("com.docker.compose.project", "io.podman.compose.project");
    let portal_group = label("portal.group");
    let kind = if !project.is_empty() { "compose" } else if !portal_group.is_empty() { "group" } else { "single" };
    let group = first(first(project, &portal_group), &name);
    Item {
        engine: "podman",
        conn: "podman".into(),
        place: "Podman".into(),
        service: first(either("com.docker.compose.service", "io.podman.compose.service"), &name),
        id,
        name,
        image: text(r, "Image"),
        state: text(r, "State"),
        started_at: r["StartedAt"].as_i64().unwrap_or(0),
        exit_code: r["ExitCode"].as_i64().unwrap_or(0),
        health: health_now(&text(r, "Status")).unwrap_or(health).into(),
        stop_signal: stop_signal.clone(),
        pod: text(r, "PodName"),
        group: group.clone(), // without a prefix, so logins saved in earlier versions still match
        group_label: group,
        group_kind: kind,
        working_dir: label("com.docker.compose.project.working_dir"),
        config_files: label("com.docker.compose.project.config_files"),
        label_url,
        published,
        internal,
        logins,
        secrets,
        ..Item::default()
    }
}

impl Engine for Podman {
    fn items(&self) -> BoxFuture<'_, Vec<Item>> {
        Box::pin(async { self.list().await.items })
    }
    fn start_group<'a>(&'a self, members: &'a [Item]) -> BoxFuture<'a, Result<()>> {
        Box::pin(self.group_action(members, "start"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_health_of_now_counts() {
        assert_eq!(health_now("Up 2 minutes (healthy)"), Some("healthy"));
        assert_eq!((health_now("Up 2 minutes"), health_now("Exited (0) 2 days ago"), health_now("Up 2 minutes (Paused)")), (None, None, None));
    }
}
