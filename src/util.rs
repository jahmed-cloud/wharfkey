//! Shared helpers: errors, running programs, reading container settings, ports, time.

use std::ffi::OsStr;
use std::fmt;
use std::io::{ErrorKind, Write};
use std::path::Path;
use std::sync::{Arc, LazyLock, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use futures_util::future::BoxFuture;
use regex_lite::Regex;
use serde::Serialize;
use serde_json::Value;
use tokio::io::AsyncReadExt;

pub type Result<T> = std::result::Result<T, Error>;

/// What went wrong, in words for the user, with the HTTP status for the page.
#[derive(Debug, Clone)]
pub struct Error {
    pub message: String,
    pub status: u16,
    /// The status the engine answered with, 0 if it did not answer.
    pub engine: u16,
}

impl Error {
    pub fn with(status: u16, message: impl Into<String>) -> Self {
        Error { message: message.into(), status, engine: 0 }
    }
    pub fn new(message: impl Into<String>) -> Self {
        Self::with(500, message)
    }
    pub fn bad(message: impl Into<String>) -> Self {
        Self::with(400, message)
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl From<std::io::Error> for Error {
    fn from(e: std::io::Error) -> Self {
        Self::new(e.to_string())
    }
}

impl From<serde_json::Error> for Error {
    fn from(e: serde_json::Error) -> Self {
        Self::new(format!("Could not read the answer: {e}"))
    }
}

// -- Files ---------------------------------------------------------------------------------------

/// Tries again for a moment when another program, such as a virus scanner, holds on to the file.
fn patiently<T>(mut work: impl FnMut() -> std::io::Result<T>) -> std::io::Result<T> {
    for _ in 0..20 {
        match work() {
            Err(e) if matches!(e.kind(), ErrorKind::PermissionDenied | ErrorKind::ResourceBusy) || e.raw_os_error() == Some(32) && cfg!(windows) => std::thread::sleep(Duration::from_millis(25)),
            done => return done,
        }
    }
    work()
}

/// What is in a file of ours. None: it is not there yet. A file that is there but cannot be read is an
/// error, because starting empty would write over it later.
pub fn read_own(file: &Path) -> Result<Option<Vec<u8>>> {
    match patiently(|| std::fs::read(file)) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(Error::new(format!("{} could not be read: {e}", file.display()))),
    }
}

/// Keeps a copy of a file that makes no sense, before a new one takes its place.
pub fn keep_aside(file: &Path) {
    let mut copy = file.as_os_str().to_owned();
    copy.push(format!(".unreadable-{}", now_ms()));
    let _ = std::fs::copy(file, copy);
}

/// Only you may read these files. Written through a temporary file that is on the disk before it takes
/// the place of the old one, so neither a crash nor a power cut leaves half a file.
pub fn write_private(file: &Path, content: &[u8]) -> Result<()> {
    let mut temp = file.as_os_str().to_owned();
    temp.push(".tmp");
    let temp = Path::new(&temp);
    let _ = std::fs::remove_file(temp);
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut out = options.open(temp)?;
    out.write_all(content)?;
    out.sync_all()?;
    drop(out);
    patiently(|| std::fs::rename(temp, file))?;
    Ok(())
}

/// Makes a folder that only you can look into. One that is already there stays as it is.
pub fn private_folder(folder: &Path) -> Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    Ok(builder.create(folder)?)
}

// -- Running programs ----------------------------------------------------------------------------

#[derive(Debug, Default, Clone)]
pub struct Ran {
    pub code: i32,
    pub out: String,
    pub err: String,
    /// Both streams, in the order they arrived.
    pub both: String,
    pub not_found: bool,
}

/// How a module runs a program. Tests pass a stand-in.
pub type Exec = Arc<dyn Fn(Vec<String>, u64) -> BoxFuture<'static, Ran> + Send + Sync>;

pub fn program(name: &str) -> Exec {
    let name = name.to_string();
    Arc::new(move |args, ms| {
        let name = name.clone();
        Box::pin(async move { run(&name, &args, ms, &[]).await })
    })
}

/// PATH as it is in the registry now, once it was read again after a tool was missing.
static FRESH_PATH: RwLock<Option<String>> = RwLock::new(None);

/// A program without a console window of its own. Never goes through a shell.
pub fn command(name: &str) -> tokio::process::Command {
    let mut c = tokio::process::Command::new(name);
    if let Some(path) = FRESH_PATH.read().unwrap().as_ref() {
        c.env("PATH", path);
    }
    #[cfg(windows)]
    c.creation_flags(0x0800_0000);
    c
}

pub async fn run<S: AsRef<OsStr>>(name: &str, args: &[S], timeout_ms: u64, env: &[(&str, String)]) -> Ran {
    let mut c = command(name);
    c.args(args).envs(env.iter().map(|(k, v)| (k, v))).stdin(std::process::Stdio::null());
    c.stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped()).kill_on_drop(true);
    let mut child = match c.spawn() {
        Ok(child) => child,
        Err(e) => {
            return Ran { code: -1, err: e.to_string(), not_found: e.kind() == std::io::ErrorKind::NotFound, ..Ran::default() };
        }
    };
    let mut stdout = child.stdout.take().expect("stdout is piped");
    let mut stderr = child.stderr.take().expect("stderr is piped");
    let (mut out, mut err, mut both) = (Vec::new(), Vec::new(), Vec::new());
    let work = async {
        let (mut a, mut b) = (vec![0u8; 16384], vec![0u8; 16384]);
        let (mut out_done, mut err_done) = (false, false);
        while !(out_done && err_done) {
            tokio::select! {
                n = stdout.read(&mut a), if !out_done => match n {
                    Ok(n) if n > 0 => {
                        out.extend_from_slice(&a[..n]);
                        both.extend_from_slice(&a[..n]);
                    }
                    _ => out_done = true,
                },
                n = stderr.read(&mut b), if !err_done => match n {
                    Ok(n) if n > 0 => {
                        err.extend_from_slice(&b[..n]);
                        both.extend_from_slice(&b[..n]);
                    }
                    _ => err_done = true,
                },
            }
        }
        child.wait().await
    };
    let ended = tokio::time::timeout(Duration::from_millis(timeout_ms), work).await;
    let text = |v: &[u8]| String::from_utf8_lossy(v).into_owned();
    let mut ran = Ran { code: -1, out: text(&out), err: text(&err), both: text(&both), not_found: false };
    match ended {
        Ok(Ok(status)) => ran.code = status.code().unwrap_or(-1),
        Ok(Err(e)) => ran.err = e.to_string(),
        Err(_) if ran.err.is_empty() => ran.err = format!("{name} timed out"),
        Err(_) => {}
    }
    ran
}

pub fn clean_err(text: &str) -> String {
    let lines: Vec<&str> = text.lines().filter(|l| !l.trim().is_empty() && !l.contains("Executing external compose provider")).collect();
    lines.join("\n").trim().to_string()
}

/// The first non-empty text.
pub fn first(a: String, b: &str) -> String {
    if a.is_empty() {
        b.to_string()
    } else {
        a
    }
}

/// After installing a tool, this program still has the old PATH. Reads the current one, and says
/// whether it is worth trying again.
pub async fn refresh_path() -> bool {
    if !cfg!(windows) {
        return false;
    }
    let mut merged: Vec<String> = Vec::new();
    for key in [r"HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Environment", r"HKCU\Environment"] {
        let r = run("reg.exe", &["query", key, "/v", "Path"], 5000, &[]).await;
        let value = r.out.lines().find_map(|l| {
            let l = l.trim();
            let at = l.find("REG_")?;
            l[at..].split_once(char::is_whitespace).map(|(_, v)| v.trim().to_string())
        });
        if let Some(value) = value {
            merged.extend(value.split(';').map(expand));
        }
    }
    if merged.is_empty() {
        return false;
    }
    merged.extend(std::env::var("PATH").unwrap_or_default().split(';').map(str::to_string));
    let mut seen = std::collections::HashSet::new();
    merged.retain(|p| !p.trim().is_empty() && seen.insert(p.trim().to_lowercase()));
    *FRESH_PATH.write().unwrap() = Some(merged.join(";"));
    true
}

/// "%USERPROFILE%\bin" with the variable filled in.
fn expand(text: &str) -> String {
    let mut out = String::new();
    let mut rest = text;
    while let Some(start) = rest.find('%') {
        let Some(len) = rest[start + 1..].find('%') else { break };
        let name = &rest[start + 1..start + 1 + len];
        out.push_str(&rest[..start]);
        match std::env::var(name) {
            Ok(v) if !name.is_empty() => out.push_str(&v),
            _ => out.push_str(&rest[start..start + len + 2]),
        }
        rest = &rest[start + len + 2..];
    }
    out + rest
}

// -- Reading JSON --------------------------------------------------------------------------------

/// Text at a path such as "State/Health/Status", empty if it is not there.
pub fn text(v: &Value, path: &str) -> String {
    at(v, path).as_str().unwrap_or_default().to_string()
}

pub fn at<'a>(v: &'a Value, path: &str) -> &'a Value {
    path.split('/').fold(v, |v, key| &v[key])
}

pub fn list<'a>(v: &'a Value, path: &str) -> &'a [Value] {
    at(v, path).as_array().map(Vec::as_slice).unwrap_or_default()
}

pub fn keys(v: &Value, path: &str) -> Vec<String> {
    at(v, path).as_object().map(|o| o.keys().cloned().collect()).unwrap_or_default()
}

// -- Container settings -> logins and connection strings -----------------------------------------

/// Environment variables, in the order the container has them.
#[derive(Debug, Clone, Default)]
pub struct Env(pub Vec<(String, String)>);

impl Env {
    pub fn from_list(list: &[Value]) -> Self {
        let mut env = Env::default();
        for (k, v) in list.iter().filter_map(Value::as_str).filter_map(|s| s.split_once('=')) {
            if !k.is_empty() {
                env.set(k, v);
            }
        }
        env
    }
    pub fn set(&mut self, key: &str, value: &str) {
        match self.0.iter_mut().find(|(k, _)| k == key) {
            Some(found) => found.1 = value.to_string(),
            None => self.0.push((key.to_string(), value.to_string())),
        }
    }
    pub fn get(&self, key: &str) -> Option<&str> {
        self.0.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str())
    }
    /// The first of these that is set and not empty.
    fn any(&self, keys: &[&str]) -> &str {
        keys.iter().filter_map(|k| self.get(k)).find(|v| !v.is_empty()).unwrap_or_default()
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Login {
    pub label: String,
    pub user: String,
    pub user_key: String,
    pub password: String,
    pub password_key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<&'static str>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Secret {
    pub key: String,
    pub value: String,
}

/// The part before PASSWORD and the like, in its own spelling.
fn password_prefix(key: &str) -> Option<&str> {
    let upper = key.to_ascii_uppercase();
    for end in ["PASSWORD", "PASSWD"] {
        if upper.ends_with(end) {
            return Some(&key[..key.len() - end.len()]);
        }
    }
    ["_PASS", "_PWD"].iter().find(|end| upper.ends_with(*end)).map(|_| &key[..key.len() - 4])
}

/// Finds username/password pairs, tokens and other secrets in environment variables.
pub fn detect_logins(env: &Env) -> (Vec<Login>, Vec<Secret>) {
    let mut logins = Vec::new();
    let mut used: Vec<String> = Vec::new();
    let or = |a: &str, b: &str| if a.is_empty() { b.to_string() } else { a.to_string() };
    for (key, value) in &env.0 {
        let Some(prefix) = password_prefix(key).filter(|_| !value.is_empty()) else { continue };
        let user_key = ["USERNAME", "USER", "EMAIL", "LOGIN"].iter().map(|s| format!("{prefix}{s}")).find(|k| k != key && env.get(k).is_some());
        let upper = prefix.to_ascii_uppercase();
        let bare = upper.strip_suffix('_').unwrap_or(&upper);
        let user = match &user_key {
            Some(k) => env.get(k).unwrap_or_default().to_string(),
            // MYSQL_ROOT_PASSWORD and friends: the user is root even though no variable says so.
            None if bare == "ROOT" || bare.ends_with("_ROOT") => "root".to_string(),
            None => String::new(),
        };
        logins.push(Login { label: or(prefix.trim_end_matches('_'), key), user, user_key: user_key.clone().unwrap_or_default(), password: value.clone(), password_key: key.clone(), kind: None });
        used.push(key.clone());
        used.extend(user_key);
    }
    for (key, value) in &env.0 {
        let upper = key.to_ascii_uppercase();
        let is_token = upper == "TOKEN" || upper.ends_with("_TOKEN");
        if used.contains(key) || value.is_empty() || !is_token {
            continue;
        }
        let label = key[..key.len() - 5].strip_suffix('_').unwrap_or(&key[..key.len() - 5]);
        logins.push(Login { label: or(label, key), user: String::new(), user_key: String::new(), password: value.clone(), password_key: key.clone(), kind: Some("token") });
        used.push(key.clone());
    }
    static WITH_LOGIN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"://[^/\s]*:[^@/\s]*@").unwrap());
    let mut secrets = Vec::new();
    for (key, value) in &env.0 {
        if used.contains(key) || value.is_empty() {
            continue;
        }
        let k = key.to_ascii_uppercase();
        let named = k.contains("SECRET") || k.contains("PRIVATE") || k.contains("CREDENTIAL") || k == "KEY" || k.ends_with("_KEY");
        let address = ["_URL", "_URI", "_DSN"].iter().any(|e| k.ends_with(e)) && WITH_LOGIN.is_match(value);
        if named || address {
            secrets.push(Secret { key: key.clone(), value: value.clone() });
        }
    }
    (logins, secrets)
}

/// Like encodeURIComponent.
pub fn enc(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for b in text.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

pub fn dec(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let hex = (bytes[i] == b'%').then(|| text.get(i + 1..i + 3).and_then(|h| u8::from_str_radix(h, 16).ok())).flatten();
        match hex {
            Some(b) => {
                out.push(b);
                i += 3;
            }
            None => {
                out.push(if bytes[i] == b'+' { b' ' } else { bytes[i] });
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn kind_of(port: u32) -> &'static str {
    match port {
        5432 => "postgres",
        3306 => "mysql",
        1433 => "mssql",
        1521 => "oracle",
        26257 => "cockroach",
        27017 => "mongodb",
        6379 | 6380 => "redis",
        11211 => "memcached",
        5672 => "amqp",
        9092 => "kafka",
        2181 => "zookeeper",
        9042 => "cassandra",
        25 | 587 | 1025 => "smtp",
        1110 => "pop3",
        143 => "imap",
        22 => "ssh",
        21 => "ftp",
        4222 => "nats",
        _ => "",
    }
}

fn connection_string(kind: &str, env: &Env, host: &str, port: u32) -> String {
    let at = format!("{host}:{port}");
    let login = |user: &str, password: &str| if password.is_empty() { enc(user) } else { format!("{}:{}", enc(user), enc(password)) };
    let or = |a: &str, b: &str| if a.is_empty() { b.to_string() } else { a.to_string() };
    match kind {
        "postgres" => {
            let user = or(env.any(&["POSTGRES_USER", "PGUSER"]), "postgres");
            let db = or(env.any(&["POSTGRES_DB", "PGDATABASE"]), &user);
            format!("postgresql://{}@{at}/{}", login(&user, env.any(&["POSTGRES_PASSWORD", "PGPASSWORD"])), enc(&db))
        }
        "mysql" => {
            let user = or(env.any(&["MYSQL_USER", "MARIADB_USER"]), "root");
            let password = env.any(&["MYSQL_PASSWORD", "MARIADB_PASSWORD", "MYSQL_ROOT_PASSWORD", "MARIADB_ROOT_PASSWORD"]);
            format!("mysql://{}@{at}/{}", login(&user, password), enc(env.any(&["MYSQL_DATABASE", "MARIADB_DATABASE"])))
        }
        "mongodb" => match env.any(&["MONGO_INITDB_ROOT_USERNAME"]) {
            "" => format!("mongodb://{at}/"),
            user => format!("mongodb://{}:{}@{at}/", enc(user), enc(env.any(&["MONGO_INITDB_ROOT_PASSWORD"]))),
        },
        "redis" => match env.any(&["REDIS_PASSWORD"]) {
            "" => format!("redis://{at}"),
            password => format!("redis://:{}@{at}", enc(password)),
        },
        "smtp" => format!("smtp://{at}"),
        _ => at,
    }
}

/// One published port: a web link, or a connection string to copy for databases and the like.
#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Port {
    #[serde(skip_serializing_if = "String::is_empty")]
    pub host_ip: String,
    pub host_port: u32,
    #[serde(skip_serializing_if = "is_zero")]
    pub container_port: u32,
    pub protocol: String,
    pub kind: String,
    pub label: String,
    pub url: String,
    pub connection: String,
    pub lan_exposed: bool,
    pub shared_with: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reach: Option<&'static str>,
}

fn is_zero(n: &u32) -> bool {
    *n == 0
}

pub fn describe_port(host_ip: &str, host_port: u32, container_port: u32, protocol: &str, env: &Env, host: &str) -> Port {
    let kind = kind_of(container_port);
    let web = protocol == "tcp" && kind.is_empty();
    let scheme = if [443, 8443, 9443].contains(&container_port) { "https" } else { "http" };
    Port {
        host_ip: if host_ip.is_empty() { "0.0.0.0".into() } else { host_ip.into() },
        host_port,
        container_port,
        protocol: protocol.into(),
        kind: if !kind.is_empty() { kind.into() } else if web { "http".into() } else { protocol.into() },
        label: format!("{host}:{host_port}"),
        url: if web { format!("{scheme}://{host}:{host_port}") } else { String::new() },
        connection: if web { String::new() } else { connection_string(kind, env, host, host_port) },
        lan_exposed: ["", "0.0.0.0", "::"].contains(&host_ip),
        ..Port::default()
    }
}

/// One container, or one Kubernetes workload, the way the page expects it.
#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    pub engine: &'static str,
    pub conn: String,
    pub place: String,
    pub id: String,
    pub name: String,
    pub service: String,
    pub image: String,
    pub state: String,
    pub started_at: i64,
    pub exit_code: i64,
    /// How it wants to be asked to end. Podman only, where that is needed.
    #[serde(skip)]
    pub stop_signal: String,
    pub health: String,
    pub pod: String,
    pub group: String,
    pub group_label: String,
    pub group_kind: &'static str,
    pub working_dir: String,
    pub config_files: String,
    #[serde(skip)]
    pub depends_on: Vec<String>,
    pub label_url: String,
    pub published: Vec<Port>,
    pub internal: Vec<String>,
    pub logins: Vec<Login>,
    pub secrets: Vec<Secret>,
    #[serde(flatten, skip_serializing_if = "Option::is_none")]
    pub kube: Option<crate::kube::Workload>,
}

/// Still doing something, so there is something to stop.
pub fn is_on(state: &str) -> bool {
    !["exited", "created", "stopped", "configured", "dead", "removing"].contains(&state)
}

/// Who to stop, in groups that can be stopped side by side, because a stubborn container takes ten
/// seconds. Those that others depend on come later, so a database is there until the end. A group is
/// not large: over SSH, every one is a connection of its own.
pub fn stop_order(members: &[Item]) -> Vec<Vec<&Item>> {
    fn depth(m: &Item, all: &[Item], path: &mut Vec<String>) -> usize {
        if path.contains(&m.service) {
            return 0; // they depend on each other
        }
        path.push(m.service.clone());
        let below = m.depends_on.iter().filter_map(|d| all.iter().find(|x| &x.service == d)).map(|d| 1 + depth(d, all, path)).max().unwrap_or(0);
        path.pop();
        below
    }
    let mut left: Vec<(usize, &Item)> = members.iter().filter(|m| is_on(&m.state)).map(|m| (depth(m, members, &mut Vec::new()), m)).collect();
    left.sort_by_key(|(depth, _)| std::cmp::Reverse(*depth));
    left.chunk_by(|a, b| a.0 == b.0).flat_map(|same| same.chunks(6)).map(|group| group.iter().map(|(_, m)| *m).collect()).collect()
}

/// All the problems in one, each with the name of its container.
pub fn all_of(results: Vec<(&Item, Result<()>)>) -> Result<()> {
    let errors: Vec<String> = results.into_iter().filter_map(|(m, r)| r.err().map(|e| format!("{}: {}", m.service, e.message))).collect();
    if errors.is_empty() { Ok(()) } else { Err(Error::new(errors.join("\n"))) }
}

/// What did not happen, although the engine said so. Empty when all is as asked.
pub fn undone(items: &[Item], action: &str) -> Vec<String> {
    items.iter().filter_map(|i| match (action, i.state.as_str()) {
        ("stop", state) if is_on(state) => Some(format!("{} is still running", i.service)),
        ("stop", _) | (_, "running") => None,
        // A job that has done its work ends with 0. Anything else gave up at once.
        (_, "exited" | "stopped") if i.exit_code == 0 => None,
        (_, "exited" | "stopped") => Some(format!("{} started, but stopped again right away with error {}. Its logs say why", i.service, i.exit_code)),
        (_, "restarting") => Some(format!("{} keeps stopping and starting again. Its logs say why", i.service)),
        _ => Some(format!("{} did not start", i.service)),
    }).collect()
}

/// Marks host ports that more than one container wants.
pub fn flag_port_clashes(items: &mut [Item]) {
    let mut wanted: std::collections::HashMap<(u32, String), Vec<String>> = Default::default();
    for item in items.iter() {
        for p in item.published.iter().filter(|p| p.host_port > 0) {
            wanted.entry((p.host_port, p.protocol.clone())).or_default().push(item.name.clone());
        }
    }
    for item in items.iter_mut() {
        for p in item.published.iter_mut().filter(|p| p.host_port > 0) {
            p.shared_with = wanted[&(p.host_port, p.protocol.clone())].iter().filter(|n| **n != item.name).cloned().collect();
        }
    }
}

pub async fn free_port() -> Result<u16> {
    Ok(tokio::net::TcpListener::bind(("127.0.0.1", 0)).await?.local_addr()?.port())
}

// -- Time and chance -----------------------------------------------------------------------------

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as i64
}

/// "2026-11-24T13:00:15.12+05:30" -> seconds since 1970. None for anything else.
pub fn parse_time(text: &str) -> Option<i64> {
    let number = |a: usize, b: usize| text.get(a..b)?.parse::<i64>().ok();
    let (y, m, d) = (number(0, 4)?, number(5, 7)?, number(8, 10)?);
    let (h, min, s) = (number(11, 13)?, number(14, 16)?, number(17, 19)?);
    let zone = text.get(19..)?.trim_start_matches(|c: char| c == '.' || c.is_ascii_digit());
    let offset = match zone.as_bytes().first() {
        None | Some(b'Z') => 0,
        Some(sign @ (b'+' | b'-')) => {
            let digits: String = zone.chars().filter(char::is_ascii_digit).collect();
            let minutes = digits.get(0..2)?.parse::<i64>().ok()? * 60 + digits.get(2..4).and_then(|x| x.parse().ok()).unwrap_or(0);
            if *sign == b'-' { -minutes } else { minutes }
        }
        _ => return None,
    };
    // Days since 1970, counting years from March so that leap days come last.
    let (y, m) = if m <= 2 { (y - 1, m + 9) } else { (y, m - 3) };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let days = era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + (153 * m + 2) / 5 + d - 1 - 719_468;
    Some(days * 86_400 + h * 3600 + min * 60 + s - offset * 60)
}

/// Milliseconds since 1970 -> "2026-12-24T09:34:55.120Z".
pub fn iso_time(ms: i64) -> String {
    let (days, rest) = (ms.div_euclid(86_400_000), ms.rem_euclid(86_400_000));
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let (d, m) = (doy - (153 * mp + 2) / 5 + 1, if mp < 10 { mp + 3 } else { mp - 9 });
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{:03}Z", rest / 3_600_000, rest / 60_000 % 60, rest / 1000 % 60, rest % 1000)
}

pub fn random<const N: usize>() -> [u8; N] {
    let mut bytes = [0u8; N];
    getrandom::fill(&mut bytes).expect("the system has no random numbers");
    bytes
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn uuid() -> String {
    let mut b = random::<16>();
    b[6] = b[6] & 0x0f | 0x40;
    b[8] = b[8] & 0x3f | 0x80;
    let h = hex(&b);
    format!("{}-{}-{}-{}-{}", &h[..8], &h[8..12], &h[12..16], &h[16..20], &h[20..])
}

pub async fn pause(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(list: &[&str]) -> Env {
        Env::from_list(&list.iter().map(|s| Value::from(*s)).collect::<Vec<_>>())
    }

    #[test]
    fn finds_logins_tokens_and_secrets() {
        let e = env(&["PATH=/bin", "ADMIN_EMAIL=a@b.c", "ADMIN_PASSWORD=one", "MYSQL_ROOT_PASSWORD=two", "PGUSER=u", "PGPASSWORD=three", "API_TOKEN=four", "EMPTY_PASSWORD=", "BYPASS=no", "SMTP_PASS=five", "SECRET_KEY=six", "DATABASE_URL=postgres://a:b@c/d", "HOME_URL=http://x", "GPG_KEY=seven"]);
        let (logins, secrets) = detect_logins(&e);
        let short: Vec<_> = logins.iter().map(|l| (l.label.as_str(), l.user.as_str(), l.password.as_str(), l.kind)).collect();
        assert_eq!(short, [("ADMIN", "a@b.c", "one", None), ("MYSQL_ROOT", "root", "two", None), ("PG", "u", "three", None), ("SMTP", "", "five", None), ("API", "", "four", Some("token"))]);
        assert_eq!(secrets.iter().map(|s| s.key.as_str()).collect::<Vec<_>>(), ["SECRET_KEY", "DATABASE_URL", "GPG_KEY"]);
    }

    #[test]
    fn connection_strings_escape_and_fall_back() {
        let e = env(&["POSTGRES_USER=shop", "POSTGRES_PASSWORD=p@ss/word"]);
        assert_eq!(describe_port("127.0.0.1", 5433, 5432, "tcp", &e, "localhost").connection, "postgresql://shop:p%40ss%2Fword@localhost:5433/shop");
        assert_eq!(describe_port("", 3307, 3306, "tcp", &env(&["MYSQL_ROOT_PASSWORD=x"]), "box").connection, "mysql://root:x@box:3307/");
        let web = describe_port("0.0.0.0", 8443, 8443, "tcp", &e, "localhost");
        assert_eq!((web.url.as_str(), web.kind.as_str(), web.lan_exposed), ("https://localhost:8443", "http", true));
        assert_eq!(describe_port("127.0.0.1", 53, 53, "udp", &e, "localhost").connection, "localhost:53");
    }

    fn part(service: &str, state: &str, depends_on: &[&str]) -> Item {
        Item { service: service.into(), state: state.into(), depends_on: depends_on.iter().map(|s| s.to_string()).collect(), ..Item::default() }
    }

    #[test]
    fn stopping_goes_side_by_side_and_the_database_goes_last() {
        let mut all = vec![part("db", "running", &[]), part("web", "running", &["api"]), part("api", "running", &["db"]), part("worker", "stopping", &["db"]), part("migrate", "exited", &["db"])];
        let names = |all: &[Item]| stop_order(all).iter().map(|g| g.iter().map(|m| m.service.as_str()).collect::<Vec<_>>().join("+")).collect::<Vec<_>>();
        assert_eq!(names(&all), ["web", "api+worker", "db"]);
        all.extend([part("a", "running", &["b"]), part("b", "running", &["a"])]);
        assert_eq!(stop_order(&all).iter().map(Vec::len).sum::<usize>(), 6, "a circle does not hang, and nobody is left out");
        let many: Vec<Item> = (0..14).map(|n| part(&format!("n{n}"), "running", &[])).collect();
        assert_eq!(stop_order(&many).iter().map(Vec::len).collect::<Vec<_>>(), [6, 6, 2]);
        let failed = all_of(vec![(&all[0], Ok(())), (&all[1], Err(Error::new("no")))]);
        assert_eq!(failed.unwrap_err().message, "web: no");
    }

    #[test]
    fn an_ok_that_is_not_true_is_noticed() {
        let state = |s: &str, code: i64| Item { service: "web".into(), state: s.into(), exit_code: code, ..Item::default() };
        let check = |i: Item, action: &str| undone(&[i], action).join("");
        assert_eq!(check(state("running", 0), "stop"), "web is still running");
        assert_eq!(check(state("stopping", 0), "stop"), "web is still running");
        assert!(check(state("exited", 1), "start").contains("right away with error 1"));
        assert_eq!(check(state("created", 0), "start"), "web did not start");
        assert!(check(state("restarting", 1), "start").contains("keeps stopping"));
        assert_eq!(check(state("restarting", 1), "stop"), "web is still running");
        for (i, action) in [(state("exited", 137), "stop"), (state("running", 0), "start"), (state("running", 0), "restart"), (state("exited", 0), "start")] {
            assert_eq!(check(i, action), "");
        }
    }

    #[test]
    fn time_goes_both_ways() {
        assert_eq!(parse_time("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_time("2026-11-24T13:00:15+05:30"), Some(1_795_505_415));
        assert_eq!(parse_time("2024-02-29T23:59:59.999999999Z"), Some(1_709_251_199));
        assert_eq!(parse_time("0001-01-01T00:00:00Z").map(|t| t < 0), Some(true));
        assert_eq!(parse_time("yesterday"), None);
        assert_eq!(iso_time(1_709_251_199_120), "2024-02-29T23:59:59.120Z");
    }

    #[test]
    fn text_is_encoded_like_the_page_does_it() {
        assert_eq!(enc("a b/ü'(!)"), "a%20b%2F%C3%BC'(!)");
        assert_eq!(dec("a%20b+%C3%BC%zz"), "a b ü%zz");
        assert_eq!(uuid().len(), 36);
    }

    #[tokio::test]
    async fn programs_report_output_errors_and_absence() {
        let missing = run("no-such-program-here", &["x"], 1000, &[]).await;
        assert!(missing.not_found && missing.code == -1);
        let (shell, flag, script) = if cfg!(windows) { ("cmd.exe", "/c", "echo out& echo err 1>&2& exit 3") } else { ("sh", "-c", "echo out; echo err 1>&2; exit 3") };
        let r = run(shell, &[flag, script], 10000, &[]).await;
        assert_eq!((r.code, r.out.trim(), r.err.trim()), (3, "out", "err"));
    }
}
