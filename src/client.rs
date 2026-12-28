//! Speaks the Docker Engine API to one engine: over a local pipe or socket, plain TCP, TLS, SSH, or
//! through the Wharfkey agent on another machine (agent.rs).
//! SSH runs "docker system dial-stdio" on the server, so nothing has to be opened there.

use std::path::Path;
use std::pin::Pin;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::Duration;

use bytes::Bytes;
use http_body_util::combinators::UnsyncBoxBody;
use http_body_util::{BodyExt, Empty, Full};
use hyper::body::{Body, Frame, Incoming, SizeHint};
use hyper::client::conn::http1::SendRequest;
use hyper::Response;
use hyper_util::rt::TokioIo;
use serde_json::Value;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, ReadBuf};
use tokio::sync::OnceCell;
use tokio_rustls::rustls;
use tokio_rustls::rustls::pki_types::{pem::PemObject, CertificateDer, PrivateKeyDer};

use crate::agent::Link;
use crate::store::Server;
use crate::util::{command, pause, run, text, Error, Result};

const DIAL: &str = "command -v docker >/dev/null 2>&1 && exec docker system dial-stdio; exec podman system dial-stdio";

#[derive(Debug, Clone, PartialEq)]
pub enum Target {
    /// A Windows named pipe, or a Unix socket elsewhere.
    Socket(String),
    Tcp { host: String, port: u16 },
    Tls { host: String, port: u16, cert_dir: String },
    Command { cmd: String, args: Vec<String> },
    Agent(Arc<Link>),
    /// Something in the settings is wrong; this is what.
    Unusable(String),
    /// Podman's own connection, looked up when it is first needed.
    Podman,
}

/// Options for every ssh call. BatchMode: never wait for a password nobody can type.
pub fn ssh_args(server: &Server) -> Vec<String> {
    let mut args: Vec<String> = ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-o", "ServerAliveInterval=15"].map(String::from).into();
    if server.port > 0 {
        args.extend(["-p".into(), server.port.to_string()]);
    }
    if !server.key_file.is_empty() {
        args.extend(["-i".into(), server.key_file.clone()]);
    }
    args.push("--".into());
    args.push(if server.user.is_empty() { server.host.clone() } else { format!("{}@{}", server.user, server.host) });
    args
}

/// home: where this portal keeps its own key, which agents know it by.
pub fn target_of(server: &Server, home: &Path) -> Target {
    let port = |usual: u16| if server.port > 0 { server.port } else { usual };
    match server.r#type.as_str() {
        "tls" => Target::Tls { host: server.host.clone(), port: port(2376), cert_dir: server.cert_dir.clone() },
        "tcp" => Target::Tcp { host: server.host.clone(), port: port(2375) },
        "agent" => match Link::saved(server, home) {
            Ok(link) => Target::Agent(Arc::new(link)),
            Err(e) => Target::Unusable(e.message),
        },
        _ => {
            let mut args = ssh_args(server);
            args.push(DIAL.into());
            Target::Command { cmd: "ssh".into(), args }
        }
    }
}

/// "npipe:////./pipe/docker_engine", "unix:///run/x.sock", "tcp://host:2375"
pub fn parse_host(value: &str) -> Target {
    if let Some(path) = value.strip_prefix("npipe://") {
        return Target::Socket(path.replace('/', "\\"));
    }
    if let Some(path) = value.strip_prefix("unix://") {
        return Target::Socket(path.into());
    }
    if let Some(rest) = value.strip_prefix("tcp://").or_else(|| value.strip_prefix("http://")) {
        if let Ok(url) = url::Url::parse(&format!("http://{rest}")) {
            let host = url.host_str().unwrap_or("localhost").trim_matches(['[', ']']).to_string();
            // Port 80 is dropped by the parser because it is usual for http.
            let port = url.port().unwrap_or(if rest.contains(":80") { 80 } else { 2375 });
            return Target::Tcp { host, port };
        }
    }
    Target::Socket(value.into())
}

async fn podman_target() -> Result<Target> {
    if let Ok(host) = std::env::var("PORTAL_PODMAN_HOST") {
        return Ok(parse_host(&host));
    }
    if cfg!(target_os = "linux") {
        let r = run("podman", &["info", "--format", "{{.Host.RemoteSocket.Path}}"], 15000, &[]).await;
        return match r.out.trim() {
            "" => Err(Error::new("Podman is not running")),
            path => Ok(parse_host(if path.contains("://") { path } else { path.trim() })),
        };
    }
    let r = run("podman", &["machine", "inspect"], 15000, &[]).await;
    let info: Value = serde_json::from_str(&r.out).unwrap_or_default();
    let path = text(&info[0]["ConnectionInfo"], if cfg!(windows) { "PodmanPipe/Path" } else { "PodmanSocket/Path" });
    if path.is_empty() {
        return Err(Error::new("Podman is not running"));
    }
    Ok(Target::Socket(path))
}

// -- Streams -------------------------------------------------------------------------------------

pub trait Io: AsyncRead + AsyncWrite + Send + Unpin {}
impl<T: AsyncRead + AsyncWrite + Send + Unpin> Io for T {}

/// A program's output and input, used as if it were a network connection.
struct Dialled {
    _child: tokio::process::Child, // ended together with the connection
    io: tokio::io::Join<tokio::process::ChildStdout, tokio::process::ChildStdin>,
}

impl AsyncRead for Dialled {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.io).poll_read(cx, buf)
    }
}

impl AsyncWrite for Dialled {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, data: &[u8]) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut self.io).poll_write(cx, data)
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.io).poll_flush(cx)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.io).poll_shutdown(cx)
    }
}

pub type Sending = UnsyncBoxBody<Bytes, std::io::Error>;

fn nothing() -> Sending {
    Empty::new().map_err(|never| match never {}).boxed_unsync()
}

/// A file as the body of a request, counting what was sent.
pub struct FileBody {
    pub file: tokio::fs::File,
    pub size: u64,
    pub sent: u64,
    pub on_progress: Box<dyn Fn(f64) + Send>,
}

impl Body for FileBody {
    type Data = Bytes;
    type Error = std::io::Error;
    fn poll_frame(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<std::io::Result<Frame<Bytes>>>> {
        let mut space = vec![0u8; 128 * 1024];
        let mut buf = ReadBuf::new(&mut space);
        match Pin::new(&mut self.file).poll_read(cx, &mut buf) {
            Poll::Pending => Poll::Pending,
            Poll::Ready(Err(e)) => Poll::Ready(Some(Err(e))),
            Poll::Ready(Ok(())) => {
                let n = buf.filled().len();
                if n == 0 {
                    return Poll::Ready(None);
                }
                space.truncate(n);
                self.sent += n as u64;
                (self.on_progress)(self.sent as f64 / self.size.max(1) as f64);
                Poll::Ready(Some(Ok(Frame::data(space.into()))))
            }
        }
    }
    fn size_hint(&self) -> SizeHint {
        SizeHint::with_exact(self.size - self.sent.min(self.size))
    }
}

// -- The client ----------------------------------------------------------------------------------

pub struct Client {
    source: Target,
    target: OnceCell<Target>,
    /// Only connections through a program are kept: starting ssh takes seconds, all others open in
    /// milliseconds. (Podman's Windows pipe also goes dead when idle, without telling.)
    idle: Mutex<Vec<SendRequest<Sending>>>,
    /// What the last program said when it gave up.
    last_words: Arc<Mutex<String>>,
}

/// The answer, and the connection it came over.
pub struct Reply {
    pub body: Incoming,
    sender: SendRequest<Sending>,
}

enum Trouble {
    NotFound,
    Refused,
    NoAnswer,
    NoHost,
    /// Already explained.
    Said(String),
    Other(String),
}

fn trouble(e: &std::io::Error) -> Trouble {
    use std::io::ErrorKind as K;
    match e.kind() {
        K::NotFound => Trouble::NotFound,
        K::ConnectionRefused => Trouble::Refused,
        K::TimedOut | K::HostUnreachable | K::NetworkUnreachable => Trouble::NoAnswer,
        _ => Trouble::Other(e.to_string()),
    }
}

/// Turns what a connection or ssh reports into something you can act on.
fn friendly(t: Trouble, target: &Target) -> String {
    let who = match target {
        Target::Tcp { host, .. } | Target::Tls { host, .. } => host.as_str(),
        Target::Command { .. } => "The server",
        _ => "The engine",
    };
    let message = match t {
        Trouble::NotFound => return "Not running or not installed.".into(),
        Trouble::Refused => return format!("{who} refused the connection. Check that Docker listens on that port."),
        Trouble::NoAnswer => return format!("{who} did not answer in time."),
        Trouble::NoHost => return format!("No server called {who} was found on the network."),
        Trouble::Said(m) => return m,
        Trouble::Other(m) => m,
    };
    let m = message.to_lowercase();
    if m.contains("host key verification failed") {
        "This PC does not know that server yet. Run the ssh command once in a terminal and confirm the server, then try again.".into()
    } else if m.contains("permission denied") && matches!(target, Target::Socket(_)) {
        "You may not use Docker on that machine. Add your user to the docker group there, then sign in again.".into()
    } else if m.contains("permission denied") {
        if ["docker", "podman", ".sock"].iter().any(|w| m.contains(w)) {
            "Signed in, but that user may not use Docker on the server. Add the user to the docker group there.".into()
        } else {
            "The server refused the SSH key. Check the user name, and that your public key is on the server.".into()
        }
    } else if m.contains("could not resolve") {
        "No server with that name was found on the network.".into()
    } else if m.contains("connection refused") {
        format!("{who} refused the connection. Check that Docker listens on that port.")
    } else if m.contains("timed out") || m.contains("no route to host") {
        format!("{who} did not answer in time.")
    } else {
        message
    }
}

impl Client {
    pub fn new(source: Target) -> Client {
        Client { source, target: OnceCell::new(), idle: Mutex::default(), last_words: Arc::default() }
    }

    /// How many questions to ask side by side. Over SSH each one more is another sign-in, which servers
    /// limit; an agent takes a limited number of new connections too.
    pub fn at_once(&self) -> usize {
        match &self.source {
            Target::Command { .. } => 2,
            Target::Tcp { .. } | Target::Tls { .. } | Target::Agent(_) => 8,
            _ => 24,
        }
    }

    async fn target(&self) -> Result<&Target> {
        let find = || async {
            match &self.source {
                Target::Podman => podman_target().await,
                other => Ok(other.clone()),
            }
        };
        self.target.get_or_try_init(find).await
    }

    async fn connect(&self, target: &Target) -> std::result::Result<Box<dyn Io>, Trouble> {
        let tcp = |host: String, port: u16| async move {
            let addresses: Vec<_> = tokio::net::lookup_host((host.as_str(), port)).await.map_err(|_| Trouble::NoHost)?.collect();
            tokio::net::TcpStream::connect(addresses.as_slice()).await.map_err(|e| trouble(&e))
        };
        Ok(match target {
            Target::Socket(path) => open_socket(path).await.map_err(|e| trouble(&e))?,
            Target::Tcp { host, port } => Box::new(tcp(host.clone(), *port).await?),
            Target::Tls { host, port, cert_dir } => {
                let config = tls_config(cert_dir).map_err(|e| Trouble::Other(e.message))?;
                let name = rustls::pki_types::ServerName::try_from(host.clone()).map_err(|e| Trouble::Other(e.to_string()))?;
                let stream = tcp(host.clone(), *port).await?;
                Box::new(tokio_rustls::TlsConnector::from(Arc::new(config)).connect(name, stream).await.map_err(|e| Trouble::Other(e.to_string()))?)
            }
            Target::Command { cmd, args } => {
                let spawned = command(cmd).args(args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true).spawn();
                let mut child = spawned.map_err(|e| match e.kind() {
                    std::io::ErrorKind::NotFound => Trouble::Other(format!("{cmd} is not installed on this PC")),
                    _ => Trouble::Other(e.to_string()),
                })?;
                let mut stderr = child.stderr.take().expect("stderr is piped");
                let words = self.last_words.clone();
                words.lock().unwrap().clear();
                tokio::spawn(async move {
                    let mut buf = [0u8; 1024];
                    while let Ok(n @ 1..) = stderr.read(&mut buf).await {
                        let mut words = words.lock().unwrap();
                        if words.len() < 4000 {
                            words.push_str(&String::from_utf8_lossy(&buf[..n]));
                        }
                    }
                });
                let io = tokio::io::join(child.stdout.take().expect("stdout is piped"), child.stdin.take().expect("stdin is piped"));
                Box::new(Dialled { _child: child, io })
            }
            Target::Agent(link) => Box::new(link.engine().await.map_err(|e| Trouble::Said(e.message))?),
            Target::Unusable(why) => return Err(Trouble::Said(why.clone())),
            Target::Podman => return Err(Trouble::NotFound),
        })
    }

    /// A bare connection to the engine, to pass on.
    pub async fn dial(&self) -> Result<Box<dyn Io>> {
        let target = self.target().await?;
        let problem = match tokio::time::timeout(Duration::from_secs(10), self.connect(target)).await {
            Ok(Ok(io)) => return Ok(io),
            Ok(Err(problem)) => problem,
            Err(_) => Trouble::NoAnswer,
        };
        Err(Error::with(502, friendly(problem, target)))
    }

    async fn attempt(&self, target: &Target, method: &str, url: &str, body: Sending, json: bool) -> std::result::Result<Response<Reply>, Trouble> {
        // "connection error" says little. What caused it, such as a refused certificate, is one step further.
        let other = |e: hyper::Error| Trouble::Other(match std::error::Error::source(&e) {
            Some(cause) => format!("{e}: {cause}"),
            None => e.to_string(),
        });
        let kept = {
            let mut idle = self.idle.lock().unwrap();
            idle.retain(|s| !s.is_closed());
            idle.iter().position(SendRequest::is_ready).map(|at| idle.swap_remove(at))
        };
        let mut sender = match kept {
            Some(sender) => sender,
            None => {
                let (sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(self.connect(target).await?)).await.map_err(other)?;
                tokio::spawn(connection);
                sender
            }
        };
        let host = match target {
            Target::Tcp { host, port } | Target::Tls { host, port, .. } => format!("{host}:{port}"),
            _ => "docker".into(),
        };
        let mut request = hyper::Request::builder().method(method).uri(url).header("Host", host);
        if json {
            request = request.header("Content-Type", "application/json");
        } else if body.size_hint().lower() > 0 {
            request = request.header("Content-Type", "application/x-tar");
        } else if method != "GET" {
            request = request.header("Content-Length", "0");
        }
        let request = request.body(body).map_err(|e| Trouble::Other(e.to_string()))?;
        let response = sender.send_request(request).await.map_err(other)?;
        Ok(response.map(|body| Reply { body, sender }))
    }

    /// Resolves when the answer begins; `timeout_ms` covers the wait until then.
    async fn open(&self, method: &str, url: &str, body: Sending, json: bool, timeout_ms: u64) -> Result<Response<Reply>> {
        let target = self.target().await?;
        let result = tokio::time::timeout(Duration::from_millis(timeout_ms), self.attempt(target, method, url, body, json)).await;
        let problem = match result {
            Ok(Ok(response)) => return Ok(response),
            Err(_) => Trouble::NoAnswer,
            Ok(Err(Trouble::Other(message))) if matches!(target, Target::Command { .. }) && !message.contains("not installed") => {
                pause(250).await; // a program that gave up explains itself a moment later
                let words = self.last_words.lock().unwrap().trim().to_string();
                Trouble::Other(if words.is_empty() { "The connection was closed".into() } else { words })
            }
            Ok(Err(problem)) => problem,
        };
        Err(Error::with(502, friendly(problem, target)))
    }

    async fn checked(&self, method: &str, url: &str, body: Sending, json: bool, timeout_ms: u64) -> Result<Reply> {
        let response = self.open(method, url, body, json, timeout_ms).await?;
        let status = response.status().as_u16();
        let mut reply = response.into_body();
        if status < 400 {
            return Ok(reply);
        }
        let bytes = read_all(&mut reply.body, 65536).await?;
        let text = String::from_utf8_lossy(&bytes).trim().to_string();
        let parsed: Value = serde_json::from_str(&text).unwrap_or_default();
        let message = ["message", "cause"].iter().find_map(|k| parsed[k].as_str()).filter(|m| !m.is_empty()).unwrap_or(&text);
        let message = if message.is_empty() { format!("The engine answered with error {status}") } else { message.to_string() };
        Err(Error { message, status: if status == 404 { 404 } else { 502 }, engine: status })
    }

    /// The whole answer.
    pub async fn raw(&self, method: &str, url: &str, body: Option<&Value>, timeout_ms: u64) -> Result<Vec<u8>> {
        let sending = match body {
            Some(v) => Full::new(Bytes::from(serde_json::to_vec(v)?)).map_err(|never| match never {}).boxed_unsync(),
            None => nothing(),
        };
        let mut reply = self.checked(method, url, sending, body.is_some(), timeout_ms).await?;
        // An engine can also fall silent halfway.
        let reading = tokio::time::timeout(Duration::from_millis(timeout_ms), read_all(&mut reply.body, 64 << 20));
        let bytes = reading.await.map_err(|_| Error::with(502, "The engine stopped in the middle of its answer."))??;
        if matches!(self.target.get(), Some(Target::Command { .. })) && bytes.len() < 64 << 20 {
            let mut idle = self.idle.lock().unwrap();
            if idle.len() < 2 {
                idle.push(reply.sender);
            }
        }
        Ok(bytes)
    }

    pub async fn json(&self, method: &str, url: &str, body: Option<&Value>, timeout_ms: u64) -> Result<Value> {
        let bytes = self.raw(method, url, body, timeout_ms).await?;
        Ok(if bytes.is_empty() { Value::Null } else { serde_json::from_slice(&bytes)? })
    }

    pub async fn get(&self, url: &str) -> Result<Value> {
        self.json("GET", url, None, 10000).await
    }

    /// For answers that keep coming, such as a download: the caller reads the body.
    pub async fn stream(&self, method: &str, url: &str, body: Option<&Value>, timeout_ms: u64) -> Result<Reply> {
        let sending = match body {
            Some(v) => Full::new(Bytes::from(serde_json::to_vec(v)?)).map_err(|never| match never {}).boxed_unsync(),
            None => nothing(),
        };
        self.checked(method, url, sending, body.is_some(), timeout_ms).await
    }

    pub async fn upload(&self, url: &str, file: FileBody, timeout_ms: u64) -> Result<Reply> {
        self.checked("POST", url, file.boxed_unsync(), false, timeout_ms).await
    }

    pub fn close(&self) {
        self.idle.lock().unwrap().clear();
    }
}

pub async fn read_all(body: &mut Incoming, max: usize) -> Result<Vec<u8>> {
    let mut all = Vec::new();
    while let Some(frame) = body.frame().await {
        if let Ok(data) = frame.map_err(|e| Error::with(502, e.to_string()))?.into_data() {
            all.extend_from_slice(&data);
            if all.len() > max {
                break;
            }
        }
    }
    Ok(all)
}

#[cfg(windows)]
async fn open_socket(path: &str) -> std::io::Result<Box<dyn Io>> {
    const BUSY: i32 = 231;
    for _ in 0..100 {
        match tokio::net::windows::named_pipe::ClientOptions::new().open(path) {
            Ok(pipe) => return Ok(Box::new(pipe)),
            Err(e) if e.raw_os_error() == Some(BUSY) => pause(50).await,
            Err(e) => return Err(e),
        }
    }
    Err(std::io::ErrorKind::TimedOut.into())
}

#[cfg(unix)]
async fn open_socket(path: &str) -> std::io::Result<Box<dyn Io>> {
    Ok(Box::new(tokio::net::UnixStream::connect(path).await?))
}

/// ring needs no extra build tools on any system. It only lacks algorithms Docker does not use.
#[allow(deprecated)]
pub fn tls_provider() -> Arc<rustls::crypto::CryptoProvider> {
    Arc::new(rustls::crypto::ring::default_provider())
}

fn tls_config(cert_dir: &str) -> Result<rustls::ClientConfig> {
    let problem = |e: &dyn std::fmt::Display| Error::new(e.to_string());
    let read = |name: &str| std::fs::read(Path::new(cert_dir).join(name)).map_err(|e| Error::new(format!("{name}: {e}")));
    let certificates = |name: &str| -> Result<Vec<CertificateDer<'static>>> {
        let found = CertificateDer::pem_slice_iter(&read(name)?).collect::<std::result::Result<Vec<_>, _>>().map_err(|e| Error::new(format!("{name}: {e}")))?;
        if found.is_empty() { Err(Error::new(format!("{name} has no certificate in it"))) } else { Ok(found) }
    };
    let mut roots = rustls::RootCertStore::empty();
    if cert_dir.is_empty() {
        roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    } else {
        for cert in certificates("ca.pem")? {
            roots.add(cert).map_err(|e| problem(&e))?;
        }
    }
    let config = rustls::ClientConfig::builder_with_provider(tls_provider())
        .with_safe_default_protocol_versions()
        .map_err(|e| problem(&e))?
        .with_root_certificates(roots);
    if cert_dir.is_empty() {
        return Ok(config.with_no_client_auth());
    }
    let key = PrivateKeyDer::from_pem_slice(&read("key.pem")?).map_err(|_| Error::new("key.pem has no private key in it"))?;
    config.with_client_auth_cert(certificates("cert.pem")?, key).map_err(|e| problem(&e))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses_and_ssh_options() {
        assert_eq!(parse_host("npipe:////./pipe/docker_engine"), Target::Socket(r"\\.\pipe\docker_engine".into()));
        assert_eq!(parse_host("unix:///run/x.sock"), Target::Socket("/run/x.sock".into()));
        assert_eq!(parse_host("tcp://box:2380"), Target::Tcp { host: "box".into(), port: 2380 });
        assert_eq!(parse_host("tcp://box"), Target::Tcp { host: "box".into(), port: 2375 });
        let args = ssh_args(&Server { host: "box".into(), user: "me".into(), port: 2222, ..Server::default() });
        assert!(args.ends_with(&["-p".into(), "2222".into(), "--".into(), "me@box".into()]) && args.contains(&"BatchMode=yes".to_string()));
    }

    #[test]
    fn certificates_that_cannot_be_used_are_named() {
        let t = crate::store::tests::Temp::new();
        let folder = t.0.to_string_lossy().into_owned();
        assert!(tls_config(&folder).unwrap_err().message.starts_with("ca.pem: "));
        std::fs::write(t.0.join("ca.pem"), "hello").unwrap();
        assert_eq!(tls_config(&folder).unwrap_err().message, "ca.pem has no certificate in it");
        assert!(tls_config("").is_ok(), "the usual ones, without a folder");
    }

    #[test]
    fn problems_are_explained() {
        let ssh = Target::Command { cmd: "ssh".into(), args: vec![] };
        let say = |m: &str| friendly(Trouble::Other(m.into()), &ssh);
        assert!(say("Host key verification failed.").contains("confirm the server"));
        assert!(say("me@box: Permission denied (publickey).").contains("refused the SSH key"));
        assert!(say("permission denied while trying to connect to the Docker daemon socket").contains("docker group"));
        assert_eq!(say("something new"), "something new");
    }

    #[tokio::test]
    async fn an_engine_that_falls_silent_halfway_does_not_hold_us_for_ever() {
        use tokio::io::AsyncWriteExt;
        let engine = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = engine.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (mut s, _) = engine.accept().await.unwrap();
            let _ = s.read(&mut [0u8; 1024]).await;
            s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n{").await.unwrap();
            std::future::pending::<()>().await;
        });
        let e = Client::new(Target::Tcp { host: "127.0.0.1".into(), port }).json("GET", "/version", None, 1000).await.unwrap_err();
        assert!(e.message.contains("in the middle"), "{}", e.message);
    }

    #[tokio::test]
    async fn a_program_that_is_missing_or_gives_up_says_so() {
        let missing = Client::new(Target::Command { cmd: "no-such-program".into(), args: vec![] });
        assert!(missing.get("/version").await.unwrap_err().message.contains("not installed"));
        let (cmd, args) = if cfg!(windows) { ("cmd.exe", vec!["/c", "echo Permission denied (publickey) 1>&2"]) } else { ("sh", vec!["-c", "echo 'Permission denied (publickey)' 1>&2"]) };
        let refused = Client::new(Target::Command { cmd: cmd.into(), args: args.into_iter().map(String::from).collect() });
        assert!(refused.get("/version").await.unwrap_err().message.contains("refused the SSH key"));
        let nobody = Client::new(Target::Tcp { host: "127.0.0.1".into(), port: 1 });
        let e = nobody.json("GET", "/version", None, 8000).await.unwrap_err();
        assert!(e.message.contains("refused the connection") || e.message.contains("did not answer"), "{}", e.message);
        let unknown = Client::new(Target::Tcp { host: "no-such-box.invalid".into(), port: 1 });
        assert!(unknown.json("GET", "/version", None, 8000).await.unwrap_err().message.contains("No server called no-such-box.invalid"));
    }
}
