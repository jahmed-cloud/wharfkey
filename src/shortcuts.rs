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

/// A backslash at the end would take the closing quote with it, as in "D:\".
fn quoted(folder: &Path) -> String {
    let path = folder.display().to_string();
    format!("\"{path}{}\"", if path.ends_with('\\') { "\\" } else { "" })
}

// Windows' own numbers for these folders.
const DESKTOP: u128 = 0xB4BFCC3A_DB2C_424C_B029_7FE99A87C641;
const PROGRAMS: u128 = 0xA77F5D77_2E2B_44C3_A6A2_ABA601054A51;
const STARTUP: u128 = 0xB97D20BB_F46A_4C97_BA10_5E3608430854;

#[cfg(windows)]
fn known_folder(id: u128) -> Option<PathBuf> {
    use std::ffi::{c_void, OsString};
    use std::os::windows::ffi::OsStringExt;
    #[repr(C)]
    struct Guid(u32, u16, u16, [u8; 8]);
    #[link(name = "shell32")]
    extern "system" {
        fn SHGetKnownFolderPath(id: *const Guid, flags: u32, user: *mut c_void, path: *mut *mut u16) -> i32;
    }
    #[link(name = "ole32")]
    extern "system" {
        fn CoTaskMemFree(memory: *mut c_void);
    }
    let guid = Guid((id >> 96) as u32, (id >> 80) as u16, (id >> 64) as u16, (id as u64).to_be_bytes());
    let mut path = std::ptr::null_mut();
    // SAFETY: Windows sets the pointer to a text that ends with 0, which is freed once it was copied.
    unsafe {
        let ok = SHGetKnownFolderPath(&guid, 0, std::ptr::null_mut(), &mut path) == 0 && !path.is_null();
        let found = ok.then(|| {
            let length = (0..).take_while(|i| *path.add(*i) != 0).count();
            PathBuf::from(OsString::from_wide(std::slice::from_raw_parts(path, length)))
        });
        CoTaskMemFree(path.cast());
        found
    }
}

#[cfg(not(windows))]
fn known_folder(_: u128) -> Option<PathBuf> {
    None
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

    /// Asked from Windows, because the desktop is often moved to OneDrive. Not through PowerShell: the
    /// first look at the page waits for this, and PowerShell can take seconds to start.
    async fn find(&self) -> Result<Folders> {
        if !cfg!(windows) {
            return Err(Error::bad("Shortcuts are only made on Windows"));
        }
        if let Some(known) = self.folders.lock().unwrap().clone() {
            return Ok(known);
        }
        let folder = |id: u128| known_folder(id).ok_or_else(|| Error::new("Windows did not say where shortcuts go"));
        let found = Folders { desktop: folder(DESKTOP)?, programs: folder(PROGRAMS)?, startup: folder(STARTUP)? };
        *self.folders.lock().unwrap() = Some(found.clone());
        Ok(found)
    }

    async fn create(&self, folder: &Path, extra: &str) -> Result<()> {
        self.write(&folder.join(FILE), format!("--home {} --port {}{extra}", quoted(&self.home), self.port)).await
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
        if on { self.write(&file, format!("agent --quiet --home {}", quoted(&self.home))).await } else { remove(&file) }
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use crate::store::tests::Temp;

    #[tokio::test]
    async fn windows_says_where_shortcuts_go() {
        let r = powershell("[Console]::OutputEncoding = [Text.Encoding]::UTF8; foreach ($n in 'Desktop','Programs','Startup') { [Environment]::GetFolderPath($n) }", &[]).await;
        let said: Vec<PathBuf> = r.out.lines().map(|l| PathBuf::from(l.trim_start_matches('\u{feff}').trim())).collect();
        assert_eq!(said, [DESKTOP, PROGRAMS, STARTUP].map(|id| known_folder(id).unwrap()));
        assert_eq!((quoted(Path::new(r"D:\")).as_str(), quoted(Path::new(r"D:\my data")).as_str()), (r#""D:\\""#, r#""D:\my data""#));
    }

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
