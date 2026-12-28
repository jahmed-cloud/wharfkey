//! Plain-JSON storage: vault.json (your saved links and logins, plain text, test credentials only)
//! and settings.json (sources, pins, servers, what starts at sign-in).

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use url::Url;

use crate::util::{hex, iso_time, keep_aside, now_ms, private_folder, random, read_own, text, uuid, write_private, Error, Result};

const ICONS: &[&str] = &[
    "globe", "database", "server", "box", "chart", "lock", "key", "mail", "code", "terminal", "git", "cloud", "book", "sliders", "user", "shield", "folder", "link",
    "cluster", "drive", "message", "bug", "star", "home", "flask",
];

/// show: visible at once. click: hidden until you click the eye. never: not even sent to the page.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Passwords {
    Show,
    #[default]
    Click,
    Never,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(default)]
pub struct Entry {
    pub url: String,
    pub username: String,
    pub password: String,
    pub notes: String,
    pub icon: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(default)]
pub struct Link {
    pub id: String,
    pub name: String,
    pub category: String,
    #[serde(flatten)]
    pub entry: Entry,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct Vault {
    pub apps: BTreeMap<String, Entry>,
    pub custom: Vec<Link>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct KubeSettings {
    pub contexts: BTreeMap<String, bool>,
    pub show_system_namespaces: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct Autostart {
    pub podman: bool,
    pub apps: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LoginHash {
    pub user: String,
    pub salt: String,
    pub hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct Server {
    pub id: String,
    pub name: String,
    pub r#type: String,
    pub host: String,
    pub port: u16,
    pub user: String,
    pub key_file: String,
    pub cert_dir: String,
    /// Agents only: the public key it must have, and which of its engines this is.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub key: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub engine: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    pub kube: KubeSettings,
    pub pins: Vec<String>,
    pub autostart: Autostart,
    pub setup_done: bool,
    pub passwords: Passwords,
    pub login: Option<LoginHash>,
    pub servers: Vec<Server>,
}

pub struct Store {
    pub home: PathBuf,
    vault_file: PathBuf,
    settings_file: PathBuf,
    data: Mutex<(Vault, Settings)>,
}

/// Reads a file, or starts empty the first time. One with damaged content is kept next to the new one.
fn read<T: Default + for<'a> Deserialize<'a>>(file: &Path) -> Result<T> {
    let Some(bytes) = read_own(file)? else { return Ok(T::default()) }; // first run
    // Earlier versions let everyone on a Linux machine read these.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o600));
    }
    let text = String::from_utf8_lossy(&bytes);
    Ok(serde_json::from_str(text.trim_start_matches('\u{feff}')).unwrap_or_else(|_| {
        keep_aside(file);
        T::default()
    }))
}

fn write<T: Serialize>(file: &Path, value: &T) -> Result<()> {
    if let Some(folder) = file.parent() {
        private_folder(folder)?;
    }
    write_private(file, &serde_json::to_vec_pretty(value)?)
}

fn valid_key(key: &str) -> bool {
    !key.is_empty() && key.chars().count() <= 400 && !["__proto__", "constructor", "prototype"].contains(&key) && !key.chars().any(|c| c < ' ')
}

/// "localhost:3000" becomes http://localhost:3000. Anything but http(s) is refused, so a saved link
/// can never run code when it is clicked.
pub fn clean_url(raw: &str) -> Result<String> {
    let trimmed: String = raw.trim().chars().take(2000).collect();
    if trimmed.is_empty() {
        return Ok(trimmed);
    }
    let has_scheme = trimmed.split_once("://").is_some_and(|(s, _)| s.starts_with(|c: char| c.is_ascii_alphabetic()) && s.chars().all(|c| c.is_ascii_alphanumeric() || "+.-".contains(c)));
    let full = if has_scheme { trimmed } else { format!("http://{trimmed}") };
    let url = Url::parse(&full).map_err(|_| Error::bad("That URL is not valid. Try something like http://localhost:3000"))?;
    if !["http", "https"].contains(&url.scheme()) {
        return Err(Error::bad("A URL must start with http:// or https://. Put other addresses in the notes."));
    }
    Ok(full)
}

fn clean_entry(body: &Value) -> Result<Entry> {
    let pick = |key: &str, max: usize| -> String { text(body, key).chars().take(max).collect() };
    let icon = text(body, "icon");
    Ok(Entry {
        url: clean_url(&text(body, "url"))?,
        username: pick("username", 2000),
        password: pick("password", 2000),
        notes: pick("notes", 10000),
        icon: if ICONS.contains(&icon.as_str()) { icon } else { String::new() },
    })
}

fn clean_link(id: String, body: &Value, fallback: &str) -> Result<Link> {
    let short = |key: &str, max: usize| -> String { text(body, key).trim().chars().take(max).collect() };
    let name = Some(short("name", 200)).filter(|n| !n.is_empty()).unwrap_or_else(|| fallback.to_string());
    if name.is_empty() {
        return Err(Error::bad("Give the link a name"));
    }
    Ok(Link { id, name, category: short("category", 60), entry: clean_entry(body)? })
}

fn toggle(list: &mut Vec<String>, key: &str, on: bool) {
    list.retain(|k| k != key || on);
    if on && !list.iter().any(|k| k == key) {
        list.push(key.to_string());
    }
}

fn is_uuid(id: &str) -> bool {
    let parts: Vec<&str> = id.split('-').collect();
    parts.iter().map(|p| p.len()).eq([8, 4, 4, 4, 12]) && parts.iter().all(|p| p.chars().all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c)))
}

impl Store {
    pub fn open(home: &Path) -> Result<Store> {
        let (vault_file, settings_file) = (home.join("vault.json"), home.join("settings.json"));
        let vault: Vault = read(&vault_file)?;
        let mut settings: Settings = read(&settings_file)?;
        for list in [&mut settings.pins, &mut settings.autostart.apps] {
            let mut seen = std::collections::HashSet::new();
            list.retain(|k| valid_key(k) && seen.insert(k.clone()));
        }
        settings.servers.retain(|s| s.id.len() == 8 && s.id.chars().all(|c| c.is_ascii_hexdigit()) && !s.host.is_empty());
        Ok(Store { home: home.into(), vault_file, settings_file, data: Mutex::new((vault, settings)) })
    }

    fn lock(&self) -> MutexGuard<'_, (Vault, Settings)> {
        self.data.lock().unwrap_or_else(|e| e.into_inner())
    }
    pub fn vault(&self) -> Vault {
        self.lock().0.clone()
    }
    pub fn settings(&self) -> Settings {
        self.lock().1.clone()
    }
    /// Changes a copy, and only uses it once it is saved. So what you see is always what is on the disk.
    fn change_vault<T>(&self, change: impl FnOnce(&mut Vault, &Settings) -> Result<T>) -> Result<T> {
        let mut data = self.lock();
        let mut vault = data.0.clone();
        let result = change(&mut vault, &data.1)?;
        write(&self.vault_file, &vault)?;
        data.0 = vault;
        Ok(result)
    }
    pub fn change_settings(&self, change: impl FnOnce(&mut Settings)) -> Result<()> {
        let mut data = self.lock();
        let mut settings = data.1.clone();
        change(&mut settings);
        write(&self.settings_file, &settings)?;
        data.1 = settings;
        Ok(())
    }

    pub fn set_app(&self, body: &Value) -> Result<()> {
        let key = text(body, "key");
        if !valid_key(&key) {
            return Err(Error::bad("bad key"));
        }
        let entry = clean_entry(body)?;
        self.change_vault(|vault, settings| {
            let entry = keep_hidden(entry, vault.apps.get(&key), settings);
            if entry == Entry::default() {
                vault.apps.remove(&key);
            } else {
                vault.apps.insert(key, entry);
            }
            Ok(())
        })
    }

    pub fn delete_app(&self, key: &str) -> Result<()> {
        self.change_vault(|vault, _| {
            vault.apps.remove(key);
            Ok(())
        })
    }

    pub fn add_link(&self, body: &Value) -> Result<Link> {
        let link = clean_link(uuid(), body, "")?;
        self.change_vault(|vault, _| {
            vault.custom.push(link.clone());
            Ok(link)
        })
    }

    pub fn update_link(&self, body: &Value) -> Result<()> {
        let id = text(body, "id");
        self.change_vault(|vault, settings| {
            let old = vault.custom.iter_mut().find(|l| l.id == id).ok_or_else(gone)?;
            let mut link = clean_link(id.clone(), body, &old.name)?;
            link.entry = keep_hidden(link.entry, Some(&old.entry), settings);
            *old = link;
            Ok(())
        })
    }

    pub fn delete_link(&self, id: &str) -> Result<()> {
        self.change_vault(|vault, _| {
            let at = vault.custom.iter().position(|l| l.id == id).ok_or_else(gone)?;
            vault.custom.remove(at);
            Ok(())
        })?;
        self.change_settings(|s| toggle(&mut s.pins, &format!("link:{id}"), false))
    }

    pub fn set_kube(&self, body: &Value) -> Result<()> {
        self.change_settings(|s| {
            for (name, on) in body["contexts"].as_object().into_iter().flatten() {
                if let (true, Some(on)) = (valid_key(name), on.as_bool()) {
                    s.kube.contexts.insert(name.clone(), on);
                }
            }
            if let Some(on) = body["showSystemNamespaces"].as_bool() {
                s.kube.show_system_namespaces = on;
            }
        })
    }

    pub fn set_pin(&self, key: &str, on: bool) -> Result<()> {
        if !valid_key(key) {
            return Err(Error::bad("bad key"));
        }
        self.change_settings(|s| toggle(&mut s.pins, key, on))
    }

    pub fn set_autostart(&self, body: &Value) -> Result<()> {
        let key = body["key"].as_str();
        if !body["key"].is_null() && !key.is_some_and(|k| valid_key(k) && !k.starts_with("k8s:") && !k.starts_with("srv-")) {
            return Err(Error::bad("bad key"));
        }
        self.change_settings(|s| {
            if let Some(on) = body["podman"].as_bool() {
                s.autostart.podman = on;
            }
            if let Some(key) = key {
                toggle(&mut s.autostart.apps, key, body["on"].as_bool().unwrap_or(false));
            }
        })
    }

    pub fn set_passwords(&self, mode: &Value) -> Result<()> {
        let mode: Passwords = serde_json::from_value(mode.clone()).map_err(|_| Error::bad("unknown choice"))?;
        self.change_settings(|s| s.passwords = mode)
    }

    pub fn add_server(&self, mut server: Server) -> Result<Server> {
        server.id = hex(&random::<4>());
        self.change_settings(|s| s.servers.push(server.clone()))?;
        Ok(server)
    }

    /// An agent that is joined again keeps its place, so pins stay.
    pub fn add_agent(&self, mut server: Server) -> Result<Server> {
        let known = self.settings().servers.into_iter().find(|s| s.r#type == "agent" && s.key == server.key && s.engine == server.engine);
        let Some(known) = known else { return self.add_server(server) };
        server.id = known.id;
        self.change_settings(|s| s.servers.iter_mut().filter(|x| x.id == server.id).for_each(|x| *x = server.clone()))?;
        Ok(server)
    }

    pub fn remove_server(&self, id: &str) -> Result<()> {
        self.change_settings(|s| {
            s.servers.retain(|x| x.id != id);
            s.pins.retain(|k| !k.starts_with(&format!("srv-{id}:")));
        })
    }

    pub fn backup(&self) -> Value {
        let (mut vault, settings) = self.lock().clone();
        if settings.passwords == Passwords::Never {
            vault.apps.values_mut().for_each(|e| e.password.clear());
            vault.custom.iter_mut().for_each(|l| l.entry.password.clear());
        }
        json!({ "app": "wharfkey", "version": 1, "exportedAt": iso_time(now_ms()), "apps": vault.apps, "links": vault.custom })
    }

    /// Adds to what is there. Everything is checked first, so a bad file changes nothing.
    pub fn restore(&self, body: &Value) -> Result<Value> {
        let (Some("wharfkey"), Some(apps), Some(links)) = (body["app"].as_str(), body["apps"].as_object(), body["links"].as_array()) else {
            return Err(Error::bad("That is not a Wharfkey backup file"));
        };
        let apps = apps.iter().filter(|(k, v)| valid_key(k) && v.is_object()).map(|(k, v)| Ok((k.clone(), clean_entry(v)?))).collect::<Result<Vec<_>>>()?;
        let links = links.iter().filter(|l| l.is_object()).map(|l| {
            let id = text(l, "id");
            clean_link(if is_uuid(&id) { id } else { uuid() }, l, "Unnamed link")
        });
        let links = links.collect::<Result<Vec<_>>>()?;
        if apps.len() + links.len() > 2000 {
            return Err(Error::bad("That file has too many entries"));
        }
        let counts = json!({ "apps": apps.len(), "links": links.len() });
        self.change_vault(|vault, _| {
            vault.apps.extend(apps);
            for link in links {
                match vault.custom.iter_mut().find(|l| l.id == link.id) {
                    Some(old) => *old = link,
                    None => vault.custom.push(link),
                }
            }
            Ok(counts)
        })
    }
}

fn gone() -> Error {
    Error::with(404, "That link no longer exists")
}

/// While passwords are never shown, a form cannot send back the one it was not given. Keep it.
fn keep_hidden(mut entry: Entry, old: Option<&Entry>, settings: &Settings) -> Entry {
    if let (Passwords::Never, Some(old), true) = (settings.passwords, old, entry.password.is_empty()) {
        entry.password = old.password.clone();
    }
    entry
}

#[cfg(test)]
pub mod tests {
    use super::*;

    /// A folder that is removed again.
    pub struct Temp(pub PathBuf);
    impl Temp {
        pub fn new() -> Temp {
            let dir = std::env::temp_dir().join(format!("wharfkey-test-{}", uuid()));
            std::fs::create_dir_all(&dir).unwrap();
            Temp(dir)
        }
    }
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn urls_are_completed_and_unsafe_ones_refused() {
        assert_eq!(clean_url(" localhost:3000/x ").unwrap(), "http://localhost:3000/x");
        assert_eq!(clean_url("https://example.test").unwrap(), "https://example.test");
        assert_eq!(clean_url("").unwrap(), "");
        for url in ["javascript:alert(1)", "javascript://x/%0aalert(1)", "file:///c:/x", "data:text/html,x", "http://"] {
            assert!(clean_url(url).unwrap_err().message.contains("URL"), "{url}");
        }
    }

    #[test]
    fn links_pins_and_choices_survive_a_restart() {
        let t = Temp::new();
        let s = Store::open(&t.0).unwrap();
        let link = s.add_link(&json!({ "name": "Router", "url": "192.168.1.1", "username": "admin", "password": "x", "category": "Home", "icon": "globe" })).unwrap();
        s.set_pin(&format!("link:{}", link.id), true).unwrap();
        s.set_pin("shop", true).unwrap();
        s.set_autostart(&json!({ "podman": true })).unwrap();
        s.set_autostart(&json!({ "key": "shop", "on": true })).unwrap();
        let again = Store::open(&t.0).unwrap();
        assert_eq!(again.vault().custom, std::slice::from_ref(&link));
        assert_eq!(link.entry.url, "http://192.168.1.1");
        assert_eq!(again.settings().pins, [format!("link:{}", link.id), "shop".into()]);
        assert!(again.settings().autostart.podman && again.settings().autostart.apps == ["shop"]);
        again.delete_link(&link.id).unwrap();
        assert_eq!(Store::open(&t.0).unwrap().settings().pins, ["shop"], "deleting a link removes its pin");
        assert_eq!(again.update_link(&json!({ "id": link.id, "name": "x" })).unwrap_err().status, 404);
        for key in ["k8s:kind/shop", "srv-1:x", ""] {
            assert!(again.set_autostart(&json!({ "key": key, "on": true })).is_err(), "{key}");
        }
    }

    #[test]
    fn files_of_version_1_are_read() {
        let t = Temp::new();
        std::fs::write(t.0.join("settings.json"), "\u{feff}{\"kube\":{\"contexts\":{\"kind-dev\":false}},\"passwords\":\"never\",\"setupDone\":true,\"login\":null}").unwrap();
        std::fs::write(t.0.join("vault.json"), r#"{"apps":{"shop":{"username":"u"}},"custom":[{"id":"1","name":"Old","url":"http://x"}]}"#).unwrap();
        let s = Store::open(&t.0).unwrap();
        assert!(s.settings().setup_done && s.settings().passwords == Passwords::Never && !s.settings().kube.contexts["kind-dev"]);
        assert_eq!((s.vault().apps["shop"].username.as_str(), s.vault().custom[0].name.as_str()), ("u", "Old"));
    }

    #[test]
    fn a_damaged_vault_is_kept_aside() {
        let t = Temp::new();
        std::fs::write(t.0.join("vault.json"), r#"{"custom":[{"name":"precious""#).unwrap();
        Store::open(&t.0).unwrap().add_link(&json!({ "name": "new" })).unwrap();
        let copy = std::fs::read_dir(&t.0).unwrap().flatten().find(|f| f.file_name().to_string_lossy().contains("unreadable")).unwrap();
        assert!(std::fs::read_to_string(copy.path()).unwrap().contains("precious"));
    }

    /// A folder where the file should be: it is there, but reading it does not work.
    #[test]
    fn a_vault_that_cannot_be_read_is_an_error_and_not_a_fresh_start() {
        let t = Temp::new();
        std::fs::create_dir(t.0.join("vault.json")).unwrap();
        assert!(Store::open(&t.0).err().unwrap().message.contains("could not be read"));
    }

    #[test]
    fn what_could_not_be_saved_is_not_shown_as_saved() {
        let t = Temp::new();
        let s = Store::open(&t.0).unwrap();
        s.add_link(&json!({ "name": "kept" })).unwrap();
        std::fs::create_dir(t.0.join("vault.json.tmp")).unwrap(); // nothing can be written through this
        std::fs::create_dir(t.0.join("settings.json.tmp")).unwrap();
        assert!(s.add_link(&json!({ "name": "lost" })).is_err() && s.set_pin("shop", true).is_err());
        assert_eq!((s.vault().custom.len(), s.settings().pins.len()), (1, 0));
    }

    #[cfg(unix)]
    #[test]
    fn nobody_else_on_the_machine_can_read_the_vault() {
        use std::os::unix::fs::PermissionsExt;
        let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        let t = Temp::new();
        let home = t.0.join("new home");
        Store::open(&home).unwrap().add_link(&json!({ "name": "x", "password": "p" })).unwrap();
        assert_eq!((mode(&home), mode(&home.join("vault.json"))), (0o700, 0o600));
        std::fs::set_permissions(home.join("vault.json"), std::fs::Permissions::from_mode(0o644)).unwrap();
        Store::open(&home).unwrap();
        assert_eq!(mode(&home.join("vault.json")), 0o600, "one from an earlier version is closed too");
    }

    #[test]
    fn a_backup_loads_elsewhere_twice_without_duplicates() {
        let (a, b) = (Temp::new(), Temp::new());
        let from = Store::open(&a.0).unwrap();
        from.add_link(&json!({ "name": "One", "url": "http://localhost:1", "password": "p" })).unwrap();
        from.set_app(&json!({ "key": "shop", "username": "u", "password": "p" })).unwrap();
        let file = from.backup();
        let to = Store::open(&b.0).unwrap();
        to.add_link(&json!({ "name": "Mine" })).unwrap();
        assert_eq!(to.restore(&file).unwrap(), json!({ "apps": 1, "links": 1 }));
        to.restore(&file).unwrap();
        assert_eq!(to.vault().custom.iter().map(|l| l.name.as_str()).collect::<Vec<_>>(), ["Mine", "One"]);
        assert_eq!(to.vault().apps["shop"].password, "p");
        assert!(to.restore(&json!({ "hello": 1 })).unwrap_err().message.contains("not a Wharfkey backup"));
        let mut bad = file.clone();
        bad["links"] = json!([{ "name": "ok" }, { "name": "bad", "url": "javascript:alert(1)" }]);
        assert!(to.restore(&bad).is_err());
        assert_eq!(to.vault().custom.len(), 2, "a bad file changes nothing");
    }

    #[test]
    fn hidden_passwords_are_not_wiped_by_a_form() {
        let t = Temp::new();
        let s = Store::open(&t.0).unwrap();
        let link = s.add_link(&json!({ "name": "x", "password": "p" })).unwrap();
        s.set_passwords(&json!("never")).unwrap();
        s.update_link(&json!({ "id": link.id, "name": "y", "password": "" })).unwrap();
        assert_eq!((s.vault().custom[0].name.as_str(), s.vault().custom[0].entry.password.as_str()), ("y", "p"));
        assert_eq!(s.backup()["links"][0]["password"], "");
        s.set_passwords(&json!("show")).unwrap();
        s.update_link(&json!({ "id": link.id, "name": "y", "password": "" })).unwrap();
        assert_eq!(s.vault().custom[0].entry.password, "");
        assert!(s.set_passwords(&json!("sometimes")).is_err());
    }
}
