//! wharfkey            start it (if needed) and open the page
//! wharfkey stop       stop it
//! wharfkey status     is it running?
//! wharfkey shortcuts  put it on the desktop and in the Start menu (Windows)

mod api;
mod archives;
mod auth;
mod autostart;
mod client;
mod compose;
mod connections;
mod docker;
mod jobs;
mod kube;
mod manage;
mod net;
mod podman;
mod server;
mod shortcuts;
mod stats;
mod store;
mod util;

use std::path::{Path, PathBuf};
use std::process::{ExitCode, Stdio};
use std::time::Duration;

use serde_json::Value;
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

  --port <number>   port of the page (default 9000, or WHARFKEY_PORT)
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
}

fn parse(args: impl Iterator<Item = String>) -> Result<Options> {
    let usual = std::env::var("WHARFKEY_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(9000);
    let mut o = Options { command: "start".into(), port: usual, home: None, open: true, sign_in: false, reset_login: false, on: false };
    let mut args = args;
    while let Some(a) = args.next() {
        match a.as_str() {
            "start" | "stop" | "status" | "shortcuts" | "serve" => o.command = a,
            "startup" => {
                o.command = a;
                o.on = match args.next().as_deref() {
                    Some("on") => true,
                    Some("off") => false,
                    _ => return Err(Error::new("Use: wharfkey startup on, or wharfkey startup off")),
                };
            }
            "--port" => o.port = args.next().and_then(|p| p.parse().ok()).filter(|p| *p > 0).ok_or_else(|| Error::new("--port needs a number between 1 and 65535"))?,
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
    let pid = info["pid"].as_u64().unwrap_or(0).to_string();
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
/// open, and whoever reads our output (an installer, for example) would wait for it forever.
#[cfg(windows)]
fn keep_output_to_ourselves() {
    use std::os::windows::io::AsRawHandle;
    extern "system" {
        fn SetHandleInformation(handle: *mut std::ffi::c_void, mask: u32, flags: u32) -> i32;
    }
    const INHERIT: u32 = 1;
    for handle in [std::io::stdin().as_raw_handle(), std::io::stdout().as_raw_handle(), std::io::stderr().as_raw_handle()] {
        // SAFETY: only clears a flag on handles this process owns; an invalid one is refused with an error.
        unsafe { SetHandleInformation(handle.cast(), INHERIT, 0) };
    }
}

async fn start(o: &Options, home: &Path) -> Result<()> {
    let url = format!("http://localhost:{}", o.port);
    let already = running(o.port).await;
    if already.is_none() {
        std::fs::create_dir_all(home)?;
        let log = home.join("wharfkey.log");
        let out = std::fs::File::create(&log)?;
        let mut server = std::process::Command::new(std::env::current_exe()?);
        server.args(["serve", "--port", &o.port.to_string(), "--home"]).arg(home).current_dir(home);
        server.env("PORTAL_SIGN_IN", if o.sign_in { "1" } else { "0" });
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
        let mut server = server.spawn()?;
        let mut up = false;
        for _ in 0..75 {
            pause(100).await;
            up = running(o.port).await.is_some();
            if up || server.try_wait()?.is_some() {
                break;
            }
        }
        if !up {
            let said = std::fs::read_to_string(&log).unwrap_or_default();
            let last = said.trim().lines().last().map(String::from).unwrap_or_else(|| format!("See {}", log.display()));
            return Err(Error::new(format!("Wharfkey did not start. {last}")));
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
    if o.reset_login {
        stop(o.port).await;
        store::Store::open(&home).change_settings(|s| s.login = None)?;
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
        for wrong in ["--port x", "--port 0", "--port 70000", "--home", "startup", "startup maybe", "--what"] {
            assert!(read(wrong).is_err(), "{wrong}");
        }
    }
}
