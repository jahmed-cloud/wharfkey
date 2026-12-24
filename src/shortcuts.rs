//! Windows shortcuts: desktop, Start menu, and the Startup folder that runs things at sign-in.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde_json::{json, Value};

use crate::util::{run, Error, Result};

const FILE: &str = "Wharfkey.lnk";
const AGENT: &str = "Wharfkey agent.lnk";

/// Values travel in environment variables, so no path can be mistaken for a command.
const CREATE: &str = "
$s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:WK_FILE)
$s.TargetPath = $env:WK_TARGET; $s.Arguments = $env:WK_ARGS; $s.WorkingDirectory = $env:WK_HOME
$s.IconLocation = $env:WK_TARGET; $s.Description = 'Your containers, addresses and test logins on one page'; $s.WindowStyle = 7
$s.Save()";

#[derive(Debug, Clone)]
struct Folders {
    desktop: PathBuf,
    programs: PathBuf,
    startup: PathBuf,
}

pub struct Shortcuts {
    home: PathBuf,
    port: u16,
    folders: Mutex<Option<Folders>>,
}

fn remove(file: &Path) -> Result<()> {
    match std::fs::remove_file(file) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
        _ => Ok(()),
    }
}

async fn powershell(script: &str, env: &[(&str, String)]) -> crate::util::Ran {
    run("powershell.exe", &["-NoProfile", "-NonInteractive", "-Command", script], 30_000, env).await
}

impl Shortcuts {
    pub fn new(home: &Path, port: u16) -> Shortcuts {
        // For trying out the installer: puts every shortcut in one folder.
        let all = std::env::var_os("WHARFKEY_SHORTCUT_DIR").map(PathBuf::from);
        let folders = all.map(|f| Folders { desktop: f.clone(), programs: f.clone(), startup: f });
        Shortcuts { home: home.into(), port, folders: Mutex::new(folders) }
    }

    /// Asked from Windows, because the desktop is often moved to OneDrive.
    async fn find(&self) -> Result<Folders> {
        if !cfg!(windows) {
            return Err(Error::bad("Shortcuts are only made on Windows"));
        }
        if let Some(known) = self.folders.lock().unwrap().clone() {
            return Ok(known);
        }
        let r = powershell("[Console]::OutputEncoding = [Text.Encoding]::UTF8; foreach ($n in 'Desktop','Programs','Startup') { [Environment]::GetFolderPath($n) }", &[]).await;
        let lines: Vec<PathBuf> = r.out.lines().map(|l| PathBuf::from(l.trim_start_matches('\u{feff}').trim())).collect();
        let [desktop, programs, startup] = lines.as_slice() else { return Err(Error::new("Windows did not say where shortcuts go")) };
        let found = Folders { desktop: desktop.clone(), programs: programs.clone(), startup: startup.clone() };
        *self.folders.lock().unwrap() = Some(found.clone());
        Ok(found)
    }

    async fn create(&self, folder: &Path, extra: &str) -> Result<()> {
        self.write(&folder.join(FILE), format!("--home \"{}\" --port {}{extra}", self.home.display(), self.port)).await
    }

    async fn write(&self, file: &Path, args: String) -> Result<()> {
        std::fs::create_dir_all(&self.home)?;
        let show = |p: &Path| p.to_string_lossy().into_owned();
        let env = [
            ("WK_FILE", show(file)),
            ("WK_TARGET", show(&std::env::current_exe()?)),
            ("WK_HOME", show(&self.home)),
            ("WK_ARGS", args),
        ];
        let r = powershell(CREATE, &env).await;
        if r.code == 0 { Ok(()) } else { Err(Error::new(crate::util::first(r.err.trim().into(), "Windows could not create the shortcut"))) }
    }

    pub async fn add_to_menus(&self) -> Result<()> {
        let f = self.find().await?;
        self.create(&f.desktop, "").await?;
        self.create(&f.programs, "").await
    }

    pub async fn startup(&self) -> Value {
        let on = self.find().await.is_ok_and(|f| f.startup.join(FILE).exists());
        json!({ "supported": cfg!(windows), "on": on })
    }

    pub async fn set_startup(&self, on: bool) -> Result<()> {
        let f = self.find().await?;
        if on {
            return self.create(&f.startup, " --sign-in").await;
        }
        remove(&f.startup.join(FILE))
    }

    /// The agent (agent.rs), which remembers its own port.
    pub async fn set_agent_startup(&self, on: bool) -> Result<()> {
        let file = self.find().await?.startup.join(AGENT);
        if on { self.write(&file, format!("agent --quiet --home \"{}\"", self.home.display())).await } else { remove(&file) }
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use crate::store::tests::Temp;

    #[tokio::test]
    async fn shortcuts_point_at_this_program_and_can_be_taken_away() {
        let t = Temp::new();
        let dir = |n: &str| {
            let d = t.0.join(format!("{n} & 'co'"));
            std::fs::create_dir_all(&d).unwrap();
            d
        };
        let folders = Folders { desktop: dir("desktop"), programs: dir("programs"), startup: dir("startup") };
        let s = Shortcuts { home: t.0.join("my data"), port: 9005, folders: Mutex::new(Some(folders.clone())) };
        s.add_to_menus().await.unwrap();
        s.set_startup(true).await.unwrap();
        assert!(folders.desktop.join(FILE).exists() && folders.programs.join(FILE).exists());
        assert_eq!(s.startup().await, json!({ "supported": true, "on": true }));
        let r = powershell("$s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:F); $s.TargetPath; $s.Arguments", &[("F", folders.startup.join(FILE).to_string_lossy().into())]).await;
        let lines: Vec<&str> = r.out.lines().collect();
        assert_eq!(lines[0].to_lowercase(), std::env::current_exe().unwrap().to_string_lossy().to_lowercase());
        assert_eq!(lines[1], format!("--home \"{}\" --port 9005 --sign-in", s.home.display()));
        s.set_agent_startup(true).await.unwrap();
        assert!(folders.startup.join(AGENT).exists());
        s.set_agent_startup(false).await.unwrap();
        assert!(!folders.startup.join(AGENT).exists() && folders.startup.join(FILE).exists());
        s.set_startup(false).await.unwrap();
        assert_eq!(s.startup().await["on"], false);
    }
}
