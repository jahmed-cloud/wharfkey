//! Containers of one Docker engine, on this PC or on a server, through the Docker Engine API.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

use futures_util::future::{join_all, BoxFuture};
use regex_lite::Regex;
use serde::Serialize;
use serde_json::Value;

use crate::autostart::Engine;
use crate::client::Client;
use crate::stats::Sample;
use crate::util::{all_of, stop_order, describe_port, detect_logins, keys, list, now_ms, parse_time, text, Env, Error, Item, Result};

/// Docker sends output in 8-byte framed chunks unless the container has a terminal.
pub fn demux(buf: &[u8]) -> String {
    if buf.len() < 8 || buf[0] > 2 || buf[1..4] != [0, 0, 0] {
        return String::from_utf8_lossy(buf).into_owned();
    }
    let mut out = Vec::with_capacity(buf.len());
    let mut i = 0;
    while i + 8 <= buf.len() {
        let size = u32::from_be_bytes([buf[i + 4], buf[i + 5], buf[i + 6], buf[i + 7]]) as usize;
        out.extend_from_slice(&buf[i + 8..(i + 8 + size).min(buf.len())]);
        i += 8 + size;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// "/shop-web-1" -> "shop-web-1", or the start of the id for a container without a name.
pub fn short_name(row: &Value) -> String {
    match row["Names"][0].as_str().map(|n| n.trim_start_matches('/')) {
        Some(name) if !name.is_empty() => name.to_string(),
        _ => text(row, "Id").chars().take(12).collect(),
    }
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub available: bool,
    pub is_podman: bool,
    pub version: String,
    pub name: String,
    pub endpoint: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub reason: String,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub pending: bool,
}

#[derive(Debug, Clone, Default)]
pub struct Listing {
    pub ok: bool,
    pub status: Status,
    pub items: Vec<Item>,
}

#[derive(Default, Clone)]
struct Details {
    env: Env,
    health: String,
    started_at: i64,
    exit_code: i64,
    exposed: Vec<String>,
}

pub struct Docker {
    client: Arc<Client>,
    /// Short name of the connection, also the start of every group key.
    conn: String,
    place: String,
    /// Host name of another machine, empty for this PC.
    server: String,
    endpoint: String,
    details: Mutex<HashMap<String, (String, Details)>>, // id -> state it was read in
    status: Mutex<(i64, Option<Status>)>,
    running: Mutex<Vec<String>>,
}

impl Docker {
    pub fn new(client: Arc<Client>, conn: &str, place: &str, server: &str, endpoint: &str) -> Docker {
        Docker { client, conn: conn.into(), place: place.into(), server: server.into(), endpoint: endpoint.into(), details: Mutex::default(), status: Mutex::default(), running: Mutex::default() }
    }

    /// Is an engine there, and is it really Docker? Podman can answer this API too.
    pub async fn status(&self) -> Status {
        {
            let known = self.status.lock().unwrap();
            if let (at, Some(status)) = &*known {
                if now_ms() - at < 15_000 {
                    return status.clone();
                }
            }
        }
        let status = match self.client.json("GET", "/version", None, if self.server.is_empty() { 2500 } else { 12_000 }).await {
            Ok(v) => {
                let name = text(&v, "Platform/Name");
                let parts: String = list(&v, "Components").iter().map(|c| text(c, "Name")).collect();
                let is_podman = (parts + &name).to_lowercase().contains("podman");
                let name = if is_podman { "Podman".into() } else if name.is_empty() { "Docker Engine".into() } else { name };
                Status { available: true, is_podman, version: text(&v, "Version"), name, endpoint: self.endpoint.clone(), ..Status::default() }
            }
            Err(e) => Status { reason: e.message, endpoint: self.endpoint.clone(), ..Status::default() },
        };
        *self.status.lock().unwrap() = (now_ms(), Some(status.clone()));
        status
    }

    async fn details(&self, id: &str, state: &str) -> Details {
        if let Some((_, known)) = self.details.lock().unwrap().get(id).filter(|(s, _)| s == state) {
            return known.clone();
        }
        let Ok(c) = self.client.get(&format!("/containers/{id}/json")).await else { return Details::default() };
        let found = Details {
            env: Env::from_list(list(&c, "Config/Env")),
            health: text(&c, "State/Health/Status"),
            started_at: parse_time(&text(&c, "State/StartedAt")).unwrap_or(0).max(0),
            exit_code: c["State"]["ExitCode"].as_i64().unwrap_or(0),
            exposed: keys(&c, "Config/ExposedPorts"),
        };
        self.details.lock().unwrap().insert(id.into(), (state.into(), found.clone()));
        found
    }

    async fn normalize(&self, r: &Value) -> Item {
        let id = text(r, "Id");
        let state = text(r, "State");
        let info = self.details(&id, &state).await;
        let name = short_name(r);
        let label = |key: &str| r["Labels"][key].as_str().unwrap_or_default().to_string();
        let either = |a: &str, b: &str| Some(label(a)).filter(|v| !v.is_empty()).unwrap_or_else(|| label(b));
        let (logins, secrets) = detect_logins(&info.env);

        let host = if self.server.is_empty() { "localhost" } else { &self.server };
        let mut published = Vec::new();
        let mut inside = HashSet::new();
        let mut seen = HashSet::new();
        let ports = list(r, "Ports");
        let number = |p: &Value, key: &str| p[key].as_u64().unwrap_or(0) as u32;
        for p in ports {
            let (public, private, protocol, ip) = (number(p, "PublicPort"), number(p, "PrivatePort"), text(p, "Type"), text(p, "IP"));
            if public == 0 || !seen.insert((public, protocol.clone())) {
                continue; // IPv4 and IPv6 entries for the same port
            }
            inside.insert(format!("{private}/{protocol}"));
            let mut port = describe_port(&ip, public, private, &protocol, &info.env, host);
            if !self.server.is_empty() {
                port.lan_exposed = false; // being reachable from here is the point
                if ip.starts_with("127.") || ip == "::1" {
                    port.url.clear();
                    port.connection.clear();
                    port.label = format!("port {public}");
                    port.note = Some("Only reachable on the server itself".into());
                }
            }
            published.push(port);
        }
        let mut internal: Vec<String> = Vec::new();
        let unpublished = ports.iter().filter(|p| number(p, "PublicPort") == 0).map(|p| format!("{}/{}", number(p, "PrivatePort"), text(p, "Type")));
        for port in info.exposed.iter().cloned().chain(unpublished) {
            if !inside.contains(&port) && !internal.contains(&port) {
                internal.push(port);
            }
        }

        let mut label_url = if self.server.is_empty() { label("portal.url") } else { String::new() };
        if let Some(p) = published.first() {
            label_url = label_url.replacen("{port}", &p.host_port.to_string(), 1);
        }
        let project = either("com.docker.compose.project", "io.podman.compose.project");
        let portal_group = label("portal.group");
        let (group, kind) = match (&project, &portal_group) {
            (p, _) if !p.is_empty() => (p.clone(), "compose"),
            (_, g) if !g.is_empty() => (g.clone(), "group"),
            _ => (name.clone(), "single"),
        };
        let exited = Regex::new(r"Exited \((\d+)\)").unwrap().captures(&text(r, "Status")).and_then(|c| c[1].parse().ok());
        Item {
            engine: "docker",
            conn: self.conn.clone(),
            place: self.place.clone(),
            service: Some(either("com.docker.compose.service", "io.podman.compose.service")).filter(|s| !s.is_empty()).unwrap_or_else(|| name.clone()),
            id,
            name,
            image: text(r, "Image"),
            state,
            started_at: info.started_at,
            exit_code: exited.unwrap_or(info.exit_code),
            health: info.health,
            group: format!("{}:{group}", self.conn),
            group_label: group,
            group_kind: kind,
            working_dir: label("com.docker.compose.project.working_dir"),
            config_files: label("com.docker.compose.project.config_files"),
            depends_on: label("com.docker.compose.depends_on").split(',').filter_map(|s| s.split(':').next()).filter(|s| !s.is_empty()).map(String::from).collect(),
            label_url,
            published,
            internal,
            logins,
            secrets,
            ..Item::default()
        }
    }

    pub async fn list(&self) -> Listing {
        let status = self.status().await;
        if !status.available {
            return Listing { status, ..Listing::default() };
        }
        if self.server.is_empty() && status.is_podman {
            return Listing { ok: true, status, items: vec![] }; // the same containers as Podman's
        }
        let rows = match self.client.json("GET", "/containers/json?all=1", None, if self.server.is_empty() { 10_000 } else { 20_000 }).await {
            Ok(rows) => rows,
            Err(e) => {
                let status = Status { reason: e.message, endpoint: self.endpoint.clone(), ..Status::default() };
                *self.status.lock().unwrap() = (now_ms(), Some(status.clone()));
                return Listing { status, ..Listing::default() };
            }
        };
        let rows = rows.as_array().cloned().unwrap_or_default();
        *self.running.lock().unwrap() = rows.iter().filter(|r| r["State"] == "running").map(|r| text(r, "Id")).collect();
        self.details.lock().unwrap().retain(|id, _| rows.iter().any(|r| r["Id"].as_str() == Some(id)));
        let items = join_all(rows.iter().map(|r| self.normalize(r))).await;
        Listing { ok: true, status, items }
    }

    pub async fn item_action(&self, id: &str, action: &str) -> Result<()> {
        let wait = if action == "start" { "" } else { "?t=10" };
        self.client.raw("POST", &format!("/containers/{id}/{action}{wait}"), None, 120_000).await?; // 304: already so
        self.details.lock().unwrap().remove(id);
        Ok(())
    }

    /// Compose projects: start services after the ones they depend on, stop in reverse order.
    pub async fn group_action(&self, members: &[Item], action: &str) -> Result<()> {
        if action == "stop" {
            let mut results = Vec::new();
            for group in stop_order(members) {
                let done = join_all(group.iter().map(|m| self.item_action(&m.id, "stop"))).await;
                results.extend(group.into_iter().zip(done));
            }
            return all_of(results);
        }
        fn visit<'a>(m: &'a Item, all: &'a [Item], seen: &mut HashSet<&'a str>, ordered: &mut Vec<&'a Item>) {
            if !seen.insert(&m.id) {
                return;
            }
            for dep in &m.depends_on {
                if let Some(d) = all.iter().rfind(|x| &x.service == dep) {
                    visit(d, all, seen, ordered);
                }
            }
            ordered.push(m);
        }
        let (mut seen, mut ordered) = (HashSet::new(), Vec::new());
        members.iter().for_each(|m| visit(m, members, &mut seen, &mut ordered));
        let mut errors = Vec::new();
        for m in ordered {
            if let Err(e) = self.item_action(&m.id, action).await {
                errors.push(format!("{}: {}", m.service, e.message));
            }
        }
        if errors.is_empty() { Ok(()) } else { Err(Error::new(errors.join("\n"))) }
    }

    pub async fn logs(&self, id: &str, tail: u32) -> Result<String> {
        Ok(demux(&self.client.raw("GET", &format!("/containers/{id}/logs?stdout=1&stderr=1&tail={tail}"), None, 20_000).await?))
    }

    pub async fn stats(&self) -> Vec<Sample> {
        let status = self.status().await;
        if !status.available || (self.server.is_empty() && status.is_podman) {
            return vec![];
        }
        let running = self.running.lock().unwrap().clone();
        let read = |id: String| async move {
            let s = self.client.json("GET", &format!("/containers/{id}/stats?stream=false&one-shot=true"), None, 5000).await.ok()?;
            let memory = s["memory_stats"]["usage"].as_f64().unwrap_or(0.0) - s["memory_stats"]["stats"]["inactive_file"].as_f64().unwrap_or(0.0);
            Some(Sample { id, cpu: s["cpu_stats"]["cpu_usage"]["total_usage"].as_f64().map(|ns| ns / 1e9), memory: memory.max(0.0) })
        };
        join_all(running.into_iter().map(read)).await.into_iter().flatten().collect() // some may have stopped meanwhile
    }
}

impl Engine for Docker {
    fn items(&self) -> BoxFuture<'_, Vec<Item>> {
        Box::pin(async { self.list().await.items })
    }
    fn start_group<'a>(&'a self, members: &'a [Item]) -> BoxFuture<'a, Result<()>> {
        Box::pin(self.group_action(members, "start"))
    }
}
