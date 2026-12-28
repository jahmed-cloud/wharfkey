//! Everything the page can ask for.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use regex_lite::Regex;
use serde_json::{json, Value};

use crate::archives::Archives;
use crate::auth::{Auth, Session};
use crate::autostart::SignIn;
use crate::compose::{Compose, Stack};
use crate::connections::{Conn, Connections, Kind};
use crate::invite::Invites;
use crate::jobs::Jobs;
use crate::kube::{Kube, Reference};
use crate::net::{self, Listeners, Reach};
use crate::podman::Podman;
use crate::shortcuts::Shortcuts;
use crate::stats::Stats;
use crate::store::{Entry, Passwords, Store};
use crate::util::{flag_port_clashes, now_ms, pause, program, text, undone, Error, Item, Result};

/// One request, and the session it may start or end.
pub struct Request {
    pub query: HashMap<String, String>,
    pub body: Value,
    /// The two halves of the session, see auth.rs.
    pub token: String,
    pub key: String,
    /// A new session, or an empty one to end it.
    pub session: Option<Session>,
}

impl Request {
    fn q(&self, key: &str) -> &str {
        self.query.get(key).map(String::as_str).unwrap_or_default()
    }
    fn b(&self, key: &str) -> &str {
        self.body[key].as_str().unwrap_or_default()
    }
}

pub struct Api {
    home: PathBuf,
    port: u16,
    store: Arc<Store>,
    auth: Auth,
    jobs: Jobs,
    connections: Arc<Connections>,
    invites: Arc<Invites>,
    podman: Arc<Podman>,
    kube: Arc<Kube>,
    compose: Arc<Compose>,
    archives: Archives,
    listeners: Listeners,
    reach: Reach,
    stats: Stats,
    sampling: tokio::sync::Mutex<()>,
    signin: SignIn,
    shortcuts: Shortcuts,
}

/// "postgresql://user:password@host" without the password.
fn without_password(connection: &str) -> String {
    static LOGIN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"://([^:@/]*):[^@]*@").unwrap());
    LOGIN.replace(connection, "://$1@").into_owned()
}

fn names_a_secret(setting: &str) -> bool {
    let s = setting.to_uppercase();
    ["PASS", "PWD", "SECRET", "TOKEN", "KEY", "CREDENTIAL", "_URL=", "_URI=", "_DSN="].iter().any(|w| s.contains(w))
}

fn is_container_id(id: &str) -> bool {
    (12..=64).contains(&id.len()) && id.chars().all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c))
}

fn container(id: &str) -> Result<&str> {
    if is_container_id(id) { Ok(id) } else { Err(Error::bad("unknown container")) }
}

fn reference(get: impl Fn(&str) -> String) -> Reference {
    Reference { context: get("context"), namespace: get("namespace"), kind: get("kind"), name: get("name") }
}

fn done(_: ()) -> Value {
    json!({ "ok": true })
}

impl Api {
    pub fn new(home: &Path, port: u16) -> Result<Api> {
        let store = Arc::new(Store::open(home)?);
        let connections = Arc::new(Connections::new(store.clone()));
        Ok(Api {
            home: home.into(),
            port,
            auth: Auth::new(store.clone()),
            jobs: Jobs::default(),
            invites: Arc::new(Invites::new(connections.clone())),
            connections,
            podman: Arc::new(Podman::new(program("podman"))),
            kube: Arc::new(Kube::new(store.clone())),
            compose: Arc::new(Compose::new(home.join("stacks"))),
            archives: Archives(home.join("images")),
            listeners: Listeners::default(),
            reach: Reach::default(),
            stats: Stats::default(),
            sampling: Default::default(),
            signin: SignIn::default(),
            shortcuts: Shortcuts::new(home, port),
            store,
        })
    }

    pub fn started(self: &Arc<Self>) {
        let me = self.clone();
        tokio::spawn(async move { me.kube.refresh().await });
        self.connections.snapshot();
        if std::env::var("PORTAL_SIGN_IN").is_ok_and(|v| v == "1") {
            let me = self.clone();
            tokio::spawn(async move {
                let choices = me.store.settings().autostart;
                me.signin.run(choices, &me.podman, &me.connections.docker.docker).await;
            });
        }
    }

    pub fn stop(&self) {
        self.jobs.cancel_all();
        self.kube.stop_all_forwards();
        self.invites.close();
        self.connections.close_all();
    }

    // -- State -----------------------------------------------------------------------------------

    /// Containers on this PC, without listing one twice when Podman also answers Docker's address.
    async fn local(&self) -> (crate::podman::Listing, crate::docker::Listing, Vec<Item>) {
        let (p, mut d) = tokio::join!(self.podman.list(), self.connections.docker.docker.list());
        d.items.retain(|i| !p.items.iter().any(|x| x.id == i.id));
        let mut items = p.items.clone();
        items.extend(d.items.iter().cloned());
        flag_port_clashes(&mut items);
        (p, d, items)
    }

    fn may_ask(&self, url: &str) -> bool {
        net::host_of(url).is_some_and(|host| net::is_local(&host) || self.connections.servers().iter().filter_map(|c| c.server.as_ref()).any(|s| s.host.to_lowercase() == host))
    }

    fn reach_of(&self, url: &str, version: i64) -> &'static str {
        if self.may_ask(url) { self.reach.of(url, version) } else { "" }
    }

    async fn state(&self) -> Result<Value> {
        let ((p, d, mut items), startup) = tokio::join!(self.local(), self.shortcuts.startup());
        let kube = self.kube.snapshot();
        let mut servers = self.connections.snapshot();
        let described: Vec<Value> = servers.iter().map(|s| s.describe()).collect();
        for s in &mut servers {
            flag_port_clashes(&mut s.listing.items);
            items.append(&mut s.listing.items);
        }
        for item in &mut items {
            let running = item.state == "running";
            for port in &mut item.published {
                port.reach = Some(if running && !port.url.is_empty() { self.reach_of(&port.url, item.started_at) } else { "" });
            }
        }
        items.extend(kube.items.iter().cloned());

        let settings = self.store.settings();
        let vault = self.store.vault();
        let never = settings.passwords == Passwords::Never;
        if never {
            // Passwords do not leave the server at all.
            for item in &mut items {
                item.logins.clear();
                item.secrets.clear();
                let forwards = item.kube.iter_mut().flat_map(|k| k.forwards.iter_mut()).filter_map(|f| f.active.as_mut());
                for port in item.published.iter_mut().chain(forwards) {
                    port.connection = without_password(&port.connection);
                }
            }
        }
        let entry = |e: &Entry, extra: Value| {
            let mut v = serde_json::to_value(e).unwrap_or_default();
            if never {
                v["password"] = json!("");
                v["hasPassword"] = json!(!e.password.is_empty());
            }
            for (key, value) in extra.as_object().into_iter().flatten() {
                v[key] = value.clone();
            }
            v
        };
        let apps: serde_json::Map<String, Value> = vault.apps.iter().map(|(k, e)| (k.clone(), entry(e, Value::Null))).collect();
        let links: Vec<Value> = vault.custom.iter().map(|l| {
            let reach = if l.entry.url.is_empty() { "" } else { self.reach_of(&l.entry.url, 0) };
            entry(&l.entry, json!({ "id": l.id, "name": l.name, "category": l.category, "reach": reach }))
        }).collect();

        let mut docker = serde_json::to_value(&d.status)?;
        docker["ok"] = json!(d.ok);
        docker["count"] = json!(d.items.len());
        Ok(json!({
            "podman": { "ok": p.ok, "installed": p.installed, "error": p.error, "count": p.items.len(), "machine": p.machine.map_or(json!({ "state": "running" }), |m| json!(m)) },
            "docker": docker,
            "kube": {
                "installed": kube.installed, "version": kube.version, "loading": kube.loading, "current": kube.current, "contexts": kube.contexts,
                "count": kube.items.len(), "showSystemNamespaces": settings.kube.show_system_namespaces,
            },
            "servers": described,
            "items": items,
            "vault": apps,
            "custom": links,
            "pins": settings.pins,
            "autostart": { "podman": settings.autostart.podman, "apps": settings.autostart.apps, "report": self.signin.report() },
            "passwords": settings.passwords,
            "signIn": settings.login.map(|l| l.user).unwrap_or_default(),
            "startup": startup,
            "home": self.home,
            "version": env!("CARGO_PKG_VERSION"),
            "jobs": self.jobs.summaries(12),
        }))
    }

    async fn load(&self) -> Value {
        let _one_at_a_time = self.sampling.lock().await;
        if let Some(recent) = self.stats.recent(now_ms()) {
            return json!(recent);
        }
        // One that is switched off, or slow, must not hold up the numbers of all others.
        let servers: Vec<_> = self.connections.servers().into_iter().filter(|c| c.answers()).collect();
        let from_servers = futures_util::future::join_all(servers.iter().map(|c| async {
            let samples = tokio::time::timeout(Duration::from_secs(8), c.docker.stats()).await.unwrap_or_default();
            (c.conn.clone(), samples, now_ms())
        }));
        let ((p, p_at), (d, d_at), mut rows) = tokio::join!(
            async { (self.podman.stats().await, now_ms()) },
            async { (self.connections.docker.docker.stats().await, now_ms()) },
            from_servers
        );
        rows.extend([("podman".to_string(), p, p_at), ("docker".to_string(), d, d_at)]);
        json!(self.stats.add(rows))
    }

    // -- Start, stop, restart --------------------------------------------------------------------

    async fn act(&self, b: &Value) -> Result<()> {
        let (action, conn, one) = (text(b, "action"), text(b, "conn"), b["scope"] == "item");
        if !["start", "stop", "restart"].contains(&action.as_str()) {
            return Err(Error::bad("unknown action"));
        }
        let group = text(b, "group");
        let members = |ok: bool, problem: String, items: Vec<Item>| -> Result<Vec<Item>> {
            let members: Vec<Item> = items.into_iter().filter(|i| i.group == group).collect();
            match (ok, members.is_empty()) {
                (false, _) => Err(Error::with(502, crate::util::first(problem, "Not available"))),
                (_, true) => Err(Error::with(404, "That app no longer exists")),
                _ => Ok(members),
            }
        };
        match conn.as_str() {
            "k8s" if one => self.kube.item_action(&reference(|k| text(b, k)), &action).await,
            "k8s" => self.kube.group_action(&text(b, "context"), &text(b, "namespace"), &action).await,
            "podman" => {
                let name = text(b, "name");
                if one {
                    self.podman.item_action(podman_name(&name)?, &action).await?;
                } else {
                    let l = self.podman.list().await;
                    self.podman.group_action(&members(l.ok, l.error, l.items)?, &action).await?;
                }
                self.confirm(&conn, if one { "" } else { &group }, &name, &action).await
            }
            _ => {
                let c = self.connections.get(&conn)?;
                let result = if one {
                    c.docker.item_action(container(&text(b, "id"))?, &action).await
                } else {
                    let l = c.docker.list().await;
                    c.docker.group_action(&members(l.ok, l.status.reason, l.items)?, &action).await
                };
                let result = match result {
                    Ok(()) => self.confirm(&conn, if one { "" } else { &group }, &text(b, "id"), &action).await,
                    problem => problem,
                };
                if c.kind == Kind::Server {
                    c.refresh().await;
                }
                result
            }
        }
    }

    /// Looks whether it is true: an engine can say OK without having done it. For a whole group, or for
    /// one container by its name or id.
    async fn confirm(&self, conn: &str, group: &str, one: &str, action: &str) -> Result<()> {
        let mut wrong = Vec::new();
        // A program that gives up does so within a moment, so "started" means: still there a second later.
        let waits: &[u64] = if action == "stop" { &[0, 400, 800, 1500] } else { &[1000, 1000, 1500] };
        for wait in waits {
            pause(*wait).await;
            let (ok, why, mut items) = if conn == "podman" {
                let l = self.podman.list().await;
                (l.ok, l.error, l.items)
            } else {
                let l = self.connections.get(conn)?.docker.list().await;
                (l.ok, l.status.reason, l.items)
            };
            if !ok {
                wrong = vec![format!("The engine stopped answering, so it is not known whether this worked. {}", why.trim_end_matches('.'))];
                continue;
            }
            items.retain(|i| if group.is_empty() { i.id == one || i.name == one } else { i.group == group });
            wrong = undone(&items, action);
            if wrong.is_empty() {
                return Ok(());
            }
        }
        Err(Error::with(502, format!("{}.", wrong.join(".\n"))))
    }

    async fn logs(&self, r: &Request) -> Result<String> {
        let tail = r.q("tail").parse::<u32>().ok().filter(|t| *t > 0).unwrap_or(300).clamp(10, 5000);
        let times = r.q("times") == "1";
        match r.q("conn") {
            "k8s" => self.kube.logs(&reference(|k| r.q(k).to_string()), tail, times).await,
            "podman" => Ok(self.podman.logs(podman_name(r.q("name"))?, tail, times).await),
            conn => self.connections.get(conn)?.docker.logs(container(r.q("id"))?, tail, times).await,
        }
    }

    async fn stacks(&self) -> Vec<Stack> {
        let mut items = self.local().await.2;
        items.extend(self.connections.snapshot().into_iter().flat_map(|s| s.listing.items));
        self.compose.list(&items)
    }

    async fn stack(&self, name: &str, conn: &str) -> Result<Stack> {
        let found = self.stacks().await.into_iter().find(|s| s.name == name && s.conn == conn);
        found.ok_or_else(|| Error::with(404, "That compose project no longer exists"))
    }

    fn job<F>(&self, title: String, c: &Arc<Conn>, kind: &'static str, work: impl FnOnce(crate::jobs::Task) -> F) -> Value
    where
        F: std::future::Future<Output = Result<()>> + Send + 'static,
    {
        json!({ "job": self.jobs.start(&title, &c.conn, kind, &c.name, work) })
    }

    // -- Routes ----------------------------------------------------------------------------------

    /// `route` is "METHOD /path". None: there is no such address.
    pub async fn handle(&self, route: &str, r: &mut Request) -> Result<Option<Value>> {
        // These work before signing in.
        match route {
            "GET /api/session" => {
                return Ok(Some(json!({
                    "app": "wharfkey", "pid": std::process::id(), "version": env!("CARGO_PKG_VERSION"),
                    "signIn": self.auth.required(), "signedIn": self.auth.allows(&r.token, &r.key), "setupDone": self.store.settings().setup_done,
                })));
            }
            "POST /api/session" => {
                r.session = Some(self.auth.sign_in(&r.body).await?);
                return Ok(Some(done(())));
            }
            _ => {}
        }
        if !self.auth.allows(&r.token, &r.key) {
            return Err(Error::with(401, "Please sign in"));
        }
        let passwords = self.store.settings().passwords;
        let conn = |r: &Request| self.connections.get(r.b("conn"));
        let q_conn = |r: &Request| self.connections.get(r.q("conn"));

        Ok(Some(match route {
            "DELETE /api/session" => {
                self.auth.sign_out(&r.token);
                r.session = Some(Session::default());
                done(())
            }
            "POST /api/setup" => {
                if self.store.settings().setup_done {
                    return Err(Error::bad("Setup is already done. Change these choices in Settings."));
                }
                self.store.set_passwords(&r.body["passwords"])?;
                if !text(&r.body, "login/user").is_empty() {
                    r.session = Some(self.auth.change(&json!({ "user": r.body["login"]["user"], "password": r.body["login"]["password"] })).await?);
                }
                done(self.store.change_settings(|s| s.setup_done = true)?)
            }
            "PUT /api/settings/passwords" => done(self.store.set_passwords(&r.body["mode"])?),
            "PUT /api/settings/login" => {
                r.session = Some(self.auth.change(&r.body).await?);
                done(())
            }
            "PUT /api/settings/startup" => done(self.shortcuts.set_startup(r.body["on"] == true).await?),
            "PUT /api/settings/kube" => {
                self.store.set_kube(&r.body)?;
                self.kube.refresh().await;
                done(())
            }

            "GET /api/state" => self.state().await?,
            "GET /api/stats" => self.load().await,
            "POST /api/action" => done(self.act(&r.body).await?),
            "GET /api/logs" => json!({ "text": self.logs(r).await? }),
            "GET /api/reach" => {
                if !self.may_ask(r.q("url")) {
                    return Err(Error::bad("Only addresses on this PC and your servers can be checked"));
                }
                json!({ "up": net::answers(r.q("url")).await })
            }
            "GET /api/port" => {
                let port = r.q("port").trim().parse::<u16>().ok().filter(|p| *p > 0).ok_or_else(|| Error::bad("Enter a port between 1 and 65535"))?;
                let mut claims: HashMap<u32, Vec<String>> = HashMap::from([(self.port.into(), vec!["Wharfkey".to_string()])]);
                for item in self.local().await.2 {
                    for p in &item.published {
                        claims.entry(p.host_port).or_default().push(item.name.clone());
                    }
                }
                net::check_port(port, &claims).await
            }
            "GET /api/listeners" => json!({ "listeners": self.listeners.list(self.port, r.q("force") == "1").await? }),
            "PUT /api/pins" => done(self.store.set_pin(r.b("key"), r.body["on"] == true)?),
            "PUT /api/autostart" => done(self.store.set_autostart(&r.body)?),
            "GET /api/backup" => self.store.backup(),
            "POST /api/backup" => self.store.restore(&r.body)?,

            "POST /api/machine/start" => done(self.podman.machine_action("start").await?),
            "POST /api/machine/stop" => done(self.podman.machine_action("stop").await?),
            "POST /api/machine/restart" => done(self.podman.machine_action("restart").await?),
            "POST /api/k8s/forward" => {
                let port = r.body["port"].as_u64().unwrap_or(0) as u32;
                self.kube.forward_start(r.b("context"), r.b("namespace"), r.b("service"), port).await?
            }
            "POST /api/k8s/forward/stop" => {
                self.kube.forward_stop(r.b("key"));
                done(())
            }

            "PUT /api/vault/app" => done(self.store.set_app(&r.body)?),
            "DELETE /api/vault/app" => done(self.store.delete_app(r.b("key"))?),
            "POST /api/vault/custom" => done(self.store.add_link(&r.body).map(|_| ())?),
            "PUT /api/vault/custom" => done(self.store.update_link(&r.body)?),
            "DELETE /api/vault/custom" => done(self.store.delete_link(r.b("id"))?),

            "GET /api/machines/invite" => self.invites.status(),
            "POST /api/machines/invite" => self.invites.create().await?,
            "DELETE /api/machines/invite" => {
                self.invites.close();
                done(())
            }
            "POST /api/machines/claim" => self.invites.claim(r.b("address")).await?,
            "POST /api/servers" => self.connections.add(&r.body).await?,
            "POST /api/servers/test" => self.connections.test(&r.body).await?,
            "DELETE /api/servers" => done(self.connections.remove(r.b("conn"))?),

            "GET /api/images" => q_conn(r)?.manage.images().await?,
            "GET /api/images/search" => q_conn(r)?.manage.search(r.q("term")).await?,
            "GET /api/images/details" => {
                let mut d = q_conn(r)?.manage.image_details(r.q("ref")).await?;
                if let (Passwords::Never, Some(env)) = (passwords, d["env"].as_array_mut()) {
                    env.retain(|e| !names_a_secret(e.as_str().unwrap_or_default()));
                }
                d
            }
            "POST /api/images/pull" => {
                let (c, image) = (conn(r)?, r.b("image").to_string());
                let m = c.clone();
                self.job(format!("Pull {image}"), &c, "images", |task| async move { m.manage.pull(&image, &task).await })
            }
            "POST /api/images/remove" => done(conn(r)?.manage.remove_image(r.b("ref")).await?),
            "POST /api/images/tag" => done(conn(r)?.manage.tag(r.b("ref"), r.b("target")).await?),
            "POST /api/images/prune" => conn(r)?.manage.prune_images(r.body["all"] == true).await?,
            "POST /api/images/store" => {
                let (c, image) = (conn(r)?, r.b("ref").to_string());
                let (m, file) = (c.clone(), self.archives.path_for(&image)?);
                self.job(format!("Store {image}"), &c, "archives", |task| async move { m.manage.save(&image, &file, &task).await })
            }
            "GET /api/archives" => self.archives.list(),
            "POST /api/archives/load" => {
                let (c, name) = (conn(r)?, r.b("name").to_string());
                let (m, file) = (c.clone(), self.archives.find(&name)?);
                self.job(format!("Load {name}"), &c, "images", |task| async move { m.manage.load(&file, &task).await })
            }
            "POST /api/archives/remove" => done(std::fs::remove_file(self.archives.find(r.b("name"))?)?),

            "GET /api/disk" => q_conn(r)?.manage.disk().await?,
            "POST /api/disk/clean" => {
                let c = conn(r)?;
                let m = c.clone();
                self.job("Clean up the build cache".into(), &c, "disk", |task| async move { m.manage.prune_cache(&task).await })
            }

            "GET /api/volumes" => q_conn(r)?.manage.volumes().await?,
            "POST /api/volumes/create" => done(conn(r)?.manage.create_volume(r.b("name")).await?),
            "POST /api/volumes/remove" => done(conn(r)?.manage.remove_volume(r.b("name")).await?),
            "GET /api/networks" => q_conn(r)?.manage.networks().await?,
            "POST /api/networks/create" => done(conn(r)?.manage.create_network(r.b("name")).await?),
            "POST /api/networks/remove" => done(conn(r)?.manage.remove_network(r.b("name")).await?),

            "POST /api/containers/run" => {
                let (c, form) = (conn(r)?, r.body.clone());
                c.manage.check_form(&form)?; // a typing mistake is reported in the form, not in the activity list
                let m = c.clone();
                let title = format!("Run {}", if r.b("name").is_empty() { r.b("image") } else { r.b("name") });
                self.job(title, &c, "containers", |task| async move { m.manage.run(&form, &task).await })
            }
            "POST /api/containers/remove" => {
                let c = conn(r)?;
                c.manage.remove_container(container(r.b("id"))?, r.body["volumes"] == true).await?;
                if c.kind == Kind::Server {
                    c.refresh().await;
                }
                done(())
            }
            "POST /api/containers/exec" => conn(r)?.manage.exec(container(r.b("id"))?, r.b("command")).await?,
            "GET /api/containers/inspect" => {
                let mut info = q_conn(r)?.manage.inspect(container(r.q("id"))?).await?;
                if let (true, Some(env)) = (passwords != Passwords::Show, info["Config"]["Env"].as_array_mut()) {
                    for e in env.iter_mut().filter(|e| names_a_secret(e.as_str().unwrap_or_default())) {
                        *e = json!(format!("{}=(hidden)", e.as_str().unwrap_or_default().split('=').next().unwrap_or_default()));
                    }
                }
                info
            }

            "GET /api/stacks" => json!({ "stacks": self.stacks().await }),
            "GET /api/stacks/file" => {
                let (yaml, env) = self.compose.read(&self.stack(r.q("name"), r.q("conn")).await?);
                if passwords == Passwords::Never && !env.is_empty() {
                    json!({ "yaml": yaml, "env": "", "envHidden": true })
                } else {
                    json!({ "yaml": yaml, "env": env })
                }
            }
            "POST /api/stacks/save" => {
                conn(r)?;
                done(self.compose.save(&r.body)?)
            }
            "POST /api/stacks/act" => {
                let (c, stack, action) = (conn(r)?, self.stack(r.b("name"), r.b("conn")).await?, r.b("action").to_string());
                Compose::check(&stack, &action)?;
                let verb = match action.as_str() {
                    "up" => "Start",
                    "update" => "Update",
                    _ => "Remove",
                };
                let (compose, on) = (self.compose.clone(), c.clone());
                self.job(format!("{verb} {}", stack.name), &c, "stacks", |task| async move { compose.act(stack, action, on, task).await })
            }
            "POST /api/stacks/forget" => done(self.compose.forget(r.b("name"))?),

            "GET /api/jobs" => {
                let found = self.jobs.read(r.q("id"), r.q("from").parse().unwrap_or(0));
                found.ok_or_else(|| Error::with(404, "That task is no longer in the list"))?
            }
            "POST /api/jobs/cancel" => json!({ "ok": self.jobs.cancel(r.b("id")) }),
            _ => return Ok(None),
        }))
    }
}

fn podman_name(name: &str) -> Result<&str> {
    static NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,200}$").unwrap());
    if NAME.is_match(name) { Ok(name) } else { Err(Error::bad("unknown container")) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secrets_are_recognised_and_passwords_taken_out() {
        assert_eq!(without_password("postgresql://shop:p%40ss@localhost:5432/shop"), "postgresql://shop@localhost:5432/shop");
        assert_eq!(without_password("redis://localhost:6379"), "redis://localhost:6379");
        for s in ["ADMIN_PASSWORD=x", "api_key=x", "DATABASE_URL=postgres://a:b@c"] {
            assert!(names_a_secret(s), "{s}");
        }
        assert!(!names_a_secret("LANG=en"));
        assert!(container("../etc").is_err() && container(&"a".repeat(64)).is_ok() && podman_name("-x").is_err());
    }
}
