//! All engines Wharfkey can manage: Podman and Docker on this PC, and Docker on other servers.

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};

use regex_lite::Regex;
use serde_json::{json, Value};

use crate::client::{parse_host, target_of, Client, Target};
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
    last: Mutex<(Listing, i64)>, // servers only: what was seen, and when
    busy: AtomicBool,
}

impl Conn {
    fn new(conn: &str, name: &str, kind: Kind, target: Target, server: Option<Server>, endpoint: &str) -> Conn {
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
            last: Mutex::new((waiting, 0)),
            busy: AtomicBool::new(false),
        }
    }

    fn to_server(server: &Server) -> Conn {
        Conn::new(&format!("srv-{}", server.id), &server.name, Kind::Server, target_of(server), Some(server.clone()), &format!("{}://{}", server.r#type, server.host))
    }

    #[cfg(test)]
    pub fn for_tests(kind: Kind, server: Option<Server>) -> Conn {
        Conn::new("test", "Test", kind, Target::Socket("nowhere".into()), server, "")
    }

    /// Reads a server's containers again, unless that is already happening.
    pub async fn refresh(&self) {
        if self.busy.swap(true, Ordering::AcqRel) {
            return;
        }
        let listing = self.docker.list().await;
        *self.last.lock().unwrap() = (listing, now_ms());
        self.busy.store(false, Ordering::Release);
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

pub fn clean_server(body: &Value) -> Result<Server> {
    let field = |key: &str| text(body, key).trim().to_string();
    let kind = Some(field("type")).filter(|t| ["ssh", "tls", "tcp"].contains(&t.as_str())).unwrap_or_else(|| "ssh".into());
    let host = field("host");
    if !Regex::new(r"^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$").unwrap().is_match(&host) {
        return Err(Error::bad("Enter the name or IP address of the server, for example 192.168.1.20"));
    }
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
    Ok(Server { id: String::new(), name, r#type: kind, host, port, user, key_file, cert_dir })
}

impl Connections {
    pub fn new(store: Arc<Store>) -> Connections {
        let usual = if cfg!(windows) { "npipe:////./pipe/docker_engine" } else { "unix:///var/run/docker.sock" };
        let from_env = |key: &str| std::env::var(key).ok().filter(|v| !v.is_empty());
        let local = from_env("PORTAL_DOCKER_HOST").or_else(|| from_env("DOCKER_HOST")).unwrap_or_else(|| usual.into());
        let podman = Arc::new(Conn::new("podman", "Podman", Kind::Podman, Target::Podman, None, ""));
        let docker = Arc::new(Conn::new("docker", "Docker", Kind::Docker, parse_host(&local), None, &local));
        let mut known = vec![podman, docker.clone()];
        known.extend(store.settings().servers.iter().map(|s| Arc::new(Conn::to_server(s))));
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
        let server = self.store.add_server(clean_server(body)?)?;
        let conn = Arc::new(Conn::to_server(&server));
        self.known.write().unwrap().push(conn.clone());
        conn.refresh().await;
        let listing = conn.last.lock().unwrap().0.clone();
        Ok(Seen { conn, listing }.describe())
    }

    pub fn remove(&self, conn: &str) -> Result<()> {
        let c = self.get(conn)?;
        let Some(server) = &c.server else { return Err(Error::bad("That is not a server")) };
        self.known.write().unwrap().retain(|x| x.conn != conn);
        c.client.close();
        self.store.remove_server(&server.id)
    }

    /// Tries the details without saving them.
    pub async fn test(&self, body: &Value) -> Result<Value> {
        let client = Client::new(target_of(&clean_server(body)?));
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
