//! Kubernetes: Deployments and StatefulSets through kubectl, grouped by context and namespace.
//! Only local clusters (kind, k3d, minikube, Docker/Rancher/Podman Desktop, anything on localhost)
//! are read by default. Remote ones stay off until switched on in Settings. "Stop" scales a workload
//! to 0 and remembers the old number of copies in an annotation; "Start" restores it.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::process::Stdio;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use base64::Engine as _;
use futures_util::future::join_all;
use regex_lite::Regex;
use serde::Serialize;
use serde_json::{json, Value};
use tokio::io::AsyncReadExt;
use tokio::sync::Notify;

use crate::store::{Passwords, Store};
use crate::util::{at, clean_err, command, describe_port, detect_logins, first, free_port, list, now_ms, program, refresh_path, text, Env, Error, Exec, Item, Port, Ran, Result};

const ANNOTATION: &str = "portal.local/replicas";

#[derive(Debug, Clone, Serialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ServicePort {
    service: String,
    port: u32,
    container_port: u32,
    name: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct Forward {
    #[serde(flatten)]
    to: ServicePort,
    key: String,
    pub active: Option<Port>,
    error: String,
}

/// What a workload has on top of a container.
#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Workload {
    pub context: String,
    pub namespace: String,
    pub kind: String,
    pub ready: i64,
    pub desired: i64,
    pub saved_replicas: i64,
    pub group_sub: String,
    pub forward_ports: Vec<ServicePort>,
    pub forwards: Vec<Forward>,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct Context {
    name: String,
    server: String,
    local: bool,
    enabled: bool,
    error: String,
}

#[derive(Debug, Clone, Default)]
pub struct Snapshot {
    pub installed: Option<bool>,
    pub version: String,
    pub loading: bool,
    pub current: String,
    pub contexts: Vec<Context>,
    pub items: Vec<Item>,
}

#[derive(Default)]
struct State {
    installed: Option<bool>,
    version: String,
    checked_at: i64,
    contexts: Vec<Context>,
    current: String,
    items: Vec<(Item, Env)>,
    errors: HashMap<String, String>,
    refreshed_at: i64,
}

struct Running {
    port: u16,
    stop: Arc<Notify>,
}

pub struct Kube {
    cmd: String,
    exec: Exec,
    store: Arc<Store>,
    state: Mutex<State>,
    refreshing: tokio::sync::Mutex<()>,
    forwards: Arc<Mutex<HashMap<String, Running>>>,
    forward_errors: Arc<Mutex<HashMap<String, String>>>,
}

/// Which workload the page means.
#[derive(Debug, Clone, Default)]
pub struct Reference {
    pub context: String,
    pub namespace: String,
    pub kind: String,
    pub name: String,
}

fn is_dns_name(name: &str) -> bool {
    static NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$").unwrap());
    NAME.is_match(name)
}

fn is_local_context(name: &str, server: &str) -> bool {
    let host = crate::net::host_of(server).unwrap_or_default();
    let local_host = crate::net::is_local(&host) || host.starts_with("127.") || ["0.0.0.0", "host.docker.internal", "kubernetes.docker.internal", "host.containers.internal"].contains(&host.as_str());
    let name = name.to_lowercase();
    local_host || ["kind-", "k3d-", "minikube", "docker-desktop", "desktop", "rancher-desktop", "orbstack", "colima", "microk8s", "k3s", "podman"].iter().any(|p| name.starts_with(p))
}

fn is_system(namespace: &str) -> bool {
    ["kube-system", "kube-public", "kube-node-lease", "local-path-storage"].contains(&namespace)
}

fn containers(w: &Value) -> &[Value] {
    list(w, "spec/template/spec/containers")
}

/// Namespace -> names of the Secrets its workloads take settings from.
fn secret_names(workloads: &[&Value]) -> BTreeMap<String, BTreeSet<String>> {
    let mut found: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for w in workloads {
        let names = containers(w).iter().flat_map(|c| {
            let whole = list(c, "envFrom").iter().map(|e| text(e, "secretRef/name"));
            whole.chain(list(c, "env").iter().map(|e| text(e, "valueFrom/secretKeyRef/name"))).collect::<Vec<_>>()
        });
        for name in names.filter(|n| is_dns_name(n)) {
            found.entry(text(w, "metadata/namespace")).or_default().insert(name);
        }
    }
    found
}

type Secrets = HashMap<String, Vec<(String, String)>>; // "namespace/name" -> its values

fn workload_env(w: &Value, secrets: &Secrets) -> Env {
    let ns = text(w, "metadata/namespace");
    let of = |name: String| secrets.get(&format!("{ns}/{name}")).map(Vec::as_slice).unwrap_or_default();
    let mut env = Env::default();
    for c in containers(w) {
        for from in list(c, "envFrom") {
            for (k, v) in of(text(from, "secretRef/name")) {
                env.set(&format!("{}{k}", text(from, "prefix")), v);
            }
        }
        for e in list(c, "env") {
            let name = text(e, "name");
            if let Some(value) = e["value"].as_str() {
                env.set(&name, value);
            } else if let Some((_, value)) = of(text(e, "valueFrom/secretKeyRef/name")).iter().find(|(k, _)| *k == text(e, "valueFrom/secretKeyRef/key")) {
                env.set(&name, value);
            }
        }
    }
    env
}

fn selects(service: &Value, labels: &Value) -> bool {
    at(service, "spec/selector").as_object().is_some_and(|s| !s.is_empty() && s.iter().all(|(k, v)| labels.get(k) == Some(v)))
}

fn number(v: &Value) -> u32 {
    v.as_u64().unwrap_or(0) as u32
}

fn container_port(port: &Value, w: &Value) -> u32 {
    let target = &port["targetPort"];
    if let Some(n) = target.as_u64() {
        return n as u32;
    }
    let name = target.as_str().filter(|n| !n.is_empty());
    let named = containers(w).iter().flat_map(|c| list(c, "ports")).find(|p| name.is_some() && p["name"].as_str() == name);
    number(named.map_or(&port["port"], |p| &p["containerPort"]))
}

fn forward_key(context: &str, namespace: &str, service: &str, port: u32) -> String {
    format!("{context}|{namespace}|{service}|{port}")
}

fn workload(context: &str, w: &Value, all: &[Value], secrets: &Secrets) -> (Item, Env) {
    let (namespace, name, kind) = (text(w, "metadata/namespace"), text(w, "metadata/name"), text(w, "kind"));
    let env = workload_env(w, secrets);
    let desired = w["spec"]["replicas"].as_i64().unwrap_or(1);
    let ready = w["status"]["readyReplicas"].as_i64().unwrap_or(0);
    let saved = w["metadata"]["annotations"][ANNOTATION].as_str().and_then(|v| v.parse().ok()).unwrap_or(0);
    let labels = at(w, "spec/template/metadata/labels");
    let of_kind = |kind: &'static str| all.iter().filter(move |o| o["kind"] == kind).filter(|o| o["metadata"]["namespace"].as_str() == Some(&namespace));
    let services: Vec<&Value> = of_kind("Service").filter(|s| selects(s, labels)).collect();

    let (mut published, mut forward_ports) = (Vec::new(), Vec::new());
    for svc in &services {
        let service = text(svc, "metadata/name");
        let kind = text(svc, "spec/type");
        let balancer = &svc["status"]["loadBalancer"]["ingress"][0];
        let host = first(text(balancer, "hostname"), &text(balancer, "ip"));
        for p in list(svc, "spec/ports").iter().filter(|p| p["protocol"].as_str().unwrap_or("TCP") == "TCP") {
            let inner = container_port(p, w);
            if kind == "LoadBalancer" && !host.is_empty() {
                let host = if host == "127.0.0.1" { "localhost" } else { &host };
                published.push(Port { note: Some(format!("LoadBalancer service {service}")), ..describe_port("127.0.0.1", number(&p["port"]), inner, "tcp", &env, host) });
            } else if (kind == "NodePort" || kind == "LoadBalancer") && number(&p["nodePort"]) > 0 {
                let note = format!("NodePort of service {service}: reachable on localhost only if your cluster maps node ports there");
                published.push(Port { note: Some(note), host_port: 0, ..describe_port("127.0.0.1", number(&p["nodePort"]), inner, "tcp", &env, "localhost") });
            }
            forward_ports.push(ServicePort { service: service.clone(), port: number(&p["port"]), container_port: inner, name: text(p, "name") });
        }
    }
    for ingress in of_kind("Ingress") {
        let secure: Vec<&Value> = list(ingress, "spec/tls").iter().flat_map(|t| list(t, "hosts")).collect();
        for rule in list(ingress, "spec/rules") {
            for path in list(rule, "http/paths") {
                let backend = text(path, "backend/service/name");
                if !services.iter().any(|s| s["metadata"]["name"].as_str() == Some(&backend)) {
                    continue;
                }
                let host = first(text(rule, "host"), "localhost");
                let where_ = first(text(path, "path"), "/");
                let scheme = if secure.contains(&&rule["host"]) { "https" } else { "http" };
                published.push(Port {
                    kind: "http".into(),
                    protocol: "tcp".into(),
                    label: format!("{host}{}", if where_ == "/" { "" } else { &where_ }),
                    url: format!("{scheme}://{host}{where_}"),
                    note: Some(format!("Ingress {}", text(ingress, "metadata/name"))),
                    ..Port::default()
                });
            }
        }
    }

    let (logins, other) = detect_logins(&env);
    let state = if desired == 0 { "stopped" } else if ready >= desired { "running" } else { "starting" };
    let item = Item {
        engine: "k8s",
        conn: "k8s".into(),
        place: "Kubernetes".into(),
        id: format!("{context}|{namespace}|{kind}|{name}"),
        service: name.clone(),
        name,
        image: containers(w).iter().map(|c| text(c, "image")).collect::<Vec<_>>().join(", "),
        state: state.into(),
        group: format!("k8s:{context}/{namespace}"),
        group_label: namespace.clone(),
        group_kind: "k8s",
        published,
        logins,
        secrets: other,
        kube: Some(Workload { context: context.into(), namespace: namespace.clone(), kind, ready, desired, saved_replicas: saved, group_sub: context.into(), forward_ports, forwards: vec![] }),
        ..Item::default()
    };
    (item, env)
}

fn args(parts: &[&str]) -> Vec<String> {
    parts.iter().map(|p| p.to_string()).collect()
}

impl Kube {
    pub fn new(store: Arc<Store>) -> Kube {
        let cmd = std::env::var("PORTAL_KUBECTL").ok().filter(|c| !c.is_empty()).unwrap_or_else(|| "kubectl".into());
        Kube { exec: program(&cmd), cmd, store, state: Mutex::default(), refreshing: Default::default(), forwards: Arc::default(), forward_errors: Arc::default() }
    }

    async fn kubectl(&self, parts: &[&str], timeout_ms: u64) -> Ran {
        (self.exec)(args(parts), timeout_ms).await
    }

    async fn check_installed(&self) -> bool {
        {
            let s = self.state.lock().unwrap();
            if let (Some(installed), true) = (s.installed, now_ms() - s.checked_at < 60_000) {
                return installed;
            }
        }
        let ask = ["version", "--client", "-o", "json"];
        let mut r = self.kubectl(&ask, 15_000).await;
        if r.not_found && refresh_path().await {
            r = self.kubectl(&ask, 15_000).await;
        }
        let version: Value = serde_json::from_str(&r.out).unwrap_or_default();
        let mut s = self.state.lock().unwrap();
        s.checked_at = now_ms();
        s.installed = Some(!r.not_found);
        s.version = text(&version, "clientVersion/gitVersion");
        !r.not_found
    }

    async fn load_contexts(&self) -> Vec<Context> {
        let r = self.kubectl(&["config", "view", "-o", "json"], 15_000).await;
        let config: Value = if r.code == 0 { serde_json::from_str(&r.out).unwrap_or_default() } else { Value::Null };
        let chosen = self.store.settings().kube.contexts;
        let contexts: Vec<Context> = list(&config, "contexts").iter().map(|c| {
            let name = text(c, "name");
            let cluster = &c["context"]["cluster"];
            let server = list(&config, "clusters").iter().rfind(|x| x["name"] == *cluster).map(|x| text(x, "cluster/server")).unwrap_or_default();
            let local = is_local_context(&name, &server);
            Context { enabled: chosen.get(&name).copied().unwrap_or(local), local, server, name, error: String::new() }
        }).collect();
        let mut s = self.state.lock().unwrap();
        s.current = text(&config, "current-context");
        s.contexts = contexts.clone();
        contexts
    }

    /// Only the Secrets the workloads point at.
    async fn fetch_secrets(&self, context: &str, names: BTreeMap<String, BTreeSet<String>>) -> Secrets {
        let mut out = Secrets::new();
        for (ns, names) in names {
            let mut call = args(&["--context", context, "-n", &ns, "get", "secret"]);
            call.extend(names);
            call.extend(args(&["-o", "json", "--request-timeout=8s", "--ignore-not-found"]));
            let r = (self.exec)(call, 15_000).await;
            let found: Value = if r.code == 0 { serde_json::from_str(&r.out).unwrap_or_default() } else { Value::Null };
            let single = std::slice::from_ref(&found);
            for s in if found["items"].is_array() { list(&found, "items") } else { single } {
                let decode = |v: &Value| base64::engine::general_purpose::STANDARD.decode(v.as_str().unwrap_or_default()).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default();
                let data = s["data"].as_object().into_iter().flatten().map(|(k, v)| (k.clone(), decode(v))).collect();
                out.insert(format!("{ns}/{}", text(s, "metadata/name")), data);
            }
        }
        out
    }

    async fn fetch_context(&self, context: &str) -> std::result::Result<Vec<(Item, Env)>, String> {
        let r = self.kubectl(&["--context", context, "get", "deployments.apps,statefulsets.apps,services,ingresses.networking.k8s.io", "-A", "-o", "json", "--request-timeout=8s"], 20_000).await;
        if r.code != 0 {
            let said = clean_err(&r.err);
            let last: Vec<&str> = said.lines().rev().take(2).collect();
            return Err(first(last.into_iter().rev().collect::<Vec<_>>().join(" "), "kubectl failed"));
        }
        let found: Value = serde_json::from_str(&r.out).map_err(|_| "Could not read kubectl output".to_string())?;
        let settings = self.store.settings();
        let show_system = settings.kube.show_system_namespaces;
        let all: Vec<Value> = list(&found, "items").iter().filter(|o| show_system || !is_system(&text(o, "metadata/namespace"))).cloned().collect();
        let workloads: Vec<&Value> = all.iter().filter(|o| o["kind"] == "Deployment" || o["kind"] == "StatefulSet").collect();
        // Never shown means that nobody has to ask the cluster for them either.
        let secrets = if settings.passwords == Passwords::Never { Secrets::new() } else { self.fetch_secrets(context, secret_names(&workloads)).await };
        Ok(workloads.into_iter().map(|w| workload(context, w, &all, &secrets)).collect())
    }

    pub async fn refresh(&self) {
        let Ok(_only_one) = self.refreshing.try_lock() else {
            drop(self.refreshing.lock().await); // one is on its way: wait for that
            return;
        };
        if !self.check_installed().await {
            let mut s = self.state.lock().unwrap();
            s.items.clear();
            s.contexts.clear();
            return;
        }
        let enabled: Vec<String> = self.load_contexts().await.into_iter().filter(|c| c.enabled).map(|c| c.name).collect();
        let results = join_all(enabled.iter().map(|c| self.fetch_context(c))).await;
        let mut s = self.state.lock().unwrap();
        s.items.clear();
        s.errors.clear();
        for (context, result) in enabled.into_iter().zip(results) {
            match result {
                Ok(items) => s.items.extend(items),
                Err(e) => {
                    s.errors.insert(context, e);
                }
            }
        }
        s.refreshed_at = now_ms();
    }

    /// What is known now. Asks again in the background, at most every 15 seconds.
    pub fn snapshot(self: &Arc<Self>) -> Snapshot {
        let busy = self.refreshing.try_lock().is_err();
        let s = self.state.lock().unwrap();
        if !busy && now_ms() - s.refreshed_at > 15_000 {
            let me = self.clone();
            tokio::spawn(async move { me.refresh().await });
        }
        let forwards = self.forwards.lock().unwrap();
        let errors = self.forward_errors.lock().unwrap();
        let items = s.items.iter().map(|(item, env)| {
            let mut item = item.clone();
            if let Some(k) = &mut item.kube {
                k.forwards = k.forward_ports.iter().map(|to| {
                    let key = forward_key(&k.context, &k.namespace, &to.service, to.port);
                    let active = forwards.get(&key).map(|f| describe_port("127.0.0.1", f.port.into(), to.container_port, "tcp", env, "localhost"));
                    Forward { to: to.clone(), error: errors.get(&key).cloned().unwrap_or_default(), active, key }
                }).collect();
            }
            item
        }).collect();
        Snapshot {
            installed: s.installed,
            version: s.version.clone(),
            loading: s.installed.is_none() || (s.refreshed_at == 0 && busy),
            current: s.current.clone(),
            contexts: s.contexts.iter().map(|c| Context { error: s.errors.get(&c.name).cloned().unwrap_or_default(), ..c.clone() }).collect(),
            items,
        }
    }

    fn must_be_enabled(&self, context: &str) -> Result<()> {
        if self.state.lock().unwrap().contexts.iter().any(|c| c.name == context && c.enabled) {
            return Ok(());
        }
        Err(Error::bad("That Kubernetes context is not switched on in Sources"))
    }

    fn find(&self, r: &Reference) -> Result<Workload> {
        self.must_be_enabled(&r.context)?;
        if !is_dns_name(&r.namespace) || !is_dns_name(&r.name) || !["Deployment", "StatefulSet"].contains(&r.kind.as_str()) {
            return Err(Error::bad("bad request"));
        }
        let id = format!("{}|{}|{}|{}", r.context, r.namespace, r.kind, r.name);
        let found = self.state.lock().unwrap().items.iter().find(|(i, _)| i.id == id).and_then(|(i, _)| i.kube.clone());
        found.ok_or_else(|| Error::with(404, format!("{} {}/{} not found (refresh and try again)", r.kind, r.namespace, r.name)))
    }

    async fn act_on(&self, r: &Reference, action: &str) -> Result<()> {
        let w = self.find(r)?;
        let resource = format!("{}/{}", r.kind.to_lowercase(), r.name);
        let remember = format!("{ANNOTATION}={}", w.desired);
        let copies = format!("--replicas={}", if w.desired > 0 { w.desired } else { w.saved_replicas.max(1) });
        let steps: Vec<Vec<&str>> = match action {
            "stop" if w.desired > 0 => vec![vec!["annotate", &resource, &remember, "--overwrite"], vec!["scale", &resource, "--replicas=0"]],
            "stop" => vec![vec!["scale", &resource, "--replicas=0"]],
            "start" => vec![vec!["scale", &resource, &copies]],
            "restart" => vec![vec!["rollout", "restart", &resource]],
            _ => return Err(Error::bad("bad action")),
        };
        for step in steps {
            let mut call = vec!["--context", &r.context, "-n", &r.namespace];
            call.extend(&step);
            let ran = self.kubectl(&call, 60_000).await;
            if ran.code != 0 {
                return Err(Error::new(first(clean_err(&ran.err), &format!("{} failed", step[0]))));
            }
        }
        Ok(())
    }

    pub async fn item_action(&self, r: &Reference, action: &str) -> Result<()> {
        self.act_on(r, action).await?;
        self.refresh().await;
        Ok(())
    }

    pub async fn group_action(&self, context: &str, namespace: &str, action: &str) -> Result<()> {
        self.must_be_enabled(context)?;
        let members: Vec<(Reference, i64)> = self.state.lock().unwrap().items.iter().filter_map(|(i, _)| {
            let k = i.kube.as_ref().filter(|k| k.context == context && k.namespace == namespace)?;
            Some((Reference { context: context.into(), namespace: namespace.into(), kind: k.kind.clone(), name: i.name.clone() }, k.desired))
        }).collect();
        if members.is_empty() {
            return Err(Error::bad("Nothing to do in that namespace"));
        }
        let mut errors = Vec::new();
        for (r, desired) in members {
            if (action == "start" && desired > 0) || (action == "stop" && desired == 0) {
                continue;
            }
            if let Err(e) = self.act_on(&r, action).await {
                errors.push(format!("{}: {}", r.name, e.message));
            }
        }
        self.refresh().await;
        if errors.is_empty() { Ok(()) } else { Err(Error::new(errors.join("\n"))) }
    }

    pub async fn logs(&self, r: &Reference, tail: u32, times: bool) -> Result<String> {
        self.find(r)?;
        let (resource, tail) = (format!("{}/{}", r.kind.to_lowercase(), r.name), format!("--tail={tail}"));
        let mut call = vec!["--context", &r.context, "-n", &r.namespace, "logs", &resource, &tail, "--all-containers=true", "--prefix=true", "--request-timeout=15s"];
        if times {
            call.push("--timestamps=true");
        }
        let ran = self.kubectl(&call, 30_000).await;
        Ok(first(first(ran.both, &clean_err(&ran.err)), "(no output)"))
    }

    pub async fn forward_start(&self, context: &str, namespace: &str, service: &str, port: u32) -> Result<Value> {
        self.must_be_enabled(context)?;
        let known = self.state.lock().unwrap().items.iter().filter_map(|(i, _)| i.kube.as_ref()).any(|k| {
            k.context == context && k.namespace == namespace && k.forward_ports.iter().any(|f| f.service == service && f.port == port)
        });
        if !known {
            return Err(Error::bad("Unknown service port (refresh and try again)"));
        }
        let key = forward_key(context, namespace, service, port);
        if let Some(f) = self.forwards.lock().unwrap().get(&key) {
            return Ok(json!({ "localPort": f.port }));
        }
        self.forward_errors.lock().unwrap().remove(&key);
        let local = free_port().await?;
        let call = args(&["--context", context, "-n", namespace, "port-forward", &format!("svc/{service}"), &format!("{local}:{port}"), "--address", "127.0.0.1"]);
        let mut child = command(&self.cmd).args(call).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true).spawn()?;
        let (mut stdout, mut stderr) = (child.stdout.take().expect("piped"), child.stderr.take().expect("piped"));
        let said = Arc::new(Mutex::new(String::new()));
        let words = said.clone();
        tokio::spawn(async move {
            let mut buf = [0u8; 1024];
            while let Ok(n @ 1..) = stderr.read(&mut buf).await {
                words.lock().unwrap().push_str(&String::from_utf8_lossy(&buf[..n]));
            }
        });
        let ready = async {
            let (mut buf, mut seen) = ([0u8; 1024], String::new());
            while let Ok(n @ 1..) = stdout.read(&mut buf).await {
                seen.push_str(&String::from_utf8_lossy(&buf[..n]));
                if seen.contains("Forwarding from") {
                    return true;
                }
            }
            false
        };
        let problem = match tokio::time::timeout(Duration::from_secs(15), ready).await {
            Ok(true) => None,
            Ok(false) => Some("kubectl port-forward stopped"),
            Err(_) => Some("kubectl port-forward did not start in time"),
        };
        if let Some(problem) = problem {
            crate::util::pause(100).await;
            let said = clean_err(&said.lock().unwrap());
            return Err(Error::new(first(said, problem)));
        }
        let stop = Arc::new(Notify::new());
        self.forwards.lock().unwrap().insert(key.clone(), Running { port: local, stop: stop.clone() });
        let (forwards, errors) = (self.forwards.clone(), self.forward_errors.clone());
        tokio::spawn(async move {
            let mut sink = [0u8; 1024]; // it reports every connection; nobody reads that
            tokio::select! {
                _ = stop.notified() => return, // the child ends with this task
                _ = async { while let Ok(1..) = stdout.read(&mut sink).await {} let _ = child.wait().await; } => {}
            }
            forwards.lock().unwrap().remove(&key);
            if let Some(last) = clean_err(&said.lock().unwrap()).lines().last() {
                errors.lock().unwrap().insert(key, last.to_string());
            }
        });
        Ok(json!({ "localPort": local }))
    }

    pub fn forward_stop(&self, key: &str) {
        if let Some(f) = self.forwards.lock().unwrap().remove(key) {
            f.stop.notify_one();
        }
    }

    pub fn stop_all_forwards(&self) {
        self.forwards.lock().unwrap().drain().for_each(|(_, f)| f.stop.notify_one());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::tests::Temp;

    fn fake(calls: Arc<Mutex<Vec<String>>>) -> Exec {
        let b64 = |s: &str| base64::engine::general_purpose::STANDARD.encode(s);
        let deploy = |kind: &str, ns: &str, name: &str, replicas: i64, containers: Value, annotations: Value| json!({
            "kind": kind, "metadata": { "namespace": ns, "name": name, "annotations": annotations }, "status": { "readyReplicas": replicas },
            "spec": { "replicas": replicas, "template": { "metadata": { "labels": { "app": name } }, "spec": { "containers": containers } } },
        });
        let service = |name: &str, kind: &str, ports: Value| json!({ "kind": "Service", "metadata": { "namespace": "shop", "name": name }, "spec": { "type": kind, "selector": { "app": name }, "ports": ports } });
        let objects = json!({ "items": [
            deploy("Deployment", "shop", "web", 2, json!([{ "image": "nginx", "ports": [{ "name": "http", "containerPort": 8080 }], "env": [{ "name": "ADMIN_USER", "value": "boss" }, { "name": "ADMIN_PASSWORD", "valueFrom": { "secretKeyRef": { "name": "web-login", "key": "pw" } } }] }]), Value::Null),
            deploy("StatefulSet", "shop", "db", 0, json!([{ "image": "postgres:16", "envFrom": [{ "secretRef": { "name": "db-login" } }] }]), json!({ "portal.local/replicas": "3" })),
            deploy("Deployment", "kube-system", "coredns", 1, json!([{ "image": "coredns" }]), Value::Null),
            service("web", "NodePort", json!([{ "port": 80, "targetPort": "http", "nodePort": 30080 }])),
            service("db", "ClusterIP", json!([{ "port": 5432 }])),
            { "kind": "Ingress", "metadata": { "namespace": "shop", "name": "web" }, "spec": { "rules": [{ "host": "shop.test", "http": { "paths": [{ "path": "/", "backend": { "service": { "name": "web" } } }] } }] } },
        ] });
        let secrets = json!({ "items": [{ "metadata": { "name": "web-login" }, "data": { "pw": b64("pw1") } }, { "metadata": { "name": "db-login" }, "data": { "POSTGRES_USER": b64("shop"), "POSTGRES_PASSWORD": b64("pw2") } }] });
        let config = json!({ "current-context": "kind-dev",
            "clusters": [{ "name": "l", "cluster": { "server": "https://127.0.0.1:6443" } }, { "name": "r", "cluster": { "server": "https://prod.example.com" } }],
            "contexts": [{ "name": "kind-dev", "context": { "cluster": "l" } }, { "name": "prod", "context": { "cluster": "r" } }] });
        Arc::new(move |args, _| {
            let has = |w: &str| args.iter().any(|a| a == w);
            let out = match args[0].as_str() {
                "version" => json!({ "clientVersion": { "gitVersion": "v1.31.0" } }),
                "config" => config.clone(),
                _ if has("secret") => secrets.clone(),
                _ if has("get") => objects.clone(),
                _ => json!("a line"),
            };
            calls.lock().unwrap().push(args.join(" "));
            Box::pin(async move { Ran { out: out.to_string(), both: out.to_string(), ..Ran::default() } })
        })
    }

    #[tokio::test]
    async fn local_clusters_only_with_addresses_logins_and_remembered_copies() {
        let t = Temp::new();
        let store = Arc::new(Store::open(&t.0).unwrap());
        let calls: Arc<Mutex<Vec<String>>> = Arc::default();
        let mut kube = Kube::new(store.clone());
        kube.exec = fake(calls.clone());
        let kube = Arc::new(kube);
        kube.refresh().await;
        let s = kube.snapshot();
        assert_eq!(s.contexts.iter().map(|c| (c.name.as_str(), c.local, c.enabled)).collect::<Vec<_>>(), [("kind-dev", true, true), ("prod", false, false)]);
        assert!(!calls.lock().unwrap().iter().any(|c| c.contains("--context prod")), "the remote cluster was never contacted");
        assert_eq!(s.items.iter().map(|i| (i.name.as_str(), i.state.as_str())).collect::<Vec<_>>(), [("web", "running"), ("db", "stopped")]);
        assert_eq!(s.items[0].published.iter().map(|p| (p.url.as_str(), p.container_port)).collect::<Vec<_>>(), [("http://localhost:30080", 8080), ("http://shop.test/", 0)]);
        assert_eq!(s.items.iter().map(|i| (i.logins[0].user.as_str(), i.logins[0].password.as_str())).collect::<Vec<_>>(), [("boss", "pw1"), ("shop", "pw2")]);

        calls.lock().unwrap().clear();
        let at = |kind: &str, name: &str| Reference { context: "kind-dev".into(), namespace: "shop".into(), kind: kind.into(), name: name.into() };
        kube.item_action(&at("Deployment", "web"), "stop").await.unwrap();
        kube.item_action(&at("StatefulSet", "db"), "start").await.unwrap();
        let changes: Vec<String> = calls.lock().unwrap().iter().filter(|c| c.contains("scale") || c.contains("annotate")).map(|c| c.replace("--context kind-dev -n shop ", "")).collect();
        assert_eq!(changes, ["annotate deployment/web portal.local/replicas=2 --overwrite", "scale deployment/web --replicas=0", "scale statefulset/db --replicas=3"]);
        assert!(kube.item_action(&Reference { context: "prod".into(), ..at("Deployment", "web") }, "stop").await.unwrap_err().message.contains("not switched on"));
        assert!(kube.item_action(&Reference { namespace: "--all".into(), ..at("Deployment", "web") }, "stop").await.unwrap_err().message.contains("bad request"));
        store.set_kube(&json!({ "showSystemNamespaces": true })).unwrap();
        kube.refresh().await;
        assert_eq!(kube.snapshot().items.len(), 3);

        calls.lock().unwrap().clear();
        store.set_passwords(&json!("never")).unwrap();
        kube.refresh().await;
        assert!(!calls.lock().unwrap().iter().any(|c| c.contains("get secret")), "secrets are not even asked for");
    }
}
