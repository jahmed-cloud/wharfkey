//! Adding a machine with one command. The page makes an invitation: this portal's public key, and a
//! secret that works once. The command installs Wharfkey on the other machine, whose agent then
//! trusts exactly this portal, and reports here with the secret.
//!
//! For that, this portal listens on the network while the invitation is open, for nothing else than
//! that one message. If the other machine cannot reach it (a firewall, for example), the portal goes
//! to the machine instead, at the address you enter. The machine then proves that it knows the
//! secret, without telling it.

use std::net::Ipv4Addr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;
use tokio_rustls::TlsAcceptor;

use crate::agent::{self, key_of, listener, machine_name, own_addresses, read_line, same, send_line, Code, Greeting, Greetings, Identity, Joined, INVITE};
use crate::connections::{clean_host, Connections};
use crate::util::{now_ms, pause, random, text, Error, Result};

const PORT: u16 = 9011;
const LASTS_MS: i64 = 30 * 60 * 1000;

struct Open {
    code: String,
    secret: [u8; 16],
    ends: i64,
    listening: bool,
    /// Someone with the right secret is being let in at this moment.
    busy: bool,
    added: Option<Value>,
    /// Listening ends when this is dropped.
    stop: Option<oneshot::Sender<()>>,
}

pub struct Invites {
    connections: Arc<Connections>,
    open: Mutex<Option<Open>>,
}

impl Invites {
    pub fn new(connections: Arc<Connections>) -> Invites {
        Invites { connections, open: Mutex::default() }
    }

    /// Only one invitation at a time: a new one ends the one before.
    pub async fn create(self: &Arc<Self>) -> Result<Value> {
        if self.open.lock().unwrap().take().is_some() {
            pause(100).await; // until its port is free again
        }
        let me = Identity::of_portal(&self.connections.home())?;
        // Can be another address of this PC, or "off".
        let place = std::env::var("WHARFKEY_INVITE_LISTEN").unwrap_or_else(|_| "0.0.0.0".into());
        let address = place.parse::<Ipv4Addr>().ok();
        let socket = match address {
            None => None,
            Some(a) => match TcpListener::bind((a, PORT)).await {
                Ok(socket) => Some(socket),
                Err(_) => TcpListener::bind((a, 0)).await.ok(),
            },
        };
        let port = socket.as_ref().and_then(|s| s.local_addr().ok()).map_or(0, |a| a.port());
        let hosts = match address {
            _ if port == 0 => vec![],
            Some(a) if !a.is_unspecified() => vec![a],
            _ => own_addresses(),
        };
        let secret = random::<16>();
        let code = Code { key: me.public, secret, port, hosts }.write(INVITE);
        let (stop, stopped) = oneshot::channel();
        *self.open.lock().unwrap() = Some(Open { code, secret, ends: now_ms() + LASTS_MS, listening: port > 0, busy: false, added: None, stop: Some(stop) });
        if let Some(socket) = socket {
            let (invites, acceptor) = (self.clone(), listener(&me)?);
            tokio::spawn(async move {
                tokio::select! {
                    _ = stopped => {}
                    () = pause(LASTS_MS as u64) => {}
                    () = invites.receive(socket, acceptor) => {}
                }
            });
        }
        Ok(self.status())
    }

    pub fn status(&self) -> Value {
        match &*self.open.lock().unwrap() {
            Some(o) if o.added.is_some() || now_ms() < o.ends => json!({ "open": o.added.is_none(), "code": o.code, "ends": o.ends, "listening": o.listening, "busy": o.busy, "added": o.added }),
            _ => json!({ "open": false }),
        }
    }

    pub fn close(&self) {
        *self.open.lock().unwrap() = None;
    }

    /// Takes the invitation for one machine, if the secret is right.
    fn begin(&self, right: impl Fn(&[u8; 16]) -> bool) -> Result<()> {
        let mut open = self.open.lock().unwrap();
        match open.as_mut().filter(|o| o.added.is_none() && !o.busy && now_ms() < o.ends) {
            Some(o) if right(&o.secret) => {
                o.busy = true;
                Ok(())
            }
            _ => Err(Error::with(403, "That command was already used, or is too old. Make a new one in Wharfkey.")),
        }
    }

    fn end(&self, added: Option<Value>) {
        if let Some(o) = self.open.lock().unwrap().as_mut() {
            o.busy = false;
            if added.is_some() {
                o.added = added;
                o.stop = None;
            }
        }
    }

    async fn receive(self: Arc<Self>, socket: TcpListener, acceptor: TlsAcceptor) {
        let greetings = Arc::new(Greetings::default());
        loop {
            let Ok((tcp, from)) = socket.accept().await else {
                pause(100).await;
                continue;
            };
            let (Some(greeting), std::net::IpAddr::V4(from)) = (greetings.begin(from.ip()), from.ip()) else { continue };
            let (invites, acceptor) = (self.clone(), acceptor.clone());
            tokio::spawn(async move { invites.visitor(tcp, from, acceptor, greeting).await });
        }
    }

    async fn visitor(self: Arc<Self>, tcp: TcpStream, from: Ipv4Addr, acceptor: TlsAcceptor, greeting: Greeting) {
        let hello = async {
            let tls = acceptor.accept(tcp).await.ok()?;
            let key = tls.get_ref().1.peer_certificates()?.first().and_then(key_of)?;
            let mut io = BufReader::new(tls);
            let request = read_line(&mut io, 4 << 10).await.ok()?;
            Some((key, io, request))
        };
        let Ok(Some((key, mut io, request))) = tokio::time::timeout(Duration::from_secs(8), hello).await else { return };
        drop(greeting);
        let answer = match self.announced(key, from, &request).await {
            Ok(answer) => answer,
            Err(e) => json!({ "error": e.message, "refused": e.status == 403 }),
        };
        let _ = send_line(&mut io, &answer).await;
        let _ = io.shutdown().await;
    }

    /// The other machine says that it is ready.
    async fn announced(&self, key: agent::Key, from: Ipv4Addr, request: &Value) -> Result<Value> {
        let given = agent::decode::<16>(&text(request, "secret")).filter(|_| request["do"] == "announce");
        if let Err(e) = self.begin(|secret| given.is_some_and(|g| same(secret, &g))) {
            pause(300).await;
            return Err(e);
        }
        let port = request["port"].as_u64().and_then(|p| u16::try_from(p).ok()).unwrap_or(agent::PORT);
        let joined = Joined::new(&from.to_string(), port, &key, request);
        let added = self.connections.adopt(joined, "").await;
        self.end(added.as_ref().ok().cloned());
        let added = added?;
        let reason = text(&added, "status/reason");
        Ok(json!({ "name": machine_name().await, "reached": !["did not answer", "refused the connection"].iter().any(|w| reason.contains(w)) }))
    }

    /// Goes to the machine at this address, which must have been set up with the open invitation.
    pub async fn claim(&self, address: &str) -> Result<Value> {
        let address = address.trim();
        let (host, port) = match address.rsplit_once(':') {
            Some((host, port)) => (host, port.parse().map_err(|_| Error::bad("Enter a port between 1 and 65535"))?),
            None => (address, agent::PORT),
        };
        let host = clean_host(host)?;
        let secret = self.open.lock().unwrap().as_ref().filter(|o| o.added.is_none() && now_ms() < o.ends).map(|o| o.secret).ok_or_else(|| Error::bad("That command is too old. Make a new one."))?;
        let me = Identity::of_portal(&self.connections.home())?;
        let joined = agent::meet(&host, port, &me, &secret).await?;
        self.begin(|s| *s == secret)?;
        let added = self.connections.adopt(joined, "").await;
        self.end(added.as_ref().ok().cloned());
        added
    }
}
