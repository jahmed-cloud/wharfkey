//! wharfkey            start it (if needed) and open the page
//! wharfkey stop       stop it
//! wharfkey status     is it running?
//! wharfkey shortcuts  put it on the desktop and in the Start menu (Windows)
//! wharfkey agent      let another Wharfkey manage this machine's containers

mod agent;
mod api;
mod archives;
mod auth;
mod autostart;
mod client;
mod compose;
mod connections;
mod docker;
mod invite;
mod jobs;
mod kube;
mod manage;
mod net;
mod peer;
mod podman;
mod server;
mod shortcuts;
mod stats;
mod store;
mod util;

use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::process::{ExitCode, Stdio};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use util::{pause, Error, Result};

const VERSION: &str = env!("CARGO_PKG_VERSION");

const HELP: &str = "One local page for your containers.

Usage: wharfkey [command] [options]

  start             start it if needed, and open the page (the default)
  stop              stop it
  status            is it running?
  shortcuts         Windows: put it on the desktop and in the Start menu
  startup on|off    Windows: start it when you sign in, or not any more

  agent             on another machine: let your Wharfkey manage its containers; shows a join code
  agent join <code> what the command from Machines, Add a machine does
  agent status      is the agent running, and who may use it?
  agent forget <n>  no longer let the portal called <n> in
  agent stop        stop the agent
  agent startup on|off   start the agent by itself, or not any more

  --port <number>   port of the page (default 9000, or WHARFKEY_PORT), or of the agent (default 9010)
  --listen <ip>     agent: only listen on this address of the machine
  --home <folder>   where your data is kept
  --no-open         do not open the browser
  --sign-in         also start the apps chosen in Settings (for your startup shortcut)
  --reset-login     turn the sign-in off, if you forgot the password
  --version, --help";

#[derive(Debug, PartialEq)]
struct Options {
    command: String,
    port: u16,
    home: Option<PathBuf>,
    open: bool,
    sign_in: bool,
    reset_login: bool,
    on: bool,
    /// What the agent should do, after "agent".
    action: String,
    port_chosen: bool,
    listen: Option<String>,
    portal: String,
    quiet: bool,
}

fn parse(args: impl Iterator<Item = String>) -> Result<Options> {
    let usual = std::env::var("WHARFKEY_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(9000);
    let mut o = Options { command: "start".into(), port: usual, home: None, open: true, sign_in: false, reset_login: false, on: false, action: "start".into(), port_chosen: false, listen: None, portal: String::new(), quiet: false };
    let mut args = args;
    while let Some(a) = args.next() {
        match a.as_str() {
            "agent" => o.command = a,
            "start" | "stop" | "status" | "serve" if o.command == "agent" => o.action = a,
            "forget" | "join" if o.command == "agent" => {
                o.action = a;
                o.portal = args.next().ok_or_else(|| Error::new("Use: wharfkey agent forget <name of the portal>, or wharfkey agent join <code>"))?;
            }
            "--startup" => o.on = true,
            "start" | "stop" | "status" | "shortcuts" | "serve" => o.command = a,
            "startup" => {
                *(if o.command == "agent" { &mut o.action } else { &mut o.command }) = a;
                o.on = match args.next().as_deref() {
                    Some("on") => true,
                    Some("off") => false,
                    _ => return Err(Error::new("Use: wharfkey startup on, or wharfkey startup off")),
                };
            }
            "--port" => {
                o.port = args.next().and_then(|p| p.parse().ok()).filter(|p| *p > 0).ok_or_else(|| Error::new("--port needs a number between 1 and 65535"))?;
                o.port_chosen = true;
            }
            "--listen" => o.listen = Some(args.next().ok_or_else(|| Error::new("--listen needs an address"))?),
            "--quiet" => o.quiet = true,
            "--home" => o.home = Some(args.next().filter(|h| !h.is_empty()).ok_or_else(|| Error::new("--home needs a folder"))?.into()),
            "--no-open" => o.open = false,
            "--sign-in" => o.sign_in = true,
            "--reset-login" => o.reset_login = true,
            "--version" | "-v" | "-V" => o.command = "version".into(),
            "--help" | "-h" => o.command = "help".into(),
            _ => return Err(Error::new(format!("Unknown option {a}. Try: wharfkey --help"))),
        }
    }
    Ok(o)
}

/// Your links, logins and settings: --home, WHARFKEY_HOME, or .wharfkey in your user folder.
fn home_folder(chosen: &Option<PathBuf>) -> Result<PathBuf> {
    let from_env = |key: &str| std::env::var_os(key).filter(|v| !v.is_empty()).map(PathBuf::from);
    let folder = chosen.clone().or_else(|| from_env("WHARFKEY_HOME")).or_else(|| Some(from_env(if cfg!(windows) { "USERPROFILE" } else { "HOME" })?.join(".wharfkey")));
    let folder = folder.ok_or_else(|| Error::new("Your user folder was not found. Say where to keep the data with --home <folder>."))?;
    Ok(std::path::absolute(folder)?)
}

/// Asks whatever is on that port whether it is Wharfkey, so another program is never stopped by mistake.
async fn running(port: u16) -> Option<Value> {
    // Windows needs two seconds to say that nothing listens on a port. Being able to use the port
    // ourselves says the same at once.
    if std::net::TcpListener::bind(("127.0.0.1", port)).is_ok() {
        return None;
    }
    let ask = async {
        let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.ok()?;
        s.write_all(format!("GET /api/session HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-Portal: 1\r\nConnection: close\r\n\r\n").as_bytes()).await.ok()?;
        let mut answer = Vec::new();
        s.read_to_end(&mut answer).await.ok()?;
        let text = String::from_utf8_lossy(&answer).into_owned();
        let info: Value = serde_json::from_str(&text[text.find('{')?..=text.rfind('}')?]).ok()?;
        (info["app"] == "wharfkey").then_some(info)
    };
    tokio::time::timeout(Duration::from_secs(3), ask).await.ok().flatten()
}

fn open_page(url: &str) {
    let (cmd, args): (&str, Vec<&str>) = if cfg!(windows) {
        ("rundll32.exe", vec!["url.dll,FileProtocolHandler", url])
    } else if cfg!(target_os = "macos") {
        ("open", vec![url])
    } else {
        ("xdg-open", vec![url])
    };
    let _ = std::process::Command::new(cmd).args(args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn();
}

async fn stop(port: u16) -> bool {
    let Some(info) = running(port).await else { return false };
    // 0 and 1 mean something else to "kill": everything of ours, and the whole system.
    let Some(pid) = info["pid"].as_u64().filter(|p| *p > 1).map(|p| p.to_string()) else { return false };
    // On Windows a stopped program leaves its children behind, such as a kubectl port-forward.
    if cfg!(windows) {
        util::run("taskkill.exe", &["/PID", &pid, "/T", "/F"], 10_000, &[]).await;
    } else {
        util::run("kill", &["-TERM", &pid], 10_000, &[]).await;
    }
    for _ in 0..25 {
        if running(port).await.is_none() {
            break;
        }
        pause(100).await;
    }
    true
}

/// On Windows a new program also gets the pipes this one was started with. The server would keep them
/// open, and whoever reads our output (an installer, for example) would wait for it forever. That
/// includes handles we were given without knowing, as Windows PowerShell does.
#[cfg(windows)]
fn keep_output_to_ourselves() {
    extern "system" {
        fn SetHandleInformation(handle: *mut std::ffi::c_void, mask: u32, flags: u32) -> i32;
    }
    const INHERIT: u32 = 1;
    // Handles are small multiples of four. What the new program does need is passed on when it starts.
    for handle in (4..=0x1_0000usize).step_by(4) {
        // SAFETY: only clears a flag on handles of this process; a number that is none is refused.
        unsafe { SetHandleInformation(handle as *mut std::ffi::c_void, INHERIT, 0) };
    }
}

/// Starts this program once more, in the background, with its output in a log file.
fn in_background(args: &[&OsStr], home: &Path, log: &Path, sign_in: bool) -> Result<std::process::Child> {
    util::private_folder(home)?;
    let out = std::fs::File::create(log)?;
    let mut server = std::process::Command::new(std::env::current_exe()?);
    server.args(args).arg("--home").arg(home).current_dir(home);
    server.env("PORTAL_SIGN_IN", if sign_in { "1" } else { "0" });
    server.stdin(Stdio::null()).stdout(out.try_clone()?).stderr(out);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        keep_output_to_ourselves();
        server.creation_flags(0x0800_0000 | 0x0000_0200); // no window, and not ended together with this one
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        server.process_group(0);
    }
    Ok(server.spawn()?)
}

fn did_not_start(what: &str, log: &Path) -> Error {
    let said = std::fs::read_to_string(log).unwrap_or_default();
    let last = said.trim().lines().last().map(String::from).unwrap_or_else(|| format!("See {}", log.display()));
    Error::new(format!("{what} did not start. {last}"))
}

async fn start(o: &Options, home: &Path) -> Result<()> {
    let url = format!("http://localhost:{}", o.port);
    let already = running(o.port).await;
    if already.is_none() {
        let log = home.join("wharfkey.log");
        let mut server = in_background(&["serve".as_ref(), "--port".as_ref(), o.port.to_string().as_ref()], home, &log, o.sign_in)?;
        let mut up = false;
        for _ in 0..75 {
            pause(100).await;
            up = running(o.port).await.is_some();
            if up || server.try_wait()?.is_some() {
                break;
            }
        }
        if !up {
            return Err(did_not_start("Wharfkey", &log));
        }
    }
    match already.as_ref().and_then(|info| info["version"].as_str()) {
        None => println!("Wharfkey is running on {url}"),
        Some(VERSION) => println!("Wharfkey is already running on {url}"),
        Some(other) => println!("Wharfkey {other} is already running on {url}. Stop it and start again to use version {VERSION}."),
    }
    if o.open && !o.sign_in {
        open_page(&url);
    }
    Ok(())
}

fn engines_of(status: &Value) -> String {
    let found: Vec<String> = status["engines"].as_array().into_iter().flatten().map(|e| format!("{} {}", util::text(e, "name"), util::text(e, "version"))).collect();
    if found.is_empty() { "No Docker or Podman answers here yet. Is it running, and may this user use it?".into() } else { format!("It found {}.", found.join(" and ")) }
}

/// Starts the agent if it does not run yet, and returns what it says about itself.
async fn agent_up(o: &Options, home: &Path) -> Result<Value> {
    let ask = json!({ "do": "status" });
    let mut status = agent::own(home, &ask).await;
    if status.is_some() && (o.port_chosen || o.listen.is_some()) {
        return Err(Error::new("The agent is already running. Stop it first to change where it listens: wharfkey agent stop"));
    }
    if status.is_none() {
        agent::prepare(home, o.port_chosen.then_some(o.port), o.listen.as_deref())?;
        let log = home.join("agent.log");
        let mut child = in_background(&["agent".as_ref(), "serve".as_ref()], home, &log, false)?;
        for _ in 0..75 {
            pause(100).await;
            status = agent::own(home, &ask).await;
            if status.is_some() || child.try_wait()?.is_some() {
                break;
            }
        }
        if status.is_none() {
            return Err(did_not_start("The agent", &log));
        }
    }
    Ok(status.unwrap_or_default())
}

/// Has the system start the agent from now on, and starts it.
async fn agent_at_startup(o: &Options, home: &Path) -> Result<String> {
    if cfg!(windows) {
        shortcuts::Shortcuts::new(home, o.port).set_agent_startup(o.on).await?;
        return Ok(if o.on { "The agent starts when you sign in." } else { "The agent no longer starts when you sign in." }.into());
    }
    if o.on {
        agent::prepare(home, o.port_chosen.then_some(o.port), o.listen.as_deref())?;
        agent::own(home, &json!({ "do": "stop" })).await; // the system takes over
        pause(400).await;
    }
    let said = if cfg!(target_os = "macos") { agent::set_launch_agent(home, o.on).await? } else { agent::set_service(home, o.on).await? };
    for _ in 0..40 {
        if !o.on || agent::own(home, &json!({ "do": "status" })).await.is_some() {
            break;
        }
        pause(250).await;
    }
    Ok(said)
}

/// The end of "Add a machine": this machine lets the Wharfkey that made the code in.
async fn join(o: &Options, home: &Path) -> Result<()> {
    let code = agent::Code::read(agent::INVITE, &o.portal)?;
    if o.on {
        match agent_at_startup(o, home).await {
            Ok(said) => println!("{said}"),
            Err(e) => println!("The agent will not start by itself: {e}"),
        }
    }
    // Its port was already taken care of above, if one was chosen.
    let status = agent_up(&Options { port_chosen: o.port_chosen && !o.on, listen: o.listen.clone().filter(|_| !o.on), command: String::new(), home: None, action: String::new(), portal: String::new(), ..*o }, home).await?;
    println!("{}", engines_of(&status));
    let port = status["port"].as_u64().unwrap_or_default();
    let firewall = format!("let TCP port {port} through the firewall of this machine");
    let answer = agent::accept(home, &code).await?;
    if answer.is_null() {
        let own: Vec<String> = agent::own_addresses().iter().map(|a| if port == u64::from(agent::PORT) { a.to_string() } else { format!("{a}:{port}") }).collect();
        println!("\nThis machine is ready. It could not report to your Wharfkey, which is usual when a firewall protects that PC.\nSo enter this address there, below the command:\n\n  {}\n\nIf it is not found, {firewall}.", own.join("\n  "));
    } else if answer["reached"] == false {
        println!("\n{} knows this machine now, but cannot reach it yet: {firewall}.", util::text(&answer, "name"));
    } else {
        println!("\nDone. This machine now shows up in the Wharfkey on {}.", util::text(&answer, "name"));
    }
    Ok(())
}

async fn start_agent(o: &Options, home: &Path) -> Result<()> {
    let status = agent_up(o, home).await?;
    if o.quiet {
        return Ok(());
    }
    let port = status["port"].as_u64().unwrap_or_default();
    println!("The agent is running on this machine, port {port}. {}", engines_of(&status));
    let code = agent::own(home, &json!({ "do": "code" })).await.ok_or_else(|| Error::new("The agent gave no code"))?;
    println!("\nIn your Wharfkey, choose Machines, Add a machine, Other ways, and paste this code:\n\n{}\n", util::text(&code, "code"));
    println!("It works once, within 15 minutes. For another one, run this again.\nWhoever joins can control all containers here, so only give it to yourself.");
    println!("If this machine cannot be reached, let TCP port {port} through its firewall.");
    Ok(())
}

async fn agent_command(o: &Options, home: &Path) -> Result<()> {
    match o.action.as_str() {
        "serve" => return agent::serve(home).await,
        "status" => match agent::own(home, &json!({ "do": "status" })).await {
            None => println!("The agent is not running."),
            Some(s) => {
                println!("The agent {} is running, port {}. {}", util::text(&s, "version"), s["port"], engines_of(&s));
                let portals = s["portals"].as_array().cloned().unwrap_or_default();
                for p in &portals {
                    println!("  {} may use it, since {}", util::first(util::text(p, "name"), "A Wharfkey without a name"), util::text(p, "since").get(..10).unwrap_or_default());
                }
                if portals.is_empty() {
                    println!("  Nobody has joined it yet. For a join code: wharfkey agent");
                }
            }
        },
        "stop" => {
            let stopped = agent::own(home, &json!({ "do": "stop" })).await.is_some();
            for _ in 0..30 {
                if !stopped || agent::own(home, &json!({ "do": "status" })).await.is_none() {
                    break;
                }
                pause(100).await;
            }
            println!("{}", if stopped { "The agent stopped." } else { "The agent is not running." });
        }
        "forget" => {
            let gone = agent::own(home, &json!({ "do": "forget", "name": o.portal })).await.ok_or_else(|| Error::new("The agent is not running."))?;
            if gone["gone"] == 0 {
                return Err(Error::new(format!("No portal called {} may use this agent. See: wharfkey agent status", o.portal)));
            }
            println!("{} may no longer use this agent.", o.portal);
        }
        "startup" => println!("{}", agent_at_startup(o, home).await?),
        "join" => join(o, home).await?,
        _ => start_agent(o, home).await?,
    }
    Ok(())
}

async fn main_command(o: Options) -> Result<()> {
    if o.command == "help" {
        println!("Wharfkey {VERSION}: {HELP}\n\nYour links, logins and settings are kept in .wharfkey in your user folder,\nor in the folder named by WHARFKEY_HOME.");
        return Ok(());
    }
    if o.command == "version" {
        println!("{VERSION}");
        return Ok(());
    }
    let home = home_folder(&o.home)?;
    if o.command == "agent" {
        return agent_command(&o, &home).await;
    }
    if o.reset_login {
        stop(o.port).await;
        store::Store::open(&home)?.change_settings(|s| s.login = None)?;
        println!("Sign-in is off. Turn it on again in Settings.");
    }
    match o.command.as_str() {
        "serve" => server::serve(&home, o.port).await?,
        "stop" => println!("{}", if stop(o.port).await { "Wharfkey stopped." } else { "Wharfkey is not running." }),
        "status" => match running(o.port).await {
            Some(info) => println!("Wharfkey {} is running on http://localhost:{}", info["version"].as_str().unwrap_or_default(), o.port),
            None => println!("Wharfkey is not running."),
        },
        "shortcuts" => {
            shortcuts::Shortcuts::new(&home, o.port).add_to_menus().await?;
            println!("Added Wharfkey to the desktop and the Start menu.");
        }
        "startup" => {
            shortcuts::Shortcuts::new(&home, o.port).set_startup(o.on).await?;
            println!("{}", if o.on { "Wharfkey starts when you sign in." } else { "Wharfkey no longer starts when you sign in." });
        }
        _ => start(&o, &home).await?,
    }
    Ok(())
}

#[tokio::main]
async fn main() -> ExitCode {
    let result = match parse(std::env::args().skip(1)) {
        Ok(options) => main_command(options).await,
        Err(e) => Err(e),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("{e}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn options_are_understood_or_explained() {
        let read = |line: &str| parse(line.split_whitespace().map(String::from));
        let o = read("stop --port 9001 --home /x --no-open").unwrap();
        assert_eq!((o.command.as_str(), o.port, o.home, o.open), ("stop", 9001, Some("/x".into()), false));
        assert!(read("startup on").unwrap().on && !read("startup off").unwrap().on);
        let o = read("agent startup on --port 9011 --listen 10.0.0.5").unwrap();
        assert_eq!((o.command.as_str(), o.action.as_str(), o.on, o.port, o.port_chosen, o.listen.as_deref()), ("agent", "startup", true, 9011, true, Some("10.0.0.5")));
        assert_eq!((read("agent").unwrap().action.as_str(), read("agent stop").unwrap().action.as_str(), read("agent forget laptop").unwrap().portal.as_str()), ("start", "stop", "laptop"));
        for wrong in ["agent forget", "agent what", "--listen", "--port x", "--port 0", "--port 70000", "--home", "startup", "startup maybe", "--what"] {
            assert!(read(wrong).is_err(), "{wrong}");
        }
    }
}
