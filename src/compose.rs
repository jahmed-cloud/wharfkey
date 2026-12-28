//! Compose projects: the ones written in Wharfkey (kept in its "stacks" folder), and the ones already
//! running whose files are on this PC. On SSH servers and agents, compose runs on the other machine.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, LazyLock};

use futures_util::future::BoxFuture;
use regex_lite::Regex;
use serde::Serialize;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::client::ssh_args;
use crate::connections::{Conn, Kind};
use crate::jobs::Task;
use crate::util::{command, private_folder, text, write_private, Error, Item, Result};

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Stack {
    pub name: String,
    pub conn: String,
    /// Written in Wharfkey, so it can be changed here.
    pub own: bool,
    pub files: Vec<PathBuf>,
    pub folder: PathBuf,
}

/// One program to run, with its output going to the task.
#[derive(Debug, Clone, Default)]
pub struct Call {
    pub cmd: String,
    pub args: Vec<String>,
    pub folder: Option<PathBuf>,
    pub env: Vec<(String, String)>,
    pub input: String,
}

pub type Runner = Arc<dyn Fn(Call, Task) -> BoxFuture<'static, Result<()>> + Send + Sync>;

/// Ends a program and everything it started, unless it already ended by itself.
struct Tree(Option<u32>);
impl Drop for Tree {
    fn drop(&mut self) {
        let Some(pid) = self.0 else { return };
        let mut end = if cfg!(windows) { std::process::Command::new("taskkill.exe") } else { std::process::Command::new("kill") };
        if cfg!(windows) {
            end.args(["/PID", &pid.to_string(), "/T", "/F"]);
        } else {
            end.args(["-TERM", "--", &format!("-{pid}")]);
        }
        let _ = end.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn();
    }
}

/// Runs a program and hands every line to the task.
pub async fn follow(call: Call, task: Task) -> Result<()> {
    let mut c = command(&call.cmd);
    c.args(&call.args).envs(call.env.iter().map(|(k, v)| (k, v))).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    if let Some(folder) = &call.folder {
        c.current_dir(folder);
    }
    #[cfg(unix)]
    c.process_group(0);
    let mut child = c.spawn().map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => Error::new(format!("{} is not installed on this PC", call.cmd)),
        _ => Error::from(e),
    })?;
    let mut tree = Tree(child.id());
    let mut stdin = child.stdin.take().expect("stdin is piped");
    let input = call.input.into_bytes();
    let (out, err) = (child.stdout.take().expect("piped"), child.stderr.take().expect("piped"));
    let send = async move {
        let _ = stdin.write_all(&input).await; // dropped at the end, which closes it
    };
    let (_, _, _, status) = tokio::join!(send, each_line(out, &task), each_line(err, &task), child.wait());
    tree.0 = None;
    match status?.code() {
        Some(0) => Ok(()),
        code => Err(Error::new(format!("{} ended with error {}", call.cmd, code.map_or("(stopped)".into(), |c| c.to_string())))),
    }
}

async fn each_line(mut stream: impl tokio::io::AsyncRead + Unpin, task: &Task) {
    let colours = Regex::new("\u{1b}\\[[0-9;?]*[A-Za-z]").unwrap();
    let say = |line: &[u8]| task.log(&colours.replace_all(&String::from_utf8_lossy(line), ""));
    let (mut rest, mut buf) = (Vec::new(), vec![0u8; 8192]);
    while let Ok(n @ 1..) = stream.read(&mut buf).await {
        rest.extend_from_slice(&buf[..n]);
        while let Some(end) = rest.iter().position(|b| *b == b'\n' || *b == b'\r') {
            let line: Vec<u8> = rest.drain(..=end).collect();
            say(&line[..end]);
        }
    }
    say(&rest);
}

pub struct Compose {
    dir: PathBuf,
    run: Runner,
}

fn is_name(name: &str) -> bool {
    static NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-z0-9][a-z0-9_-]{0,62}$").unwrap());
    NAME.is_match(name)
}

fn read(file: &Path) -> String {
    std::fs::read_to_string(file).unwrap_or_default()
}

impl Compose {
    pub fn new(dir: PathBuf) -> Compose {
        Compose { dir, run: Arc::new(|call, task| Box::pin(follow(call, task))) }
    }

    fn folder(&self, name: &str) -> Result<PathBuf> {
        if is_name(name) { Ok(self.dir.join(name)) } else { Err(Error::bad("Use small letters, digits, dashes and underscores for the name")) }
    }

    /// items: containers of every engine. Adds projects started elsewhere, when their files can be read here.
    pub fn list(&self, items: &[Item]) -> Vec<Stack> {
        let own = std::fs::read_dir(&self.dir).into_iter().flatten().flatten().filter(|d| d.path().is_dir());
        let mut stacks: Vec<Stack> = own.filter_map(|d| Some(d.file_name().to_str()?.to_string())).filter(|n| is_name(n)).map(|name| {
            let folder = self.dir.join(&name);
            let info: Value = serde_json::from_str(&read(&folder.join("wharfkey.json"))).unwrap_or_default();
            let conn = info["conn"].as_str().filter(|c| !c.is_empty()).unwrap_or("podman").to_string();
            Stack { name, conn, own: true, files: vec![folder.join("compose.yaml")], folder }
        }).collect();
        for c in items.iter().filter(|c| c.group_kind == "compose") {
            if stacks.iter().any(|s| s.name == c.group_label && s.conn == c.conn) {
                continue;
            }
            let files: Vec<PathBuf> = c.config_files.split(',').filter(|f| !f.is_empty()).map(|f| Path::new(&c.working_dir).join(f)).collect();
            let yaml = |f: &PathBuf| f.extension().is_some_and(|e| e.eq_ignore_ascii_case("yml") || e.eq_ignore_ascii_case("yaml"));
            let here = ["podman", "docker"].contains(&c.conn.as_str()) && !files.is_empty() && files.iter().all(|f| yaml(f) && f.is_file());
            let folder = if !here { PathBuf::new() } else if c.working_dir.is_empty() { files[0].parent().unwrap_or(Path::new(".")).into() } else { c.working_dir.clone().into() };
            stacks.push(Stack { name: c.group_label.clone(), conn: c.conn.clone(), own: false, files: if here { files } else { vec![] }, folder });
        }
        stacks.sort_by(|a, b| a.name.cmp(&b.name));
        stacks
    }

    /// The compose file or files, and the .env file of a project written here.
    pub fn read(&self, stack: &Stack) -> (String, String) {
        let yaml = stack.files.iter().map(|f| read(f)).collect::<Vec<_>>().join("\n---\n");
        (yaml, if stack.own { read(&stack.folder.join(".env")) } else { String::new() })
    }

    pub fn save(&self, body: &Value) -> Result<()> {
        let folder = self.folder(&text(body, "name"))?;
        let yaml = text(body, "yaml");
        if !yaml.lines().any(|l| l.trim_start().strip_prefix("services").is_some_and(|r| r.trim_start().starts_with(':'))) {
            return Err(Error::bad("A compose file needs a “services:” part"));
        }
        if yaml.len() > 500_000 || text(body, "env").len() > 100_000 {
            return Err(Error::bad("That file is too long"));
        }
        if body["isNew"] == true && folder.exists() {
            return Err(Error::bad(format!("There is already a project called {}", text(body, "name"))));
        }
        private_folder(&folder)?;
        write_private(&folder.join("compose.yaml"), yaml.replace("\r\n", "\n").as_bytes())?;
        if let Some(env) = body["env"].as_str() {
            write_private(&folder.join(".env"), env.replace("\r\n", "\n").as_bytes())?;
        }
        write_private(&folder.join("wharfkey.json"), json!({ "conn": text(body, "conn") }).to_string().as_bytes())
    }

    /// Deletes the files Wharfkey wrote, nothing else. Containers must be removed first.
    pub fn forget(&self, name: &str) -> Result<()> {
        let folder = self.folder(name)?;
        for file in ["compose.yaml", ".env", "wharfkey.json"] {
            let _ = std::fs::remove_file(folder.join(file));
        }
        let _ = std::fs::remove_dir(folder); // stays if you put other files there
        Ok(())
    }

    /// Checked before a task is started, so a mistake is reported at once.
    pub fn check(stack: &Stack, action: &str) -> Result<&'static [&'static [&'static str]]> {
        let steps: &[&[&str]] = match action {
            "up" => &[&["up", "-d"]],
            "update" => &[&["pull"], &["up", "-d", "--force-recreate"]],
            "down" => &[&["down"]],
            _ => return Err(Error::bad("unknown action")),
        };
        if stack.files.is_empty() {
            return Err(Error::bad("The compose file of this project is not on this PC, so Wharfkey can only start and stop it"));
        }
        Ok(steps)
    }

    pub async fn act(&self, stack: Stack, action: String, conn: Arc<Conn>, task: Task) -> Result<()> {
        let steps = Self::check(&stack, &action)?;
        if let Some(agent) = conn.agent() {
            task.log(&format!("Sending the files to {}", conn.name));
            let (yaml, env) = self.read(&stack);
            return agent.compose(&stack.name, &yaml, &env, &action, &task).await;
        }
        if let Some(server) = conn.server.as_ref().filter(|s| s.r#type == "ssh") {
            // The name was checked, so it is safe inside the remote commands.
            let at = format!("\"$HOME/.wharfkey/stacks/{}\"", stack.name);
            let ssh = |remote: String, input: String| {
                let mut args = ssh_args(server);
                args.push(remote);
                (self.run)(Call { cmd: "ssh".into(), args, input, ..Call::default() }, task.clone())
            };
            task.log(&format!("Copying the files to {}", server.name));
            let (yaml, env) = self.read(&stack);
            ssh(format!("umask 077; mkdir -p {at} && cat > {at}/compose.yaml"), yaml).await?;
            ssh(format!("umask 077; cat > {at}/.env"), env).await?;
            for step in steps {
                let what = format!("-p {} {}", stack.name, step.join(" "));
                task.log(&format!("> compose {} on {}", step.join(" "), server.name));
                ssh(format!("cd {at} && if command -v docker >/dev/null 2>&1; then docker compose {what}; else podman compose {what}; fi"), String::new()).await?;
            }
            return Ok(());
        }
        let cmd = if conn.kind == Kind::Podman { "podman" } else { "docker" };
        let mut env = vec![("PODMAN_COMPOSE_WARNING_LOGS".to_string(), "false".to_string())];
        if let Some(s) = &conn.server {
            let secure = s.r#type == "tls";
            let port = if s.port > 0 { s.port } else if secure { 2376 } else { 2375 };
            env.push(("DOCKER_HOST".into(), format!("tcp://{}:{port}", s.host)));
            if secure {
                env.extend([("DOCKER_TLS_VERIFY".into(), "1".into()), ("DOCKER_CERT_PATH".into(), s.cert_dir.clone())]);
            }
        }
        for step in steps {
            task.log(&format!("> {cmd} compose {}", step.join(" ")));
            let mut args = vec!["compose".to_string()];
            args.extend(stack.files.iter().flat_map(|f| ["-f".to_string(), f.to_string_lossy().into_owned()]));
            args.extend(["-p".to_string(), stack.name.clone()]);
            args.extend(step.iter().map(|s| s.to_string()));
            let call = Call { cmd: cmd.into(), args, folder: Some(stack.folder.clone()), env: env.clone(), ..Call::default() };
            (self.run)(call, task.clone()).await.map_err(|e| match cmd {
                "docker" if e.message.contains("not installed") => Error::new("Compose needs the docker command on this PC. Without it, use an SSH connection to the server."),
                _ => e,
            })?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{tests::Temp, Server};
    use std::sync::Mutex;

    fn conn(kind: Kind, r#type: &str) -> Arc<Conn> {
        let server = (kind == Kind::Server).then(|| Server { r#type: r#type.into(), host: "box".into(), name: "Box".into(), ..Server::default() });
        Arc::new(Conn::for_tests(kind, server))
    }

    #[tokio::test]
    async fn write_start_read_and_delete_a_project() {
        let t = Temp::new();
        let ran: Arc<Mutex<Vec<Call>>> = Arc::default();
        let log = ran.clone();
        let mut compose = Compose::new(t.0.clone());
        compose.run = Arc::new(move |call, _| {
            log.lock().unwrap().push(call);
            Box::pin(async { Ok(()) })
        });
        let yaml = "services:\r\n  web:\r\n    image: nginx\r\n";
        let save = |name: &str, yaml: &str, env: Value, new: bool| compose.save(&json!({ "name": name, "conn": "podman", "yaml": yaml, "env": env, "isNew": new }));
        save("shop", yaml, json!("A=1"), true).unwrap();
        assert!(save("shop", yaml, Value::Null, true).unwrap_err().message.contains("already a project"));
        assert!(save("../x", yaml, Value::Null, false).unwrap_err().message.contains("small letters"));
        assert!(save("x", "hello", Value::Null, false).unwrap_err().message.contains("services"));
        let shop = compose.list(&[]).remove(0);
        assert_eq!(compose.read(&shop), (yaml.replace('\r', ""), "A=1".into()));
        save("shop", yaml, Value::Null, false).unwrap();
        assert_eq!(compose.read(&shop).1, "A=1", "null keeps the .env file");

        let took = || std::mem::take(&mut *ran.lock().unwrap());
        compose.act(shop.clone(), "update".into(), conn(Kind::Podman, ""), Task::quiet()).await.unwrap();
        assert_eq!(took().iter().map(|c| format!("{} {}", c.cmd, c.args[3..].join(" "))).collect::<Vec<_>>(), ["podman -p shop pull", "podman -p shop up -d --force-recreate"]);
        compose.act(shop.clone(), "up".into(), conn(Kind::Server, "ssh"), Task::quiet()).await.unwrap();
        let calls = took();
        assert_eq!(calls.iter().map(|c| c.cmd.as_str()).collect::<Vec<_>>(), ["ssh", "ssh", "ssh"]);
        assert!(calls[0].args.last().unwrap().ends_with("cat > \"$HOME/.wharfkey/stacks/shop\"/compose.yaml") && calls[0].input.starts_with("services:"));
        assert!(calls[2].args.last().unwrap().contains("docker compose -p shop up -d"));
        compose.act(shop.clone(), "down".into(), conn(Kind::Server, "tcp"), Task::quiet()).await.unwrap();
        assert!(took()[0].env.contains(&("DOCKER_HOST".into(), "tcp://box:2375".into())));
        std::fs::write(t.0.join("shop/mine.txt"), "keep").unwrap();
        compose.forget("shop").unwrap();
        assert_eq!(std::fs::read_dir(t.0.join("shop")).unwrap().count(), 1, "only its own files are deleted");
    }

    #[test]
    fn projects_started_elsewhere_are_opened_only_when_their_file_is_here() {
        let t = Temp::new();
        std::fs::write(t.0.join("compose.yaml"), "services: {}").unwrap();
        let compose = Compose::new(t.0.join("stacks"));
        let item = |label: &str, files: &str, conn: &str| Item { group_kind: "compose", group_label: label.into(), conn: conn.into(), config_files: files.into(), working_dir: t.0.to_string_lossy().into(), ..Item::default() };
        let list = compose.list(&[item("here", "compose.yaml", "podman"), item("here", "compose.yaml", "podman"), item("gone", "/nope/compose.yaml", "podman"), item("odd", "secret.txt", "podman"), item("far", "compose.yaml", "srv-1")]);
        assert_eq!(list.iter().map(|s| (s.name.as_str(), s.files.len())).collect::<Vec<_>>(), [("far", 0), ("gone", 0), ("here", 1), ("odd", 0)]);
        assert!(Compose::check(&list[0], "up").unwrap_err().message.contains("not on this PC"));
    }

    #[tokio::test]
    async fn output_is_followed_line_by_line() {
        let task = Task::quiet();
        let (cmd, args) = if cfg!(windows) { ("cmd.exe", ["/c", "echo one& echo two 1>&2& exit 4"]) } else { ("sh", ["-c", "printf 'one\\r\\033[31mtwo\\033[0m'; exit 4"]) };
        let e = follow(Call { cmd: cmd.into(), args: args.map(String::from).into(), ..Call::default() }, task.clone()).await.unwrap_err();
        assert!(e.message.ends_with("ended with error 4"), "{}", e.message);
        let mut lines: Vec<String> = task.lines().iter().map(|l| l.trim().to_string()).collect();
        lines.sort();
        assert_eq!(lines, ["one", "two"]);
        assert!(follow(Call { cmd: "no-such-program".into(), ..Call::default() }, task).await.unwrap_err().message.contains("not installed"));
    }
}
