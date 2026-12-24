//! Is a local page answering, is a port free, and which programs listen on this PC.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use http_body_util::Empty;
use hyper_util::rt::TokioIo;
use serde::Serialize;
use serde_json::{json, Value};
use tokio::net::TcpStream;
use tokio_rustls::rustls;
use url::Url;

use crate::util::{now_ms, run, text, Error, Result};

pub fn host_of(url: &str) -> Option<String> {
    let url = Url::parse(url).ok().filter(|u| ["http", "https"].contains(&u.scheme()))?;
    url.host_str().map(|h| h.trim_matches(['[', ']']).to_lowercase())
}

pub fn is_local(host: &str) -> bool {
    ["localhost", "127.0.0.1", "::1"].contains(&host)
}

/// Tries every address at once: on Windows a closed local port takes seconds to say no.
async fn connect(host: &str, port: u16) -> Option<TcpStream> {
    let mut tries = tokio::task::JoinSet::new();
    for address in tokio::net::lookup_host((host, port)).await.ok()? {
        tries.spawn(TcpStream::connect(address));
    }
    while let Some(result) = tries.join_next().await {
        if let Ok(Ok(stream)) = result {
            return Some(stream);
        }
    }
    None
}

/// Any HTTP answer counts, even an error page: it means the app is up.
pub async fn answers(url: &str) -> bool {
    tokio::time::timeout(Duration::from_millis(1500), ask(url)).await.ok().flatten().is_some()
}

async fn ask(url: &str) -> Option<()> {
    let url = Url::parse(url).ok()?;
    let host = url.host_str()?.trim_matches(['[', ']']).to_string();
    let port = url.port_or_known_default()?;
    let stream = connect(&host, port).await?;
    let path = url[url::Position::BeforePath..url::Position::AfterQuery].to_string();
    let request = hyper::Request::builder().method("HEAD").uri(path).header("Host", format!("{}:{port}", url.host_str()?)).body(Empty::<bytes::Bytes>::new()).ok()?;
    if url.scheme() == "https" {
        // Test pages use certificates nobody signed. Only whether something answers matters here.
        let config = rustls::ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider())).with_safe_default_protocol_versions().ok()?;
        let config = config.dangerous().with_custom_certificate_verifier(Arc::new(AnyCertificate)).with_no_client_auth();
        let name = rustls::pki_types::ServerName::try_from(host).ok()?;
        let stream = tokio_rustls::TlsConnector::from(Arc::new(config)).connect(name, stream).await.ok()?;
        return head(TokioIo::new(stream), request).await;
    }
    head(TokioIo::new(stream), request).await
}

async fn head<T: hyper::rt::Read + hyper::rt::Write + Unpin + Send + 'static>(io: T, request: hyper::Request<Empty<bytes::Bytes>>) -> Option<()> {
    let (mut sender, connection) = hyper::client::conn::http1::handshake(io).await.ok()?;
    tokio::spawn(connection);
    sender.send_request(request).await.ok().map(|_| ())
}

#[derive(Debug)]
struct AnyCertificate;

impl rustls::client::danger::ServerCertVerifier for AnyCertificate {
    fn verify_server_cert(
        &self, _: &rustls::pki_types::CertificateDer<'_>, _: &[rustls::pki_types::CertificateDer<'_>], _: &rustls::pki_types::ServerName<'_>, _: &[u8], _: rustls::pki_types::UnixTime,
    ) -> std::result::Result<rustls::client::danger::ServerCertVerified, rustls::Error> {
        Ok(rustls::client::danger::ServerCertVerified::assertion())
    }
    fn verify_tls12_signature(&self, _: &[u8], _: &rustls::pki_types::CertificateDer<'_>, _: &rustls::DigitallySignedStruct) -> std::result::Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        Ok(rustls::client::danger::HandshakeSignatureValid::assertion())
    }
    fn verify_tls13_signature(&self, _: &[u8], _: &rustls::pki_types::CertificateDer<'_>, _: &rustls::DigitallySignedStruct) -> std::result::Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        Ok(rustls::client::danger::HandshakeSignatureValid::assertion())
    }
    fn supported_verify_schemes(&self) -> Vec<rustls::SignatureScheme> {
        rustls::crypto::ring::default_provider().signature_verification_algorithms.supported_schemes()
    }
}

#[derive(Default, Clone, Copy)]
struct Known {
    up: Option<bool>,
    at: i64,
    busy: bool,
}

/// Remembers answers and asks again in the background, so reading the state never waits for a slow app.
#[derive(Default, Clone)]
pub struct Reach(Arc<Mutex<HashMap<String, Known>>>);

impl Reach {
    /// version: changes when the app was restarted, so an old answer does not count.
    pub fn of(&self, url: &str, version: i64) -> &'static str {
        let key = format!("{url}#{version}");
        let mut all = self.0.lock().unwrap();
        if all.len() > 500 {
            all.retain(|_, k| k.busy || now_ms() - k.at < 120_000);
        }
        let known = all.entry(key.clone()).or_default();
        let max_age = if known.up == Some(true) { 60_000 } else { 4000 };
        if !known.busy && now_ms() - known.at > max_age {
            known.busy = true;
            let (all, url) = (self.0.clone(), url.to_string());
            tokio::spawn(async move {
                let up = answers(&url).await;
                all.lock().unwrap().insert(key, Known { up: Some(up), at: now_ms(), busy: false });
            });
        }
        match known.up {
            None => "",
            Some(true) => "up",
            Some(false) => "down",
        }
    }
}

// -- Ports ---------------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub struct Socket {
    pub address: String,
    pub port: u16,
    pub pid: u32,
}

/// Everything that listens, from netstat. The "foreign" column is used to tell, because the state
/// column is translated on non-English Windows.
fn parse_netstat(out: &str) -> Vec<Socket> {
    out.lines().filter_map(|line| {
        let mut parts: Vec<&str> = line.split_whitespace().collect();
        if !parts.first()?.to_lowercase().starts_with("tcp") {
            return None;
        }
        if parts.get(1)?.parse::<u32>().is_ok() {
            parts.drain(1..3); // Linux and Mac have two counters first
        }
        let (local, foreign) = (parts.get(1)?, parts.get(2)?);
        if !["0.0.0.0:0", "[::]:0", ":::*", "0.0.0.0:*", "[::]:*", "*.*", "*:*"].contains(foreign) {
            return None;
        }
        let at = local.rfind([':', '.'])?;
        let address = local[..at].trim_matches(['[', ']']).to_string();
        Some(Socket { address, port: local[at + 1..].parse().ok()?, pid: parts.get(4).and_then(|p| p.parse().ok()).unwrap_or(0) })
    }).collect()
}

async fn listening() -> Vec<Socket> {
    let r = if cfg!(windows) { run("netstat.exe", &["-ano"], 15_000, &[]).await } else { run("netstat", &["-an"], 15_000, &[]).await };
    parse_netstat(&r.out)
}

/// Only ever binds to 127.0.0.1, so Windows Firewall never asks about it.
fn can_use(port: u16) -> std::io::Result<()> {
    std::net::TcpListener::bind(("127.0.0.1", port)).map(|_| ())
}

/// claims: port -> names of containers that publish it, running or not.
pub async fn check_port(port: u16, claims: &HashMap<u32, Vec<String>>) -> Value {
    let used: HashSet<u16> = listening().await.into_iter().map(|s| s.port).collect();
    let claimed_by = claims.get(&port.into()).cloned().unwrap_or_default();
    let status = if used.contains(&port) {
        "used"
    } else {
        match can_use(port) {
            Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => "reserved",
            Err(_) => "used",
            Ok(()) if claimed_by.is_empty() => "free",
            Ok(()) => "claimed",
        }
    };
    let next = (port.saturating_add(1)..=port.saturating_add(500)).find(|p| *p > port && !used.contains(p) && !claims.contains_key(&(*p).into()) && can_use(*p).is_ok());
    json!({ "port": port, "status": status, "claimedBy": claimed_by, "next": next.unwrap_or(0) })
}

// -- Other programs ------------------------------------------------------------------------------

const SKIP: &[&str] = &[
    "system", "idle", "svchost", "lsass", "wininit", "services", "spoolsv", "smss", "csrss", "winlogon", "gvproxy", "wslrelay", "win-sshproxy", "wslservice", "vmmem",
    "vmcompute", "msedgewebview2", "searchhost", "lsaiso", "msmpeng", "nissrv", "mdnsresponder", "dashost", "audiodg", "wudfhost", "sihost", "com.docker.backend",
    "com.docker.proxy", "vpnkit", "docker desktop",
];

/// Only the columns that are needed: asking for whole objects takes seconds.
const SCRIPT: &str = r#"
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
@{
  processes = @(Get-CimInstance -Query 'SELECT ProcessId, Name, CommandLine FROM Win32_Process' | ForEach-Object { ,@($_.ProcessId, $_.Name, $_.CommandLine) })
  services = @(Get-CimInstance -Query "SELECT Name, ProcessId FROM Win32_Service WHERE State='Running'" | ForEach-Object { ,@($_.ProcessId, $_.Name) })
} | ConvertTo-Json -Compress -Depth 4
"#;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Program {
    pid: u32,
    port: u16,
    name: String,
    cmd: String,
    service: String,
    lan_exposed: bool,
    url: String,
}

fn programs_of(sockets: Vec<Socket>, info: &Value, own_port: u16) -> Vec<Program> {
    let row = |list: &str, pid: u32| info[list].as_array().into_iter().flatten().find(|p| p[0].as_u64() == Some(pid.into())).cloned().unwrap_or_default();
    let mut found: Vec<Program> = Vec::new();
    for s in sockets.into_iter().filter(|s| s.port < 49152 && s.pid != 0 && s.pid != 4) {
        let process = row("processes", s.pid);
        let name = text(&json!({ "n": process[1] }), "n");
        let name = if name.to_lowercase().ends_with(".exe") { name[..name.len() - 4].to_string() } else { name };
        if SKIP.contains(&name.to_lowercase().as_str()) || (s.port == own_port && s.pid == std::process::id()) {
            continue;
        }
        let open = !["127.0.0.1", "::1"].contains(&s.address.as_str());
        if let Some(same) = found.iter_mut().find(|p| p.pid == s.pid && p.port == s.port) {
            same.lan_exposed |= open;
            continue;
        }
        found.push(Program {
            pid: s.pid,
            port: s.port,
            name: if name.is_empty() { format!("pid {}", s.pid) } else { name },
            cmd: process[2].as_str().unwrap_or_default().chars().take(300).collect(),
            service: row("services", s.pid)[1].as_str().unwrap_or_default().into(),
            lan_exposed: open,
            url: format!("http://localhost:{}", s.port),
        });
    }
    found.sort_by_key(|p| p.port);
    found
}

#[derive(Default)]
pub struct Listeners(Mutex<(i64, Vec<Program>)>);

impl Listeners {
    pub async fn list(&self, own_port: u16, force: bool) -> Result<Vec<Program>> {
        {
            let known = self.0.lock().unwrap();
            if !force && known.0 > 0 && now_ms() - known.0 < 30_000 {
                return Ok(known.1.clone());
            }
        }
        if !cfg!(windows) {
            return Ok(vec![]);
        }
        let (sockets, r) = tokio::join!(listening(), run("powershell.exe", &["-NoProfile", "-NonInteractive", "-Command", SCRIPT], 30_000, &[]));
        let info: Value = serde_json::from_str(&r.out).map_err(|_| Error::new("Could not read the list of programs from Windows"))?;
        let found = programs_of(sockets, &info, own_port);
        *self.0.lock().unwrap() = (now_ms(), found.clone());
        Ok(found)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hosts_are_told_apart() {
        for url in ["http://localhost:1", "https://127.0.0.1/x", "http://[::1]:5"] {
            assert!(host_of(url).is_some_and(|h| is_local(&h)), "{url}");
        }
        for url in ["http://example.com", "http://localhost.evil.test", "file:///x", "http://169.254.169.254/", ""] {
            assert!(!host_of(url).is_some_and(|h| is_local(&h)), "{url}");
        }
    }

    #[test]
    fn netstat_is_read_in_any_language() {
        let out = "  TCP    0.0.0.0:135            0.0.0.0:0              ABHÖREN         1204\r\n  TCP    127.0.0.1:9000   127.0.0.1:50000  HERGESTELLT  5\r\n  TCP    [::1]:8025             [::]:0                 LISTENING       77\r\n  UDP    0.0.0.0:53   *:*   9\r\ntcp        0      0 127.0.0.1:631           0.0.0.0:*               LISTEN\ntcp4       0      0  127.0.0.1.8021         *.*                    LISTEN";
        let short: Vec<_> = parse_netstat(out).into_iter().map(|s| (s.address, s.port, s.pid)).collect();
        assert_eq!(short, [("0.0.0.0".into(), 135, 1204), ("::1".into(), 8025, 77), ("127.0.0.1".into(), 631, 0), ("127.0.0.1".into(), 8021, 0)]);
    }

    #[test]
    fn programs_are_joined_with_names_and_services() {
        let sockets = [("0.0.0.0", 3000, 10), ("::1", 3000, 10), ("127.0.0.1", 5000, 11), ("0.0.0.0", 135, 12), ("127.0.0.1", 50000, 10)].map(|(a, port, pid)| Socket { address: a.into(), port, pid });
        let info = json!({ "processes": [[10, "node.exe", "node app"], [11, "agent.exe", null], [12, "svchost.exe", ""]], "services": [[11, "Agent"]] });
        let found = programs_of(sockets.into(), &info, 9000);
        assert_eq!(found.iter().map(|p| (p.port, p.name.as_str(), p.service.as_str(), p.lan_exposed)).collect::<Vec<_>>(), [(3000, "node", "", true), (5000, "agent", "Agent", false)]);
    }

    #[tokio::test]
    async fn a_listening_port_is_seen_and_a_page_is_asked() {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        let mut claims = HashMap::new();
        claims.insert(u32::from(port), vec!["shop-web".to_string()]);
        let r = check_port(port, &claims).await;
        assert_eq!((&r["status"], &r["claimedBy"]), (&json!("used"), &json!(["shop-web"])));
        tokio::spawn(async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            let (mut s, _) = l.accept().await.unwrap();
            let _ = s.read(&mut [0u8; 1024]).await;
            s.write_all(b"HTTP/1.1 500 no\r\nContent-Length: 0\r\n\r\n").await.unwrap();
        });
        assert!(answers(&format!("http://127.0.0.1:{port}/x?y")).await, "an error page is still an answer");
        assert!(!answers("http://127.0.0.1:1/").await);
    }
}
