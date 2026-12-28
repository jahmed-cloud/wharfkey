//! Looks after another machine. "wharfkey agent" runs there and hands its Docker or Podman to the
//! portals that joined it with a code, or that it was set up for with a command (invite.rs). Nothing else on that machine can be reached through it.
//!
//! Both sides have a key pair of their own (Ed25519) and talk TLS 1.3 with just those keys, without
//! certificates. The join code holds the agent's public key, so a portal cannot be led to another
//! machine, and a secret that works once and not for long. From then on the agent only listens to
//! the keys it knows. Its own key also lets "wharfkey agent stop" and the like talk to it.
//!
//! After the handshake, the caller sends one line of JSON and gets one back. For an engine, the
//! connection then carries the engine's own bytes; for compose, more lines with the output.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Notify, Semaphore};
use tokio_rustls::rustls;
use tokio_rustls::{TlsAcceptor, TlsConnector};

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::client::{AlwaysResolvesClientRawPublicKeys, Resumption};
use rustls::crypto::{verify_tls13_signature_with_raw_key, WebPkiSupportedAlgorithms};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName, SubjectPublicKeyInfoDer, UnixTime};
use rustls::server::danger::{ClientCertVerified, ClientCertVerifier};
use rustls::server::{AlwaysResolvesServerRawPublicKeys, NoServerSessionStorage};
use rustls::sign::CertifiedKey;
use rustls::{CertificateError, DigitallySignedStruct, DistinguishedName, PeerIncompatible, SignatureScheme};

use crate::client::tls_provider;
use crate::compose::{Compose, Stack};
use crate::connections::Conn;
use crate::jobs::Task;
use crate::util::{clean_err, iso_time, keep_aside, now_ms, pause, private_folder, random, read_own, run, text, write_private, Error, Result};

pub const PORT: u16 = 9010;
const PROTOCOL: &[u8] = b"wharfkey-agent/1";
/// How codes begin: one that an agent gives to a portal, and one that a portal gives to an agent.
pub const JOIN: &str = "wk1-";
pub const INVITE: &str = "wkp1-";
const CODE_LASTS: Duration = Duration::from_secs(15 * 60);

/// An Ed25519 public key, or the seed of a private one.
pub type Key = [u8; 32];

/// What comes before those 32 bytes in the usual way of writing such keys down (RFC 8410).
const PUBLIC: [u8; 12] = [0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00];
const PRIVATE: [u8; 16] = [0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20];

pub fn key_of(sent: &CertificateDer<'_>) -> Option<Key> {
    sent.as_ref().strip_prefix(&PUBLIC[..])?.try_into().ok()
}

fn encode(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

pub fn decode<const N: usize>(text: &str) -> Option<[u8; N]> {
    URL_SAFE_NO_PAD.decode(text).ok()?.try_into().ok()
}

/// Takes as long for a wrong secret as for a right one.
pub fn same<const N: usize>(a: &[u8; N], b: &[u8; N]) -> bool {
    a.iter().zip(b).fold(0, |d, (a, b)| d | (a ^ b)) == 0
}

/// HMAC with SHA-256 (RFC 2104), for keys up to 64 bytes.
fn hmac(key: &[u8], message: &[u8]) -> [u8; 32] {
    let mut k = [0u8; 64];
    k[..key.len()].copy_from_slice(key);
    let inner = Sha256::new().chain_update(k.map(|b| b ^ 0x36)).chain_update(message).finalize();
    Sha256::new().chain_update(k.map(|b| b ^ 0x5c)).chain_update(inner).finalize().into()
}

/// Shows that an agent knows the secret of an invitation, without telling it. It is about these two
/// keys only, so somebody in between has no use for it.
fn proof(secret: &[u8; 16], agent: &Key, portal: &Key) -> [u8; 32] {
    hmac(secret, &[&b"wharfkey claim"[..], &agent[..], &portal[..]].concat())
}

fn tls_problem(e: rustls::Error) -> Error {
    Error::new(e.to_string())
}

// -- Keys ----------------------------------------------------------------------------------------

/// One side's own key pair.
pub struct Identity {
    pub public: Key,
    certified: Arc<CertifiedKey>,
}

impl Identity {
    fn from_seed(seed: &Key) -> Result<Identity> {
        let private = PrivatePkcs8KeyDer::from([&PRIVATE[..], &seed[..]].concat());
        let signer = tls_provider().key_provider.load_private_key(PrivateKeyDer::Pkcs8(private)).map_err(tls_problem)?;
        let written = signer.public_key().map(|k| k.to_vec()).ok_or_else(|| Error::new("The key has no public part"))?;
        let written = CertificateDer::from(written);
        let public = key_of(&written).ok_or_else(|| Error::new("The key is of another kind"))?;
        Ok(Identity { public, certified: Arc::new(CertifiedKey::new(vec![written], signer)) })
    }

    /// This portal's own key, made when the first agent is joined.
    pub fn of_portal(home: &Path) -> Result<Arc<Identity>> {
        // Two at once must not both make a key: the agents would know the one that is lost.
        static MAKING: Mutex<()> = Mutex::new(());
        let _one_at_a_time = MAKING.lock().unwrap_or_else(|e| e.into_inner());
        let file = home.join("portal-key.json");
        let written = read_own(&file)?;
        let known = written.as_ref().and_then(|b| serde_json::from_slice::<Value>(b).ok()).and_then(|v| decode(v["seed"].as_str()?));
        let seed = match known {
            Some(seed) => seed,
            None => {
                if written.is_some() {
                    keep_aside(&file);
                }
                let seed = random::<32>();
                save(&file, &json!({ "seed": encode(&seed) }))?;
                seed
            }
        };
        Ok(Arc::new(Identity::from_seed(&seed)?))
    }
}

fn save(file: &Path, value: &impl Serialize) -> Result<()> {
    write_private(file, &serde_json::to_vec_pretty(value)?)
}

/// Accepts one key only, or any key. For "any", the handshake still proves that the other side holds
/// the key; whether that key may do something is decided afterwards.
#[derive(Debug)]
struct Accept {
    only: Option<Key>,
    algorithms: WebPkiSupportedAlgorithms,
}

type Checked<T> = std::result::Result<T, rustls::Error>;

impl Accept {
    fn new(only: Option<Key>) -> Arc<Accept> {
        Arc::new(Accept { only, algorithms: tls_provider().signature_verification_algorithms })
    }
    fn check(&self, sent: &CertificateDer<'_>) -> Checked<()> {
        match key_of(sent) {
            None => Err(rustls::Error::InvalidCertificate(CertificateError::BadEncoding)),
            Some(key) if self.only.is_some_and(|only| only != key) => Err(rustls::Error::InvalidCertificate(CertificateError::UnknownIssuer)),
            Some(_) => Ok(()),
        }
    }
    fn signed(&self, message: &[u8], sent: &CertificateDer<'_>, signature: &DigitallySignedStruct) -> Checked<HandshakeSignatureValid> {
        verify_tls13_signature_with_raw_key(message, &SubjectPublicKeyInfoDer::from(sent.as_ref()), signature, &self.algorithms)
    }
}

impl ServerCertVerifier for Accept {
    fn verify_server_cert(&self, sent: &CertificateDer<'_>, _: &[CertificateDer<'_>], _: &ServerName<'_>, _: &[u8], _: UnixTime) -> Checked<ServerCertVerified> {
        self.check(sent).map(|()| ServerCertVerified::assertion())
    }
    fn verify_tls12_signature(&self, _: &[u8], _: &CertificateDer<'_>, _: &DigitallySignedStruct) -> Checked<HandshakeSignatureValid> {
        Err(rustls::Error::PeerIncompatible(PeerIncompatible::Tls12NotOffered))
    }
    fn verify_tls13_signature(&self, message: &[u8], sent: &CertificateDer<'_>, signature: &DigitallySignedStruct) -> Checked<HandshakeSignatureValid> {
        self.signed(message, sent, signature)
    }
    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.algorithms.supported_schemes()
    }
    fn requires_raw_public_keys(&self) -> bool {
        true
    }
}

impl ClientCertVerifier for Accept {
    fn root_hint_subjects(&self) -> &[DistinguishedName] {
        &[]
    }
    fn verify_client_cert(&self, sent: &CertificateDer<'_>, _: &[CertificateDer<'_>], _: UnixTime) -> Checked<ClientCertVerified> {
        self.check(sent).map(|()| ClientCertVerified::assertion())
    }
    fn verify_tls12_signature(&self, _: &[u8], _: &CertificateDer<'_>, _: &DigitallySignedStruct) -> Checked<HandshakeSignatureValid> {
        Err(rustls::Error::PeerIncompatible(PeerIncompatible::Tls12NotOffered))
    }
    fn verify_tls13_signature(&self, message: &[u8], sent: &CertificateDer<'_>, signature: &DigitallySignedStruct) -> Checked<HandshakeSignatureValid> {
        self.signed(message, sent, signature)
    }
    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.algorithms.supported_schemes()
    }
    fn requires_raw_public_keys(&self) -> bool {
        true
    }
}

/// agent: the key it must have. None only to find out who is there; see meet().
fn caller(me: &Identity, agent: Option<Key>) -> Result<Arc<rustls::ClientConfig>> {
    let mut config = rustls::ClientConfig::builder_with_provider(tls_provider())
        .with_protocol_versions(&[&rustls::version::TLS13])
        .map_err(tls_problem)?
        .dangerous() // the usual check is for certificates; ours is for one key
        .with_custom_certificate_verifier(Accept::new(agent))
        .with_client_cert_resolver(Arc::new(AlwaysResolvesClientRawPublicKeys::new(me.certified.clone())));
    config.alpn_protocols = vec![PROTOCOL.to_vec()];
    config.resumption = Resumption::disabled();
    config.enable_sni = false;
    Ok(Arc::new(config))
}

pub fn listener(me: &Identity) -> Result<TlsAcceptor> {
    let mut config = rustls::ServerConfig::builder_with_provider(tls_provider())
        .with_protocol_versions(&[&rustls::version::TLS13])
        .map_err(tls_problem)?
        .with_client_cert_verifier(Accept::new(None))
        .with_cert_resolver(Arc::new(AlwaysResolvesServerRawPublicKeys::new(me.certified.clone())));
    config.alpn_protocols = vec![PROTOCOL.to_vec()];
    config.session_storage = Arc::new(NoServerSessionStorage {});
    config.send_tls13_tickets = 0;
    Ok(TlsAcceptor::from(Arc::new(config)))
}

// -- Lines ---------------------------------------------------------------------------------------

pub async fn read_line(io: &mut (impl AsyncBufRead + Unpin), max: u64) -> Result<Value> {
    let mut line = Vec::new();
    (&mut *io).take(max).read_until(b'\n', &mut line).await?;
    if line.last() != Some(&b'\n') {
        return Err(Error::new("The connection was closed"));
    }
    Ok(serde_json::from_slice(&line)?)
}

pub async fn send_line(io: &mut (impl AsyncWrite + Unpin), value: &Value) -> Result<()> {
    let mut line = serde_json::to_vec(value)?;
    line.push(b'\n');
    io.write_all(&line).await?;
    io.flush().await?;
    Ok(())
}

// -- The join code -------------------------------------------------------------------------------

#[derive(Debug, PartialEq)]
pub struct Code {
    pub key: Key,
    pub secret: [u8; 16],
    pub port: u16,
    pub hosts: Vec<Ipv4Addr>,
}

impl Code {
    pub fn write(&self, prefix: &str) -> String {
        let mut b = vec![self.hosts.len() as u8];
        self.hosts.iter().for_each(|h| b.extend(h.octets()));
        b.extend(self.port.to_be_bytes());
        b.extend(self.key);
        b.extend(self.secret);
        let check = Sha256::digest(&b);
        b.extend(&check[..4]);
        format!("{prefix}{}", encode(&b))
    }

    pub fn read(prefix: &str, text: &str) -> Result<Code> {
        let wrong = || Error::bad(if prefix == JOIN { "That is not a complete join code. Copy the whole code that “wharfkey agent” shows on the other machine." } else { "The code in this command is not complete. Copy the whole command from Wharfkey: Machines, Add a machine." });
        let text: String = text.split_whitespace().collect(); // a long code is often broken over lines
        let b = URL_SAFE_NO_PAD.decode(text.strip_prefix(prefix).ok_or_else(wrong)?).map_err(|_| wrong())?;
        let (data, check) = b.split_at(b.len().saturating_sub(4));
        let hosts = 4 * data.first().copied().unwrap_or(0) as usize;
        if data.len() != 1 + hosts + 2 + 32 + 16 || Sha256::digest(data)[..4] != *check {
            return Err(wrong());
        }
        let (hosts, rest) = data[1..].split_at(hosts);
        Ok(Code {
            hosts: hosts.chunks_exact(4).map(|c| Ipv4Addr::new(c[0], c[1], c[2], c[3])).collect(),
            port: u16::from_be_bytes([rest[0], rest[1]]),
            key: rest[2..34].try_into().expect("the length was checked"),
            secret: rest[34..].try_into().expect("the length was checked"),
        })
    }
}

/// The addresses others can probably reach this machine at. Asks the system which one it would use to
/// go somewhere; nothing is sent.
pub fn own_addresses() -> Vec<Ipv4Addr> {
    let mut found = Vec::new();
    for far in ["1.1.1.1", "192.168.0.1", "10.0.0.1", "172.16.0.1"] {
        let own = UdpSocket::bind("0.0.0.0:0").and_then(|s| s.connect((far, 9)).and_then(|()| s.local_addr()));
        if let Ok(SocketAddr::V4(own)) = own {
            if !own.ip().is_loopback() && !own.ip().is_unspecified() && !found.contains(own.ip()) {
                found.push(*own.ip());
            }
        }
    }
    found
}

pub async fn machine_name() -> String {
    let name = match std::env::var("COMPUTERNAME") {
        Ok(name) => name,
        Err(_) => run("hostname", &[] as &[&str], 5000, &[]).await.out,
    };
    let name: String = name.trim().chars().filter(|c| !c.is_control()).take(60).collect();
    if name.is_empty() { "Another machine".into() } else { name }
}

// -- The portal's side ---------------------------------------------------------------------------

/// How to reach one agent.
pub struct Link {
    pub host: String,
    pub port: u16,
    key: Key,
    engine: String,
    config: Arc<rustls::ClientConfig>,
}

impl std::fmt::Debug for Link {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "agent {}:{} {}", self.host, self.port, self.engine)
    }
}

impl PartialEq for Link {
    fn eq(&self, other: &Link) -> bool {
        (&self.host, self.port, self.key, &self.engine) == (&other.host, other.port, other.key, &other.engine)
    }
}

pub type Line = BufReader<tokio_rustls::client::TlsStream<TcpStream>>;

impl Link {
    fn new(host: &str, port: u16, key: Key, engine: &str, me: &Identity) -> Result<Link> {
        Ok(Link { host: host.into(), port, key, engine: engine.into(), config: caller(me, Some(key))? })
    }

    /// The same, from what the settings remember of a server.
    pub fn saved(server: &crate::store::Server, home: &Path) -> Result<Link> {
        let key = decode(&server.key).ok_or_else(|| Error::new("The key of this agent was not saved correctly. Remove it and join it again."))?;
        let me = Identity::of_portal(home)?;
        Link::new(&server.host, server.port, key, &server.engine, &me)
    }

    async fn greet(&self) -> Result<Line> {
        let who = &self.host;
        let silent = || Error::with(502, format!("{who} did not answer. Check that it is on, and that its firewall lets TCP port {} through.", self.port));
        let dial = async {
            let addresses: Vec<SocketAddr> = tokio::net::lookup_host((who.as_str(), self.port)).await.map_err(|_| Error::with(502, format!("No machine called {who} was found on the network.")))?.collect();
            TcpStream::connect(addresses.as_slice()).await.map_err(|e| match e.kind() {
                std::io::ErrorKind::ConnectionRefused => Error::with(502, format!("{who} refused the connection. Is the agent running there? Start it with: wharfkey agent")),
                _ => silent(),
            })
        };
        let tcp = tokio::time::timeout(Duration::from_secs(5), dial).await.map_err(|_| silent())??;
        let _ = tcp.set_nodelay(true);
        let name = ServerName::try_from("wharfkey-agent").expect("this is a valid name");
        let tls = TlsConnector::from(self.config.clone()).connect(name, tcp).await.map_err(|e| {
            let other_key = matches!(e.get_ref().and_then(|e| e.downcast_ref::<rustls::Error>()), Some(rustls::Error::InvalidCertificate(CertificateError::UnknownIssuer)));
            Error::with(502, if other_key {
                format!("The agent on {who} is not the one you joined. If it was installed again, remove it here and join it with a new code.")
            } else {
                format!("Something on {who} answered, but not like a Wharfkey agent.")
            })
        })?;
        Ok(BufReader::new(tls))
    }

    async fn ask(&self, request: &Value) -> Result<(Line, Value)> {
        let work = async {
            let mut io = self.greet().await?;
            send_line(&mut io, request).await?;
            let answer = read_line(&mut io, 64 << 10).await?;
            match answer["error"].as_str() {
                Some(problem) => Err(Error::with(if answer["refused"] == true { 403 } else { 502 }, problem)),
                None => Ok((io, answer)),
            }
        };
        tokio::time::timeout(Duration::from_secs(25), work).await.map_err(|_| Error::with(502, format!("{} did not answer in time.", self.host)))?
    }

    /// A connection to the engine on that machine.
    pub async fn engine(&self) -> Result<Line> {
        Ok(self.ask(&json!({ "do": "engine", "engine": self.engine })).await?.0)
    }

    /// Sends a compose project over and runs compose there. Its output goes to the task.
    pub async fn compose(&self, name: &str, yaml: &str, env: &str, action: &str, task: &Task) -> Result<()> {
        let (mut io, _) = self.ask(&json!({ "do": "compose", "engine": self.engine, "name": name, "yaml": yaml, "env": env, "action": action })).await?;
        loop {
            let said = read_line(&mut io, 64 << 10).await?;
            if let Some(line) = said["line"].as_str() {
                task.log(line);
            } else if let Some(problem) = said["failed"].as_str() {
                return Err(Error::new(problem));
            } else if said["done"] == true {
                return Ok(());
            }
        }
    }

    /// Tells the agent to forget this portal.
    pub async fn leave(&self) -> Result<()> {
        self.ask(&json!({ "do": "leave" })).await.map(|_| ())
    }
}

/// Where an agent was found, its name, and the engines it has.
pub struct Joined {
    pub host: String,
    pub port: u16,
    pub key: String,
    pub name: String,
    pub engines: Vec<(String, String)>, // as asked for, as shown
}

impl Joined {
    pub fn new(host: &str, port: u16, key: &Key, said: &Value) -> Joined {
        let short = |v: &Value, key: &str| -> String { text(v, key).chars().filter(|c| !c.is_control()).take(60).collect() };
        let engines = said["engines"].as_array().into_iter().flatten().take(2).map(|e| (short(e, "engine"), short(e, "name"))).collect();
        Joined { host: host.into(), port, key: encode(key), name: short(said, "name"), engines }
    }
}

/// Goes to an agent whose key is not known yet. It is only believed once it has proven that it was
/// set up with this secret.
pub async fn meet(host: &str, port: u16, me: &Identity, secret: &[u8; 16]) -> Result<Joined> {
    let link = Link { host: host.into(), port, key: [0; 32], engine: String::new(), config: caller(me, None)? };
    let work = async {
        let mut io = link.greet().await?;
        let key = io.get_ref().get_ref().1.peer_certificates().and_then(|c| c.first()).and_then(key_of).ok_or_else(|| Error::new("The agent showed no key"))?;
        send_line(&mut io, &json!({ "do": "claim" })).await?;
        let answer = read_line(&mut io, 64 << 10).await?;
        let right = decode(&text(&answer, "proof")).is_some_and(|given| same(&given, &proof(secret, &key, &me.public)));
        if right { Ok(Joined::new(host, port, &key, &answer)) } else { Err(Error::bad(format!("The agent on {host} was not set up with this command. Run the command there first."))) }
    };
    tokio::time::timeout(Duration::from_secs(25), work).await.map_err(|_| Error::with(502, format!("{host} did not answer in time.")))?
}

/// Tries the addresses one after the other. The secret is only sent once the key was checked.
pub async fn join(code: &Code, host: &str, home: &Path) -> Result<Joined> {
    let me = Identity::of_portal(home)?;
    let hosts: Vec<String> = if host.is_empty() { code.hosts.iter().map(Ipv4Addr::to_string).collect() } else { vec![host.into()] };
    let request = json!({ "do": "join", "secret": encode(&code.secret), "name": machine_name().await });
    let mut problem = Error::bad("The code has no address in it. Enter the address of the other machine too.");
    for host in hosts {
        match Link::new(&host, code.port, code.key, "", &me)?.ask(&request).await {
            Ok((_, answer)) => {
                return Ok(Joined::new(&host, code.port, &code.key, &answer));
            }
            Err(e) if e.status == 403 => return Err(Error::bad(e.message)),
            Err(e) => problem = e,
        }
    }
    Err(problem)
}

// -- The agent's side ----------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Portal {
    key: String,
    name: String,
    since: String,
    /// From the command that set this agent up, until the portal has come here once.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    secret: String,
}

/// agent.json
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
struct Saved {
    seed: String,
    port: u16,
    listen: String,
    portals: Vec<Portal>,
}

fn saved_file(home: &Path) -> PathBuf {
    home.join("agent.json")
}

fn saved(home: &Path) -> Option<Saved> {
    serde_json::from_slice(&std::fs::read(saved_file(home)).ok()?).ok()
}

/// Makes the agent's key the first time, and remembers where it listens.
pub fn prepare(home: &Path, port: Option<u16>, listen: Option<&str>) -> Result<()> {
    private_folder(home)?;
    let file = saved_file(home);
    // One that is there but cannot be read right now is an error: a new key would lock every portal out.
    let written = read_own(&file)?;
    let known = written.as_ref().and_then(|b| serde_json::from_slice::<Saved>(b).ok()).filter(|s| decode::<32>(&s.seed).is_some());
    if written.is_some() && known.is_none() {
        keep_aside(&file);
    }
    let mut s = known.unwrap_or_else(|| Saved { seed: encode(&random::<32>()), port: PORT, listen: "0.0.0.0".into(), portals: vec![] });
    if let Some(port) = port {
        s.port = port;
    }
    if let Some(listen) = listen {
        let address: Ipv4Addr = listen.parse().map_err(|_| Error::bad("--listen needs an address of this machine, such as 192.168.1.20"))?;
        s.listen = address.to_string();
    }
    save(&file, &s)
}

/// Connections that have not said who they are yet, counted by address. One address can only have a
/// few, so nobody keeps others out by opening many and staying silent. This machine itself is not
/// counted: the commands must always get through.
#[derive(Default)]
pub struct Greetings(Mutex<HashMap<IpAddr, usize>>);

pub struct Greeting(Arc<Greetings>, IpAddr);

impl Greetings {
    pub fn begin(self: &Arc<Self>, from: IpAddr) -> Option<Greeting> {
        let mut open = self.0.lock().unwrap();
        let count = open.entry(from).or_default();
        if *count >= 32 && !from.is_loopback() {
            return None;
        }
        *count += 1;
        Some(Greeting(self.clone(), from))
    }
}

impl Drop for Greeting {
    fn drop(&mut self) {
        let mut open = self.0 .0.lock().unwrap();
        if let Some(count) = open.get_mut(&self.1) {
            *count -= 1;
            if *count == 0 {
                open.remove(&self.1);
            }
        }
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Who {
    /// Someone who can read agent.json: the commands on this machine.
    Owner,
    Portal,
    Stranger,
}

struct Agent {
    home: PathBuf,
    name: String,
    me: Identity,
    saved: Mutex<Saved>,
    code: Mutex<Option<([u8; 16], Instant)>>,
    podman: Arc<Conn>,
    docker: Arc<Conn>,
    stop: Notify,
}

impl Agent {
    fn new(home: &Path, name: String, podman: Arc<Conn>, docker: Arc<Conn>) -> Result<Agent> {
        let saved = saved(home).ok_or_else(|| Error::new("agent.json could not be read"))?;
        let seed = decode(&saved.seed).ok_or_else(|| Error::new("agent.json has no key in it"))?;
        Ok(Agent { home: home.into(), name, me: Identity::from_seed(&seed)?, saved: Mutex::new(saved), code: Mutex::default(), podman, docker, stop: Notify::new() })
    }

    fn who(&self, key: &Key) -> Who {
        let written = encode(key);
        if *key == self.me.public {
            Who::Owner
        } else if self.saved.lock().unwrap().portals.iter().any(|p| p.key == written) {
            Who::Portal
        } else {
            Who::Stranger
        }
    }

    fn change<T>(&self, change: impl FnOnce(&mut Saved) -> T) -> Result<T> {
        let mut saved = self.saved.lock().unwrap();
        let mut next = saved.clone();
        let result = change(&mut next);
        save(&saved_file(&self.home), &next)?;
        *saved = next;
        Ok(result)
    }

    fn new_code(&self) -> String {
        let secret = random::<16>();
        *self.code.lock().unwrap() = Some((secret, Instant::now() + CODE_LASTS));
        let saved = self.saved.lock().unwrap();
        let hosts = match saved.listen.parse::<Ipv4Addr>() {
            Ok(one) if !one.is_unspecified() => vec![one],
            _ => own_addresses(),
        };
        Code { key: self.me.public, secret, port: saved.port, hosts }.write(JOIN)
    }

    /// Lets one portal in. The code is used up by that.
    fn join(&self, key: &Key, request: &Value) -> Result<()> {
        let given: [u8; 16] = decode(&text(request, "secret")).unwrap_or_default();
        {
            let mut code = self.code.lock().unwrap();
            let right = code.as_ref().is_some_and(|(secret, until)| Instant::now() < *until && same(secret, &given));
            if !right {
                return Err(Error::with(403, "That join code was already used, or is too old. Run “wharfkey agent” on the other machine for a new one."));
            }
            *code = None;
        }
        self.let_in(encode(key), &text(request, "name"), String::new())
    }

    fn let_in(&self, key: String, name: &str, secret: String) -> Result<()> {
        let mut name: String = name.chars().filter(|c| !c.is_control()).take(60).collect();
        if name.is_empty() {
            // One that is known already keeps its name, for example when an old command is run again.
            name = self.saved.lock().unwrap().portals.iter().find(|p| p.key == key).map(|p| p.name.clone()).unwrap_or_default();
        }
        let portal = Portal { key, name, since: iso_time(now_ms()), secret };
        println!("{} {} may use this machine", portal.since, if portal.name.is_empty() { "A new portal" } else { &portal.name });
        self.change(|s| {
            s.portals.retain(|p| p.key != portal.key);
            s.portals.push(portal);
        })
    }

    /// The secret of the command has done its work once the portal uses this machine.
    fn came_in(&self, key: &Key) -> Result<()> {
        let written = encode(key);
        if !self.saved.lock().unwrap().portals.iter().any(|p| p.key == written && !p.secret.is_empty()) {
            return Ok(());
        }
        self.change(|s| s.portals.iter_mut().filter(|p| p.key == written).for_each(|p| p.secret.clear()))
    }

    async fn engines(&self) -> Vec<Value> {
        let (podman, docker) = tokio::join!(self.podman.docker.status(), self.docker.docker.status());
        let mut found = Vec::new();
        if docker.available && !docker.is_podman {
            found.push(json!({ "engine": "docker", "name": "Docker", "version": docker.version }));
        }
        if podman.available {
            found.push(json!({ "engine": "podman", "name": "Podman", "version": podman.version }));
        } else if docker.available && docker.is_podman {
            found.push(json!({ "engine": "docker", "name": "Podman", "version": docker.version }));
        }
        found
    }

    /// The one asked for. A portal that joined before any engine ran asks for none in particular.
    async fn engine(&self, name: &str) -> Arc<Conn> {
        let podman = match name {
            "podman" => true,
            "docker" => false,
            _ => self.engines().await.first().is_some_and(|e| e["engine"] == "podman"),
        };
        if podman { self.podman.clone() } else { self.docker.clone() }
    }

    async fn welcome(self: Arc<Self>, tcp: TcpStream, acceptor: TlsAcceptor, greeting: Greeting) {
        let _ = tcp.set_nodelay(true);
        let hello = async {
            let tls = acceptor.accept(tcp).await.ok()?;
            let key = tls.get_ref().1.peer_certificates()?.first().and_then(key_of)?;
            let who = self.who(&key);
            let mut io = BufReader::new(tls);
            let request = read_line(&mut io, if who == Who::Stranger { 4 << 10 } else { 1 << 20 }).await.ok()?;
            Some((key, who, io, request))
        };
        let Ok(Some((key, who, mut io, request))) = tokio::time::timeout(Duration::from_secs(8), hello).await else { return };
        drop(greeting);
        if let Err(e) = self.answer(&key, who, &request, &mut io).await {
            if who == Who::Stranger {
                pause(if cfg!(test) { 1 } else { 500 }).await; // guessing is hopeless anyway; this keeps it quiet too
            }
            let _ = send_line(&mut io, &json!({ "error": e.message, "refused": e.status == 403 })).await;
        }
        let _ = io.shutdown().await;
    }

    async fn answer(&self, key: &Key, who: Who, request: &Value, io: &mut (impl AsyncBufRead + AsyncWrite + Unpin)) -> Result<()> {
        match (who, text(request, "do").as_str()) {
            (_, "join") => {
                self.join(key, request)?;
                send_line(io, &json!({ "name": self.name, "engines": self.engines().await })).await
            }
            (Who::Stranger, _) => Err(Error::with(403, "This portal is no longer allowed there. Remove the machine here, and join it again with a new code.")),
            (Who::Portal, "hello") => send_line(io, &json!({ "name": self.name, "version": env!("CARGO_PKG_VERSION"), "engines": self.engines().await })).await,
            (Who::Portal, "claim") => {
                let written = encode(key);
                let secret = self.saved.lock().unwrap().portals.iter().find(|p| p.key == written).and_then(|p| decode(&p.secret));
                let secret = secret.ok_or_else(|| Error::new("This agent was not set up with a command"))?;
                send_line(io, &json!({ "proof": encode(&proof(&secret, &self.me.public, key)), "name": self.name, "engines": self.engines().await })).await
            }
            (Who::Portal, "engine") => {
                self.came_in(key)?;
                let far = self.engine(&text(request, "engine")).await.dial().await?;
                send_line(io, &json!({ "ok": true })).await?;
                let (mut here, mut to_portal) = tokio::io::split(io);
                let (mut engine, mut to_engine) = tokio::io::split(far);
                // Done as soon as either side is: neither ever closes just one direction.
                tokio::select! {
                    _ = tokio::io::copy(&mut here, &mut to_engine) => {}
                    _ = tokio::io::copy(&mut engine, &mut to_portal) => {}
                }
                Ok(())
            }
            (Who::Portal, "compose") => self.compose(request, io).await,
            (Who::Portal, "leave") => {
                let written = encode(key);
                self.change(|s| s.portals.retain(|p| p.key != written))?;
                send_line(io, &json!({ "ok": true })).await
            }
            (Who::Owner, "status") => {
                let engines = self.engines().await;
                let s = self.saved.lock().unwrap().clone();
                let portals: Vec<Value> = s.portals.iter().map(|p| json!({ "name": p.name, "since": p.since })).collect();
                send_line(io, &json!({ "version": env!("CARGO_PKG_VERSION"), "port": s.port, "listen": s.listen, "engines": engines, "portals": portals })).await
            }
            (Who::Owner, "trust") => {
                let key = decode::<32>(&text(request, "key")).ok_or_else(|| Error::new("That is not a key"))?;
                self.let_in(encode(&key), "", text(request, "secret"))?;
                send_line(io, &json!({ "ok": true })).await
            }
            (Who::Owner, "name") => {
                let (key, name) = (text(request, "key"), text(request, "name"));
                self.change(|s| s.portals.iter_mut().filter(|p| p.key == key).for_each(|p| p.name = name.chars().filter(|c| !c.is_control()).take(60).collect()))?;
                send_line(io, &json!({ "ok": true })).await
            }
            (Who::Owner, "code") => send_line(io, &json!({ "code": self.new_code() })).await,
            (Who::Owner, "forget") => {
                let name = text(request, "name");
                let gone = self.change(|s| {
                    let before = s.portals.len();
                    s.portals.retain(|p| !name.eq_ignore_ascii_case(&p.name));
                    before - s.portals.len()
                })?;
                send_line(io, &json!({ "gone": gone })).await
            }
            (Who::Owner, "stop") => {
                send_line(io, &json!({ "ok": true })).await?;
                self.stop.notify_one();
                Ok(())
            }
            _ => Err(Error::new("The agent does not know that request. Use the same version of Wharfkey on both machines.")),
        }
    }

    async fn compose(&self, request: &Value, io: &mut (impl AsyncBufRead + AsyncWrite + Unpin)) -> Result<()> {
        let conn = self.engine(&text(request, "engine")).await;
        let stacks = Compose::new(self.home.join("agent-stacks"));
        let (name, action) = (text(request, "name"), text(request, "action"));
        stacks.save(&json!({ "name": name, "conn": conn.conn, "yaml": request["yaml"], "env": request["env"] }))?;
        let folder = self.home.join("agent-stacks").join(&name);
        let stack = Stack { name, conn: conn.conn.clone(), own: true, files: vec![folder.join("compose.yaml")], folder };
        Compose::check(&stack, &action)?;
        send_line(io, &json!({ "ok": true })).await?;
        let task = Task::loose();
        let mut work = std::pin::pin!(stacks.act(stack, action, conn, task.clone()));
        loop {
            let ended = tokio::select! {
                result = &mut work => Some(result),
                () = pause(200) => None,
                _ = io.fill_buf() => return Ok(()), // the portal went away, so this was cancelled
            };
            for line in task.take_lines() {
                send_line(io, &json!({ "line": line })).await?;
            }
            match ended {
                None => {}
                Some(Ok(())) => return send_line(io, &json!({ "done": true })).await,
                Some(Err(e)) => return send_line(io, &json!({ "failed": e.message })).await,
            }
        }
    }

    async fn listen(self: Arc<Self>, socket: TcpListener) -> Result<()> {
        let acceptor = listener(&self.me)?;
        let places = Arc::new(Semaphore::new(512));
        let greetings = Arc::new(Greetings::default());
        loop {
            let Ok((tcp, from)) = socket.accept().await else {
                pause(100).await;
                continue;
            };
            let Some(greeting) = greetings.begin(from.ip()) else { continue };
            let Ok(place) = places.clone().try_acquire_owned() else { continue };
            let (agent, acceptor) = (self.clone(), acceptor.clone());
            tokio::spawn(async move {
                agent.welcome(tcp, acceptor, greeting).await;
                drop(place);
            });
        }
    }
}

pub async fn serve(home: &Path) -> Result<()> {
    prepare(home, None, None)?;
    let (podman, docker) = Conn::here();
    let agent = Arc::new(Agent::new(home, machine_name().await, podman, docker)?);
    let (listen, port) = {
        let s = agent.saved.lock().unwrap();
        (s.listen.clone(), s.port)
    };
    let socket = TcpListener::bind((listen.as_str(), port)).await.map_err(|e| match e.kind() {
        std::io::ErrorKind::AddrInUse => Error::new(format!("Port {port} is already in use. Choose another one: wharfkey agent --port 9011")),
        std::io::ErrorKind::AddrNotAvailable => Error::new(format!("{listen} is not an address of this machine")),
        _ => Error::from(e),
    })?;
    println!("{} The agent listens on {listen}, port {port}", iso_time(now_ms()));
    tokio::select! {
        result = agent.clone().listen(socket) => result?,
        () = agent.stop.notified() => {}
        () = crate::server::asked_to_stop() => {}
    }
    pause(200).await;
    Ok(())
}

// -- Commands on the agent's machine ---------------------------------------------------------------

/// Asks the agent that runs with this data folder. None: it does not run.
pub async fn own(home: &Path, request: &Value) -> Option<Value> {
    let s = saved(home)?;
    let host = if s.listen == "0.0.0.0" { "127.0.0.1" } else { s.listen.as_str() };
    // Windows takes seconds to say that nothing listens; being able to listen ourselves says it at once.
    if std::net::TcpListener::bind((s.listen.as_str(), s.port)).is_ok() {
        return None;
    }
    let me = Identity::from_seed(&decode(&s.seed)?).ok()?;
    let link = Link::new(host, s.port, me.public, "", &me).ok()?;
    link.ask(request).await.ok().map(|(_, answer)| answer)
}

/// "wharfkey agent join": this agent trusts the portal that made the code, and reports to it.
/// Returns what the portal said, or why it could not be reached.
pub async fn accept(home: &Path, code: &Code) -> Result<Value> {
    let key = encode(&code.key);
    own(home, &json!({ "do": "trust", "key": key, "secret": encode(&code.secret) })).await.ok_or_else(|| Error::new("The agent does not answer"))?;
    let status = own(home, &json!({ "do": "status" })).await.unwrap_or_default();
    let s = saved(home).ok_or_else(|| Error::new("agent.json could not be read"))?;
    let me = Identity::from_seed(&decode(&s.seed).ok_or_else(|| Error::new("agent.json has no key in it"))?)?;
    let request = json!({ "do": "announce", "secret": encode(&code.secret), "name": machine_name().await, "port": s.port, "engines": status["engines"] });
    for host in &code.hosts {
        match Link::new(&host.to_string(), code.port, code.key, "", &me)?.ask(&request).await {
            Ok((_, answer)) => {
                own(home, &json!({ "do": "name", "key": key, "name": answer["name"] })).await;
                return Ok(answer);
            }
            Err(e) if e.status == 403 => return Err(e),
            Err(_) => {}
        }
    }
    Ok(Value::Null)
}

const UNIT: &str = "wharfkey-agent.service";
const LAUNCHD: &str = "cloud.jahmed.wharfkey-agent";

/// Mac: starts when you sign in.
pub async fn set_launch_agent(home: &Path, on: bool) -> Result<String> {
    let folder = PathBuf::from(std::env::var("HOME").map_err(|_| Error::new("Your home folder was not found"))?).join("Library/LaunchAgents");
    let file = folder.join(format!("{LAUNCHD}.plist"));
    let path = file.to_string_lossy().into_owned();
    if file.exists() {
        run("launchctl", &["unload", "-w", &path], 15_000, &[]).await;
        std::fs::remove_file(&file)?;
    }
    if !on {
        return Ok("The agent no longer starts by itself.".into());
    }
    prepare(home, None, None)?;
    let plain = |p: &Path| p.to_string_lossy().replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;");
    let log = plain(&home.join("agent.log"));
    std::fs::create_dir_all(&folder)?;
    std::fs::write(&file, format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\"><dict>\n<key>Label</key><string>{LAUNCHD}</string>\n<key>ProgramArguments</key><array><string>{}</string><string>agent</string><string>serve</string><string>--home</string><string>{}</string></array>\n<key>EnvironmentVariables</key><dict><key>PATH</key><string>/usr/local/bin:/opt/homebrew/bin:/opt/podman/bin:/usr/bin:/bin:/usr/sbin:/sbin</string></dict>\n<key>RunAtLoad</key><true/>\n<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>\n<key>StandardOutPath</key><string>{log}</string><key>StandardErrorPath</key><string>{log}</string>\n</dict></plist>\n",
        plain(&std::env::current_exe()?), plain(home)
    ))?;
    let r = run("launchctl", &["load", "-w", &path], 15_000, &[]).await;
    if r.code != 0 || r.err.contains("failed") {
        return Err(Error::new(clean_err(&r.err)));
    }
    Ok("The agent runs now, and starts when you sign in.".into())
}

/// Linux: a systemd service. For root it starts with the machine, for others when they sign in, or
/// with the machine too if that is allowed for them.
pub async fn set_service(home: &Path, on: bool) -> Result<String> {
    let root = run("id", &["-u"], 5000, &[]).await.out.trim() == "0";
    let folder = if root { PathBuf::from("/etc/systemd/system") } else { PathBuf::from(std::env::var("HOME").map_err(|_| Error::new("Your home folder was not found"))?).join(".config/systemd/user") };
    let user: &[&str] = if root { &[] } else { &["--user"] };
    let systemctl = |args: &[&str]| {
        let args: Vec<String> = user.iter().chain(args).map(|a| a.to_string()).collect();
        async move {
            let r = run("systemctl", &args, 30_000, &[]).await;
            if r.code == 0 { Ok(()) } else if r.not_found { Err(Error::new("This system has no systemd. Start “wharfkey agent serve” the way your system starts its services.")) } else { Err(Error::new(clean_err(&r.err))) }
        }
    };
    let file = folder.join(UNIT);
    if !on {
        let _ = systemctl(&["disable", "--now", UNIT]).await;
        let _ = std::fs::remove_file(&file);
        let _ = systemctl(&["daemon-reload"]).await;
        return Ok("The agent no longer starts by itself.".into());
    }
    prepare(home, None, None)?;
    let quoted = |p: &Path| format!("\"{}\"", p.to_string_lossy().replace('\\', "\\\\").replace('"', "\\\"").replace('%', "%%").replace('$', "$$"));
    let unit = format!(
        "[Unit]\nDescription=Wharfkey agent\nAfter=network-online.target docker.service\nWants=network-online.target\n\n[Service]\nExecStart={} agent serve --home {}\nRestart=on-failure\nRestartSec=5\n\n[Install]\nWantedBy={}\n",
        quoted(&std::env::current_exe()?), quoted(home), if root { "multi-user.target" } else { "default.target" }
    );
    std::fs::create_dir_all(&folder)?;
    std::fs::write(&file, unit)?;
    systemctl(&["daemon-reload"]).await?;
    systemctl(&["enable", UNIT]).await?;
    systemctl(&["restart", UNIT]).await?; // also when an older version was running
    if root || run("loginctl", &["enable-linger"], 10_000, &[]).await.code == 0 {
        return Ok("The agent runs now, and starts with this machine.".into());
    }
    Ok("The agent runs now, and starts when you sign in.".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::client::{Client, Target};
    use crate::connections::Kind;
    use crate::store::tests::Temp;

    #[test]
    fn codes_survive_line_breaks_but_not_mistakes() {
        let code = Code { key: random(), secret: random(), port: 9010, hosts: vec![Ipv4Addr::new(192, 168, 1, 20), Ipv4Addr::new(10, 0, 0, 5)] };
        let written = code.write(JOIN);
        assert_eq!(Code::read(JOIN, &written).unwrap(), code);
        assert!(Code::read(INVITE, &written).is_err(), "the other kind");
        assert_eq!(Code::read(JOIN, &format!("  {}\r\n {} ", &written[..40], &written[40..])).unwrap(), code);
        let mut wrong = written.clone();
        wrong.replace_range(20..21, if &written[20..21] == "A" { "B" } else { "A" });
        for bad in [wrong.as_str(), &written[..written.len() - 1], "wk1-", "wk1-AAAA", "hello", ""] {
            assert_eq!(Code::read(JOIN, bad).unwrap_err().status, 400, "{bad}");
        }
        assert!(own_addresses().iter().all(|a| !a.is_loopback()));
    }

    #[test]
    fn keys_are_made_once_and_kept() {
        let t = Temp::new();
        let first = Identity::of_portal(&t.0).unwrap().public;
        assert_eq!(Identity::of_portal(&t.0).unwrap().public, first);
        assert_ne!(Identity::from_seed(&random()).unwrap().public, first);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(t.0.join("portal-key.json")).unwrap().permissions().mode() & 0o777, 0o600);
        }
    }

    #[test]
    fn a_key_that_cannot_be_read_is_not_replaced() {
        let t = Temp::new();
        for file in ["portal-key.json", "agent.json"] {
            std::fs::create_dir(t.0.join(file)).unwrap(); // there, but not readable as a file
        }
        assert!(Identity::of_portal(&t.0).err().unwrap().message.contains("could not be read"));
        assert!(prepare(&t.0, None, None).unwrap_err().message.contains("could not be read"));
    }

    /// Answers like Docker, once per connection.
    async fn engine() -> Target {
        let socket = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = socket.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut tcp, _)) = socket.accept().await {
                tokio::spawn(async move {
                    let mut buf = [0u8; 2048];
                    let _ = tcp.read(&mut buf).await;
                    let body = r#"{"Version":"27.4.1","Platform":{"Name":"Docker Engine"},"Components":[]}"#;
                    let _ = tcp.write_all(format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}", body.len()).as_bytes()).await;
                });
            }
        });
        Target::Tcp { host: "127.0.0.1".into(), port }
    }

    async fn agent(t: &Temp) -> Arc<Agent> {
        let socket = TcpListener::bind("127.0.0.1:0").await.unwrap();
        prepare(&t.0, Some(socket.local_addr().unwrap().port()), Some("127.0.0.1")).unwrap();
        let nothing = Conn::with_target(Kind::Podman, Target::Tcp { host: "127.0.0.1".into(), port: 1 });
        let agent = Arc::new(Agent::new(&t.0, "nas".into(), nothing, Conn::with_target(Kind::Docker, engine().await)).unwrap());
        tokio::spawn(agent.clone().listen(socket));
        agent
    }

    #[tokio::test]
    async fn joining_once_opens_the_engine_and_nothing_else_does() {
        let (there, here, elsewhere) = (Temp::new(), Temp::new(), Temp::new());
        let agent = agent(&there).await;
        let port = agent.saved.lock().unwrap().port;
        let link = |home: &Temp, key: Key| Link::new("127.0.0.1", port, key, "docker", &Identity::of_portal(&home.0).unwrap()).unwrap();
        let key = agent.me.public;

        // Before joining: not even a question is answered.
        for what in ["engine", "compose", "leave", "status", "code", "stop", "forget", ""] {
            assert_eq!(link(&here, key).ask(&json!({ "do": what })).await.unwrap_err().status, 403, "{what}");
        }
        // No code was made yet, so none is right. An empty secret is not right either.
        for secret in ["", "AAAAAAAAAAAAAAAAAAAAAA"] {
            assert_eq!(link(&here, key).ask(&json!({ "do": "join", "secret": secret })).await.unwrap_err().status, 403);
        }
        let mut code = Code::read(JOIN, &agent.new_code()).unwrap();
        assert_eq!((code.port, code.hosts.clone()), (port, vec![Ipv4Addr::LOCALHOST]));
        let secret = std::mem::take(&mut code.secret);
        assert!(join(&code, "", &here.0).await.is_err(), "a wrong secret");
        code.secret = secret;
        let joined = join(&code, "", &here.0).await.unwrap();
        assert_eq!((joined.name.as_str(), joined.engines), ("nas", vec![("docker".to_string(), "Docker".to_string())]));
        assert!(join(&code, "", &elsewhere.0).await.unwrap_err_message().contains("already used"), "a code works once");

        // The engine answers through the agent, as if it were here.
        let client = Client::new(Target::Agent(Arc::new(link(&here, key))));
        for _ in 0..3 {
            assert_eq!(client.get("/version").await.unwrap()["Version"], "27.4.1");
        }
        // Being a portal is not being the owner, and another portal is still a stranger.
        assert!(link(&here, key).ask(&json!({ "do": "stop" })).await.unwrap_err().message.contains("does not know"));
        assert_eq!(link(&elsewhere, key).engine().await.err().unwrap().status, 403);
        // Something else that listens there is noticed.
        assert!(link(&here, random()).engine().await.err().unwrap().message.contains("not the one you joined"));

        assert_eq!(own(&there.0, &json!({ "do": "status" })).await.unwrap()["portals"].as_array().unwrap().len(), 1);
        link(&here, key).leave().await.unwrap();
        assert!(client.get("/version").await.unwrap_err().message.contains("no longer allowed"));
        assert!(saved(&there.0).unwrap().portals.is_empty());
    }

    #[test]
    fn the_proof_is_a_real_hmac() {
        // RFC 4231, test case 2
        assert_eq!(crate::util::hex(&hmac(b"Jefe", b"what do ya want for nothing?")), "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
    }

    #[tokio::test]
    async fn an_agent_is_only_believed_with_the_secret_of_the_command() {
        let (there, here, elsewhere) = (Temp::new(), Temp::new(), Temp::new());
        let agent = agent(&there).await;
        let port = agent.saved.lock().unwrap().port;
        let (me, secret) = (Identity::of_portal(&here.0).unwrap(), random::<16>());
        let claim = |who: Arc<Identity>, secret: [u8; 16]| async move { meet("127.0.0.1", port, &who, &secret).await };
        assert!(claim(me.clone(), secret).await.is_err(), "it was not set up yet");
        own(&there.0, &json!({ "do": "trust", "key": encode(&me.public), "secret": encode(&secret) })).await.unwrap();
        assert!(claim(me.clone(), random()).await.is_err(), "another secret");
        assert!(claim(Identity::of_portal(&elsewhere.0).unwrap(), secret).await.is_err(), "another portal that knows the secret");
        let joined = claim(me.clone(), secret).await.unwrap();
        own(&there.0, &json!({ "do": "name", "key": encode(&me.public), "name": "desk" })).await.unwrap();
        own(&there.0, &json!({ "do": "trust", "key": encode(&me.public), "secret": encode(&secret) })).await.unwrap();
        assert_eq!(agent.saved.lock().unwrap().portals.iter().map(|p| p.name.as_str()).collect::<Vec<_>>(), ["desk"], "once, with its name");
        assert_eq!((joined.name.as_str(), joined.key), ("nas", encode(&agent.me.public)));
        // Once it is in use, the secret is gone.
        Link::new("127.0.0.1", port, agent.me.public, "docker", &me).unwrap().engine().await.unwrap();
        assert!(claim(me.clone(), secret).await.is_err());
        assert!(!std::fs::read_to_string(saved_file(&there.0)).unwrap().contains(&encode(&secret)));
    }

    /// Public keys are no secret, so showing one must not be enough.
    #[tokio::test]
    async fn showing_a_key_without_owning_it_is_refused() {
        let (there, here) = (Temp::new(), Temp::new());
        let agent = agent(&there).await;
        let code = Code::read(JOIN, &agent.new_code()).unwrap();
        join(&code, "", &here.0).await.unwrap();
        let portal = Identity::of_portal(&here.0).unwrap();
        let thief = Identity::from_seed(&random()).unwrap();
        let borrowed = |public: &Identity| Identity { public: public.public, certified: Arc::new(CertifiedKey::new(public.certified.cert.clone(), thief.certified.key.clone())) };
        for victim in [&*portal, &agent.me] {
            let link = Link::new("127.0.0.1", code.port, code.key, "docker", &borrowed(victim)).unwrap();
            assert!(link.engine().await.is_err() && link.ask(&json!({ "do": "status" })).await.is_err());
        }
        assert!(Link::new("127.0.0.1", code.port, code.key, "docker", &portal).unwrap().engine().await.is_ok(), "the real one still gets in");

        // The other way round: a false agent that shows the real agent's key.
        let socket = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = socket.local_addr().unwrap().port();
        let acceptor = listener(&borrowed(&agent.me)).unwrap();
        tokio::spawn(async move {
            while let Ok((tcp, _)) = socket.accept().await {
                let _ = acceptor.accept(tcp).await;
            }
        });
        assert!(Link::new("127.0.0.1", port, code.key, "docker", &portal).unwrap().greet().await.is_err());
    }

    #[tokio::test]
    async fn a_code_ends_by_itself_and_plain_connections_get_nothing() {
        let (there, here) = (Temp::new(), Temp::new());
        let agent = agent(&there).await;
        let code = Code::read(JOIN, &agent.new_code()).unwrap();
        agent.code.lock().unwrap().as_mut().unwrap().1 = Instant::now();
        assert!(join(&code, "", &here.0).await.unwrap_err_message().contains("too old"));
        let mut tcp = TcpStream::connect(("127.0.0.1", code.port)).await.unwrap();
        tcp.write_all(b"GET /containers/json HTTP/1.1\r\nHost: x\r\n\r\n").await.unwrap();
        let mut answer = Vec::new();
        let _ = tcp.read_to_end(&mut answer).await;
        assert!(!String::from_utf8_lossy(&answer).contains("HTTP"), "only a TLS alert");
    }

    #[tokio::test]
    async fn compose_checks_the_project_before_running_it() {
        let (there, here) = (Temp::new(), Temp::new());
        let agent = agent(&there).await;
        let code = Code::read(JOIN, &agent.new_code()).unwrap();
        join(&code, "", &here.0).await.unwrap();
        let link = Link::new("127.0.0.1", code.port, code.key, "docker", &Identity::of_portal(&here.0).unwrap()).unwrap();
        let task = Task::quiet();
        for (name, yaml, action) in [("../up", "services: {}", "up"), ("shop", "hello", "up"), ("shop", "services: {}", "rm -rf")] {
            assert!(link.compose(name, yaml, "", action, &task).await.is_err(), "{name} {yaml} {action}");
        }
    }

    trait Message {
        fn unwrap_err_message(self) -> String;
    }
    impl Message for Result<Joined> {
        fn unwrap_err_message(self) -> String {
            self.err().expect("this should not work").message
        }
    }
}
