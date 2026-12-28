//! All engines Wharfkey can manage: Podman and Docker on this PC, and those on other machines.

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};

use regex_lite::Regex;
use serde_json::{json, Value};

use crate::agent::{self, Link};
use crate::client::{parse_host, target_of, Client, Io, Target};
use crate::docker::{Docker, Listing, Status};
use crate::manage::Manager;
use crate::store::{Server, Store};
use crate::util::{now_ms, text, Error, Result};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Podman,
    Docker,
    Server,
}

pub struct Conn {
    pub conn: String,
    pub name: String,
    pub kind: Kind,
    pub server: Option<Server>,
    pub docker: Docker,
    pub manage: Manager,
    client: Arc<Client>,
    agent: Option<Arc<Link>>,
    last: Mutex<(Listing, i64)>, // servers only: what was seen, and when
    busy: AtomicBool,
}

impl Conn {
    fn new(conn: &str, name: &str, kind: Kind, target: Target, server: Option<Server>, endpoint: &str) -> Conn {
        let agent = if let Target::Agent(link) = &target { Some(link.clone()) } else { None };
        let client = Arc::new(Client::new(target));
        let host = server.as_ref().map(|s| s.host.clone()).unwrap_or_default();
        let waiting = Listing { status: Status { reason: "Connecting…".into(), pending: true, ..Status::default() }, ..Listing::default() };
        Conn {
            conn: conn.into(),
            name: name.into(),
            kind,
            docker: Docker::new(client.clone(), conn, name, &host, endpoint),
            manage: Manager::new(client.clone(), kind == Kind::Podman && cfg!(windows)),
            server,
            client,
            agent,
            last: Mutex::new((waiting, 0)),
            busy: AtomicBool::new(false),
        }
    }

    /// Podman and Docker on this PC.
    pub fn here() -> (Arc<Conn>, Arc<Conn>) {
        let usual = if cfg!(windows) { "npipe:////./pipe/docker_engine" } else { "unix:///var/run/docker.sock" };
        let from_env = |key: &str| std::env::var(key).ok().filter(|v| !v.is_empty());
        let local = from_env("PORTAL_DOCKER_HOST").or_else(|| from_env("DOCKER_HOST")).unwrap_or_else(|| usual.into());
        let podman = Conn::new("podman", "Podman", Kind::Podman, Target::Podman, None, "");
        let docker = Conn::new("docker", "Docker", Kind::Docker, parse_host(&local), None, &local);
        (Arc::new(podman), Arc::new(docker))
    }

    /// A bare connection to the engine, to pass on.
    pub async fn dial(&self) -> Result<Box<dyn Io>> {
        self.client.dial().await
    }

    /// The agent this goes through, if it does.
    pub fn agent(&self) -> Option<&Arc<Link>> {
        self.agent.as_ref()
    }

    fn to_server(server: &Server, home: &Path) -> Conn {
        Conn::new(&format!("srv-{}", server.id), &server.name, Kind::Server, target_of(server, home), Some(server.clone()), &format!("{}://{}", server.r#type, server.host))
    }

    #[cfg(test)]
    pub fn with_target(kind: Kind, target: Target) -> Arc<Conn> {
        Arc::new(Conn::new("test", "Test", kind, target, None, ""))
    }

    #[cfg(test)]
    pub fn for_tests(kind: Kind, server: Option<Server>) -> Conn {
        Conn::new("test", "Test", kind, Target::Socket("nowhere".into()), server, "")
    }

    /// Did it answer the last time it was asked?
    pub fn answers(&self) -> bool {
        self.last.lock().unwrap().0.ok
    }

    /// Reads a server's containers again, unless that is already happening.
    pub async fn refresh(&self) {
        /// Also when this is dropped halfway. Otherwise the server would never be read again.
        struct Done<'a>(&'a AtomicBool);
        impl Drop for Done<'_> {
            fn drop(&mut self) {
                self.0.store(false, Ordering::Release);
            }
        }
        if self.busy.swap(true, Ordering::AcqRel) {
            return;
        }
        let _done = Done(&self.busy);
        let listing = self.docker.list().await;
        *self.last.lock().unwrap() = (listing, now_ms());
    }
}

pub struct Connections {
    store: Arc<Store>,
    known: RwLock<Vec<Arc<Conn>>>,
    pub docker: Arc<Conn>,
}

/// A server with what was last seen of it.
pub struct Seen {
    pub conn: Arc<Conn>,
    pub listing: Listing,
}

impl Seen {
    pub fn describe(&self) -> Value {
        let s = self.conn.server.clone().unwrap_or_default();
        json!({
            "conn": self.conn.conn, "id": s.id, "name": s.name, "type": s.r#type, "host": s.host, "port": s.port, "user": s.user,
            "ok": self.listing.ok, "status": self.listing.status, "count": self.listing.items.len(),
        })
    }
}

pub fn clean_host(host: &str) -> Result<String> {
    if Regex::new(r"^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$").unwrap().is_match(host) {
        return Ok(host.into());
    }
    Err(Error::bad("Enter the name or IP address of the server, for example 192.168.1.20"))
}

pub fn clean_server(body: &Value) -> Result<Server> {
    let field = |key: &str| text(body, key).trim().to_string();
    let kind = Some(field("type")).filter(|t| ["ssh", "tls", "tcp"].contains(&t.as_str())).unwrap_or_else(|| "ssh".into());
    let host = clean_host(&field("host"))?;
    let user = if kind == "ssh" { field("user") } else { String::new() };
    if !user.is_empty() && !Regex::new(r"^[A-Za-z_][A-Za-z0-9_.-]{0,63}$").unwrap().is_match(&user) {
        return Err(Error::bad("That user name is not valid"));
    }
    let port = match &body["port"] {
        Value::Number(n) => n.to_string(),
        other => other.as_str().unwrap_or_default().trim().to_string(),
    };
    let port = if port.is_empty() { 0 } else { port.parse::<u16>().map_err(|_| Error::bad("Enter a port between 1 and 65535"))? };
    let key_file = if kind == "ssh" { field("keyFile") } else { String::new() };
    if !key_file.is_empty() && !(Path::new(&key_file).is_absolute() && Path::new(&key_file).is_file()) {
        return Err(Error::bad("The SSH key file was not found on this PC"));
    }
    let cert_dir = if kind == "tls" { field("certDir") } else { String::new() };
    if !cert_dir.is_empty() && !["ca.pem", "cert.pem", "key.pem"].iter().all(|f| Path::new(&cert_dir).join(f).is_file()) {
        return Err(Error::bad("That folder must contain ca.pem, cert.pem and key.pem"));
    }
    let name = Some(field("name")).filter(|n| !n.is_empty()).unwrap_or_else(|| host.clone()).chars().take(60).collect();
    Ok(Server { name, r#type: kind, host, port, user, key_file, cert_dir, ..Server::default() })
}

impl Connections {
    pub fn new(store: Arc<Store>) -> Connections {
        let (podman, docker) = Conn::here();
        let mut known = vec![podman, docker.clone()];
        known.extend(store.settings().servers.iter().map(|s| Arc::new(Conn::to_server(s, &store.home))));
        Connections { store, known: RwLock::new(known), docker }
    }

    pub fn servers(&self) -> Vec<Arc<Conn>> {
        self.known.read().unwrap().iter().filter(|c| c.kind == Kind::Server).cloned().collect()
    }

    pub fn get(&self, conn: &str) -> Result<Arc<Conn>> {
        self.known.read().unwrap().iter().find(|c| c.conn == conn).cloned().ok_or_else(|| Error::with(404, "That connection no longer exists"))
    }

    /// Servers are read in the background, so a slow or switched-off one never holds up this PC's apps.
    pub fn snapshot(&self) -> Vec<Seen> {
        self.servers().into_iter().map(|c| {
            let (listing, at) = c.last.lock().unwrap().clone();
            if now_ms() - at > if listing.ok { 4000 } else { 20_000 } {
                let again = c.clone();
                tokio::spawn(async move { again.refresh().await });
            }
            Seen { conn: c, listing }
        }).collect()
    }

    pub async fn add(&self, body: &Value) -> Result<Value> {
        if body["type"] == "agent" {
            return self.join(body).await;
        }
        let server = self.store.add_server(clean_server(body)?)?;
        self.take_in(&server).await
    }

    pub fn home(&self) -> std::path::PathBuf {
        self.store.home.clone()
    }

    /// Joins the agent the code belongs to. Each engine on that machine becomes a server of its own.
    async fn join(&self, body: &Value) -> Result<Value> {
        let code = agent::Code::read(agent::JOIN, &text(body, "code"))?;
        let host = text(body, "host").trim().to_string();
        let host = if host.is_empty() { host } else { clean_host(&host)? };
        let joined = agent::join(&code, &host, &self.store.home).await?;
        self.adopt(joined, text(body, "name").trim()).await
    }

    /// An agent that lets this portal in.
    pub async fn adopt(&self, joined: agent::Joined, name: &str) -> Result<Value> {
        let name = if !name.is_empty() { name.to_string() } else if joined.name.is_empty() { joined.host.clone() } else { joined.name };
        let engines = if joined.engines.is_empty() { vec![(String::new(), String::new())] } else { joined.engines };
        let several = engines.len() > 1;
        let mut first = Value::Null;
        for (engine, shown) in engines {
            let name = if several { format!("{name} ({shown})") } else { name.clone() };
            let server = Server { name: name.chars().take(60).collect(), r#type: "agent".into(), host: joined.host.clone(), port: joined.port, key: joined.key.clone(), engine, ..Server::default() };
            let added = self.take_in(&self.store.add_agent(server)?).await?;
            if first.is_null() {
                first = added;
            }
        }
        Ok(first)
    }

    async fn take_in(&self, server: &Server) -> Result<Value> {
        let conn = Arc::new(Conn::to_server(server, &self.store.home));
        {
            let mut known = self.known.write().unwrap();
            known.retain(|c| c.conn != conn.conn);
            known.push(conn.clone());
        }
        conn.refresh().await;
        let listing = conn.last.lock().unwrap().0.clone();
        Ok(Seen { conn, listing }.describe())
    }

    pub fn remove(&self, conn: &str) -> Result<()> {
        let c = self.get(conn)?;
        let Some(server) = &c.server else { return Err(Error::bad("That is not a server")) };
        self.known.write().unwrap().retain(|x| x.conn != conn);
        c.client.close();
        self.store.remove_server(&server.id)?;
        // The agent forgets this portal too, unless another of its engines is still shown here.
        if let Some(link) = c.agent().filter(|_| !self.servers().iter().any(|o| o.server.as_ref().is_some_and(|s| s.key == server.key))) {
            let link = link.clone();
            tokio::spawn(async move { link.leave().await });
        }
        Ok(())
    }

    /// Tries the details without saving them.
    pub async fn test(&self, body: &Value) -> Result<Value> {
        let client = Client::new(target_of(&clean_server(body)?, &self.store.home));
        let v = client.json("GET", "/version", None, 15_000).await?;
        Ok(json!({ "version": text(&v, "Version"), "os": text(&v, "Os"), "arch": text(&v, "Arch") }))
    }

    pub fn close_all(&self) {
        self.known.read().unwrap().iter().for_each(|c| c.client.close());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_server_is_read_again_after_a_refresh_that_was_broken_off() {
        // It takes the connection, and never says anything.
        let silent = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let conn = Conn::with_target(Kind::Server, Target::Tcp { host: "127.0.0.1".into(), port: silent.local_addr().unwrap().port() });
        assert!(tokio::time::timeout(std::time::Duration::from_millis(200), conn.refresh()).await.is_err());
        assert!(!conn.busy.load(Ordering::Acquire));
    }

    #[test]
    fn server_details_are_checked_and_cannot_smuggle_in_ssh_options() {
        let s = clean_server(&json!({ "host": " 192.168.1.20 ", "user": "root", "port": "" })).unwrap();
        assert_eq!(s, Server { name: "192.168.1.20".into(), r#type: "ssh".into(), host: "192.168.1.20".into(), user: "root".into(), ..Server::default() });
        assert_eq!(clean_server(&json!({ "host": "x", "type": "tcp", "port": 2380, "user": "ignored" })).unwrap().port, 2380);
        let temp = std::env::temp_dir();
        for wrong in [json!({ "host": "-oProxyCommand=calc" }), json!({ "host": "a b" }), json!({ "host": "" }), json!({ "host": "x", "user": "-l" }), json!({ "host": "x", "user": "a;b" }), json!({ "host": "x", "port": 70000 }), json!({ "host": "x", "port": "ssh" }), json!({ "host": "x", "keyFile": "C:\\nope" }), json!({ "host": "x", "type": "tls", "certDir": temp })] {
            assert_eq!(clean_server(&wrong).unwrap_err().status, 400, "{wrong}");
        }
    }
}
