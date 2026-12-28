//! Containers of one Docker engine, on this PC or on a server, through the Docker Engine API.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use futures_util::future::{join_all, BoxFuture};
use futures_util::stream::{self, StreamExt};
use regex_lite::Regex;
use serde::Serialize;
use serde_json::Value;
use tokio::time::Instant;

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

/// "Up 5 minutes (healthy)" -> "healthy", "Up 2 seconds (health: starting)" -> "starting". Podman does
/// not write it there.
fn health_in(status: &str) -> Option<&'static str> {
    [("(healthy)", "healthy"), ("(unhealthy)", "unhealthy"), ("(health: starting)", "starting")].iter().find(|(sign, _)| status.contains(sign)).map(|(_, health)| *health)
}

/// What the list leaves out.
#[derive(Default, Clone)]
struct Details {
    /// The state it was read in. Empty: it has to be read again.
    state: String,
    read_at: i64,
    env: Env,
    health: String,
    started_at: i64,
    exit_code: i64,
    exposed: Vec<String>,
}

#[derive(Default)]
struct Known {
    details: HashMap<String, Details>, // by id
    reading: HashSet<String>,
}

/// Docker can take seconds to describe one container that it has trouble with. The page does not wait
/// for that: after this long, for all of them together, it shows what the list says, and the rest later.
const PATIENCE: Duration = Duration::from_millis(600);

pub struct Docker {
    client: Arc<Client>,
    /// Short name of the connection, also the start of every group key.
    conn: String,
    place: String,
    /// Host name of another machine, empty for this PC.
    server: String,
    endpoint: String,
    known: Arc<Mutex<Known>>,
    status: Mutex<(i64, Option<Status>)>,
    running: Mutex<Vec<String>>,
}

impl Docker {
    pub fn new(client: Arc<Client>, conn: &str, place: &str, server: &str, endpoint: &str) -> Docker {
        Docker { client, conn: conn.into(), place: place.into(), server: server.into(), endpoint: endpoint.into(), known: Arc::default(), status: Mutex::default(), running: Mutex::default() }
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

    /// Asked once, and again when something may have changed: after a start (also one from elsewhere),
    /// and now and then for a health that the list does not tell.
    async fn details(&self, id: &str, state: &str, status: &str, until: Instant) -> Details {
        {
            let mut all = self.known.lock().unwrap();
            let known = all.details.get(id).cloned();
            let fresh = known.as_ref().is_some_and(|k| {
                let age = now_ms() - k.read_at;
                let just_started = status.starts_with("Up") && status.contains("second") && age > 3000;
                let health_unknown = !k.health.is_empty() && state == "running" && health_in(status).is_none() && age > 15_000;
                k.state == state && !just_started && !health_unknown
            });
            if fresh || !all.reading.insert(id.into()) {
                return known.unwrap_or_default();
            }
        }
        let (client, known, key, state) = (self.client.clone(), self.known.clone(), id.to_string(), state.to_string());
        let mut work = tokio::spawn(async move {
            let answer = client.get(&format!("/containers/{key}/json")).await;
            let mut all = known.lock().unwrap();
            all.reading.remove(&key);
            if let Ok(c) = answer {
                all.details.insert(key.clone(), Details {
                    state,
                    read_at: now_ms(),
                    env: Env::from_list(list(&c, "Config/Env")),
                    health: text(&c, "State/Health/Status"),
                    started_at: parse_time(&text(&c, "State/StartedAt")).unwrap_or(0).max(0),
                    exit_code: c["State"]["ExitCode"].as_i64().unwrap_or(0),
                    exposed: keys(&c, "Config/ExposedPorts"),
                });
            }
            all.details.get(&key).cloned().unwrap_or_default()
        });
        match tokio::time::timeout_at(until, &mut work).await {
            Ok(done) => done.unwrap_or_default(),
            Err(_) => self.known.lock().unwrap().details.get(id).cloned().unwrap_or_default(),
        }
    }

    async fn normalize(&self, r: &Value, until: Instant) -> Item {
        let id = text(r, "Id");
        let (state, status) = (text(r, "State"), text(r, "Status"));
        let info = self.details(&id, &state, &status, until).await;
        let name = short_name(r);
        let label = |key: &str| r["Labels"][key].as_str().unwrap_or_default().to_string();
        let either = |a: &str, b: &str| Some(label(a)).filter(|v| !v.is_empty()).unwrap_or_else(|| label(b));
        let (logins, secrets) = detect_logins(&info.env);

        let host = if self.server.is_empty() { "localhost" } else { &self.server };
        let mut published = Vec::new();
        let mut inside = HashSet::new();
        let mut seen = HashSet::new();
        let number = |p: &Value, key: &str| p[key].as_u64().unwrap_or(0) as u32;
        // Docker mixes them up every time it is asked. Without an order of our own, the main address of
        // an app would jump from one port to another. IPv4 comes before IPv6.
        let mut ports: Vec<&Value> = list(r, "Ports").iter().collect();
        ports.sort_by_cached_key(|p| (number(p, "PrivatePort"), number(p, "PublicPort"), text(p, "Type"), text(p, "IP")));
        for p in &ports {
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
        static ENDED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?:Exited|Restarting) \((\d+)\)").unwrap());
        let exited = ENDED.captures(&status).and_then(|c| c[1].parse().ok());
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
            health: health_in(&status).map_or(info.health, String::from),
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
        self.known.lock().unwrap().details.retain(|id, _| rows.iter().any(|r| r["Id"].as_str() == Some(id)));
        // Other machines are read in the background, so there it does not matter how long it takes.
        let until = Instant::now() + if self.server.is_empty() { PATIENCE } else { Duration::from_secs(30) };
        let work: Vec<BoxFuture<'_, Item>> = rows.iter().map(|r| Box::pin(self.normalize(r, until)) as BoxFuture<'_, Item>).collect();
        let items = stream::iter(work).buffered(self.client.at_once()).collect().await;
        Listing { ok: true, status, items }
    }

    pub async fn item_action(&self, id: &str, action: &str) -> Result<()> {
        let wait = if action == "start" { "" } else { "?t=10" };
        let ask = || async { self.client.raw("POST", &format!("/containers/{id}/{action}{wait}"), None, 120_000).await }; // 304: already so
        let mut result = ask().await;
        if result.as_ref().is_err_and(|e| e.message.contains("paused")) {
            self.client.raw("POST", &format!("/containers/{id}/unpause"), None, 20_000).await?;
            result = if action == "start" { Ok(vec![]) } else { ask().await };
        }
        if let Some(known) = self.known.lock().unwrap().details.get_mut(id) {
            known.state.clear();
        }
        result.map(|_| ())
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

    pub async fn logs(&self, id: &str, tail: u32, times: bool) -> Result<String> {
        let times = if times { "&timestamps=1" } else { "" };
        Ok(demux(&self.client.raw("GET", &format!("/containers/{id}/logs?stdout=1&stderr=1&tail={tail}{times}"), None, 20_000).await?))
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
        let work: Vec<BoxFuture<'_, Option<Sample>>> = running.into_iter().map(|id| Box::pin(read(id)) as BoxFuture<'_, _>).collect();
        stream::iter(work).buffer_unordered(self.client.at_once()).filter_map(|s| async { s }).collect().await // some may have stopped meanwhile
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn health_is_read_from_the_list() {
        assert_eq!(health_in("Up 5 minutes (healthy)"), Some("healthy"));
        assert_eq!(health_in("Up 2 seconds (health: starting)"), Some("starting"));
        assert_eq!(health_in("Up 3 days (unhealthy)"), Some("unhealthy"));
        assert_eq!((health_in("Up 5 minutes"), health_in("Up 5 minutes (Paused)")), (None, None));
    }

    /// An engine with two containers, one of which takes a long time to describe.
    #[tokio::test]
    async fn one_slow_container_does_not_hold_up_the_list() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let engine = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = engine.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut s, _)) = engine.accept().await {
                tokio::spawn(async move {
                    let mut buf = [0u8; 2048];
                    let n = s.read(&mut buf).await.unwrap_or(0);
                    let asked = String::from_utf8_lossy(&buf[..n]).into_owned();
                    let body = if asked.contains("/version") {
                        r#"{"Version":"1"}"#
                    } else if asked.contains("all=1") {
                        r#"[{"Id":"slow","Names":["/slow"],"State":"running","Status":"Up 5 minutes (healthy)"},{"Id":"slow2","Names":["/slow2"],"State":"exited","Status":""},{"Id":"quick","Names":["/quick"],"State":"running","Status":"Up 5 minutes"}]"#
                    } else {
                        if asked.contains("/slow") {
                            crate::util::pause(1500).await;
                        }
                        r#"{"Config":{"Env":["ADMIN_PASSWORD=x"]},"State":{}}"#
                    };
                    let _ = s.write_all(format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}", body.len()).as_bytes()).await;
                });
            }
        });
        let docker = Docker::new(Arc::new(Client::new(crate::client::Target::Tcp { host: "127.0.0.1".into(), port })), "docker", "Docker", "", "");
        let logins = |l: &Listing| l.items.iter().map(|i| (i.name.clone(), i.logins.len(), i.health.clone())).collect::<Vec<_>>();
        let begin = std::time::Instant::now();
        assert_eq!(logins(&docker.list().await), [("slow".into(), 0, "healthy".into()), ("slow2".into(), 0, String::new()), ("quick".into(), 1, String::new())]);
        assert!(begin.elapsed() < Duration::from_millis(1100), "{:?}", begin.elapsed());
        crate::util::pause(1500).await;
        assert_eq!(logins(&docker.list().await)[0].1, 1, "it comes later");
    }

    #[tokio::test]
    async fn ports_stay_in_order_however_docker_mixes_them() {
        let port = |private: u32, public: u32, ip: &str| serde_json::json!({ "PrivatePort": private, "PublicPort": public, "Type": "tcp", "IP": ip });
        let mut ports = vec![port(8443, 8444, "0.0.0.0"), port(8080, 8090, "::"), port(8443, 8444, "::"), port(8080, 8090, "0.0.0.0")];
        let docker = Docker::new(Arc::new(Client::new(crate::client::Target::Unusable("nothing".into()))), "docker", "Docker", "", "");
        for _ in 0..ports.len() {
            ports.rotate_left(1);
            let item = docker.normalize(&serde_json::json!({ "Id": "a", "State": "running", "Ports": ports }), Instant::now()).await;
            assert_eq!(item.published.iter().map(|p| (p.host_port, p.host_ip.as_str())).collect::<Vec<_>>(), [(8090, "0.0.0.0"), (8444, "0.0.0.0")]);
        }
    }

    #[test]
    fn output_is_taken_out_of_its_frames() {
        assert_eq!(demux(b"\x01\0\0\0\0\0\0\x03hi\n\x02\0\0\0\0\0\0\x02no"), "hi\nno");
        assert_eq!(demux(b"\x01\0\0\0\0\0\0\xffcut"), "cut", "a frame that was cut off");
        assert_eq!(demux(b"from a terminal"), "from a terminal");
    }
}
