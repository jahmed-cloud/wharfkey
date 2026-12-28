//! Images, volumes, networks and new containers on one engine, through the Docker Engine API.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use http_body_util::BodyExt;
use hyper::body::Incoming;
use regex_lite::Regex;
use serde_json::{json, Map, Value};
use tokio::io::AsyncWriteExt;

use crate::client::{Client, FileBody};
use crate::docker::{demux, short_name};
use crate::jobs::Task;
use crate::util::{enc, keys, list, parse_time, pause, text, Error, Result};

fn matches(pattern: &str, value: &str) -> bool {
    Regex::new(pattern).unwrap().is_match(value)
}

fn image_name(value: &str) -> Result<String> {
    let value = value.trim();
    if matches(r"^[A-Za-z0-9][A-Za-z0-9._\-/:@]{0,298}$", value) {
        return Ok(value.to_string());
    }
    Err(Error::bad("That is not a valid image name. Examples: nginx, postgres:17, ghcr.io/owner/app:latest"))
}

fn named<'a>(value: &'a str, message: &str) -> Result<&'a str> {
    if matches(r"^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$", value) { Ok(value) } else { Err(Error::bad(message)) }
}

/// "ghcr.io:443/a/b:1.2" -> ("ghcr.io:443/a/b", "1.2")
pub fn split_tag(image: &str) -> (&str, &str) {
    if image.contains('@') {
        return (image, "");
    }
    match image.rfind(':') {
        Some(at) if image.rfind('/').is_none_or(|slash| at > slash) => (&image[..at], &image[at + 1..]),
        _ => (image, "latest"),
    }
}

/// The engine may be cut off from the internet while this PC is not, for example behind a VPN.
fn explain(message: &str) -> String {
    let m = message.to_lowercase();
    if ["name resolution", "no such host", "server misbehaving", "lookup "].iter().any(|w| m.contains(w)) {
        return format!("{message}\n\nThe engine cannot reach the internet: it cannot look up addresses. If this PC can, a VPN or firewall is usually in the way.");
    }
    message.to_string()
}

fn lines(v: &Value) -> Vec<&str> {
    v.as_str().unwrap_or_default().lines().map(str::trim).filter(|l| !l.is_empty() && !l.starts_with('#')).collect()
}

/// `run "two words" x` -> ["run", "two words", "x"]
fn words(text: &str) -> Vec<String> {
    let pattern = Regex::new(r#""((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)"#).unwrap();
    let unescape = Regex::new(r"\\(.)").unwrap();
    pattern.captures_iter(text).map(|c| match (c.get(1), c.get(2)) {
        (Some(double), _) => unescape.replace_all(double.as_str(), "$1").into_owned(),
        (_, Some(single)) => single.as_str().to_string(),
        _ => c[3].to_string(),
    }).collect()
}

/// The form's text fields -> name, and what the engine wants. windows_paths: Podman's machine sees
/// C:\ as /mnt/c.
pub fn container_spec(form: &Value, windows_paths: bool) -> Result<(String, Value)> {
    let image = image_name(form["image"].as_str().unwrap_or_default())?;
    let name = form["name"].as_str().unwrap_or_default().trim().to_string();
    if !name.is_empty() {
        named(&name, "A name may only contain letters, digits, dots, dashes and underscores")?;
    }
    let network = form["network"].as_bool().unwrap_or(false);
    let (mut exposed, mut bindings) = (Map::new(), Map::new());
    let port_line = Regex::new(r"^(?:(\d+):)?(\d+)(?:/(tcp|udp))?$").unwrap();
    for line in lines(&form["ports"]) {
        let wrong = || Error::bad(format!("Port “{line}” should look like 8080:80 (this side : inside)"));
        let c = port_line.captures(line).ok_or_else(wrong)?;
        let number = |i: usize| c.get(i).and_then(|m| m.as_str().parse::<u32>().ok()).filter(|p| (1..=65535).contains(p));
        let inner = number(2).ok_or_else(wrong)?;
        let outer = if c.get(1).is_some() { number(1).ok_or_else(wrong)? } else { inner };
        let inside = format!("{inner}/{}", c.get(3).map_or("tcp", |m| m.as_str()));
        exposed.insert(inside.clone(), json!({}));
        let binding = json!({ "HostIp": if network { "" } else { "127.0.0.1" }, "HostPort": outer.to_string() });
        bindings.entry(inside).or_insert_with(|| json!([])).as_array_mut().expect("it is a list").push(binding);
    }
    let env = lines(&form["env"]);
    for line in &env {
        if !matches(r"^[A-Za-z_][^=\s]*=", line) {
            return Err(Error::bad(format!("Setting “{line}” should look like NAME=value")));
        }
    }
    let volume_line = Regex::new(r"^((?:[A-Za-z]:[\\/])?[^:]+):(/[^:]*)(?::(ro|rw))?$").unwrap();
    let drive = Regex::new(r"^([A-Za-z]):[\\/](.*)$").unwrap();
    let mut binds = Vec::new();
    for line in lines(&form["volumes"]) {
        let c = volume_line.captures(line).ok_or_else(|| Error::bad(format!("Storage “{line}” should look like data:/var/lib/data or C:\\folder:/data")))?;
        let from = match drive.captures(&c[1]).filter(|_| windows_paths) {
            Some(d) => format!("/mnt/{}/{}", d[1].to_lowercase(), d[2].replace('\\', "/")),
            None => c[1].to_string(),
        };
        binds.push(format!("{from}:{}{}", &c[2], c.get(3).map(|m| format!(":{}", m.as_str())).unwrap_or_default()));
    }
    let restart = form["restart"].as_str().filter(|r| ["no", "unless-stopped", "always", "on-failure"].contains(r)).unwrap_or("no");
    let command = words(form["command"].as_str().unwrap_or_default());
    let mut body = json!({
        "Image": image, "Env": env, "ExposedPorts": exposed,
        "HostConfig": { "PortBindings": bindings, "Binds": binds, "RestartPolicy": { "Name": restart } },
    });
    if !command.is_empty() {
        body["Cmd"] = json!(command);
    }
    if let Some(net) = form["networkName"].as_str().filter(|n| !n.is_empty()) {
        body["HostConfig"]["NetworkMode"] = json!(named(net, "That network name is not valid")?);
    }
    Ok((name, body))
}

/// Reads the JSON lines an engine sends while it works. Errors arrive in there too, after a 200 answer.
async fn follow(body: &mut Incoming, task: &Task) -> Result<()> {
    let mut layers: HashMap<String, (f64, f64)> = HashMap::new();
    let mut rest: Vec<u8> = Vec::new();
    let mut failure = String::new();
    let mut handle = |line: &[u8]| {
        let Ok(m) = serde_json::from_slice::<Value>(line) else { return };
        for error in [&m["error"], &m["errorDetail"]["message"]] {
            if let (true, Some(e)) = (failure.is_empty(), error.as_str()) {
                failure = e.to_string();
            }
        }
        let id = m["id"].as_str().filter(|i| !i.is_empty());
        let total = m["progressDetail"]["total"].as_f64().filter(|t| *t > 0.0);
        let said = m["status"].as_str().or(m["stream"].as_str()).unwrap_or_default();
        if let (Some(id), Some(total)) = (id, total) {
            layers.insert(id.into(), (m["progressDetail"]["current"].as_f64().unwrap_or(0.0), total));
            task.progress(layers.values().map(|l| l.0).sum::<f64>() / layers.values().map(|l| l.1).sum::<f64>());
        } else if !said.is_empty() {
            task.log(&id.map_or(said.to_string(), |id| format!("{id}: {said}")));
        }
    };
    while let Some(frame) = body.frame().await {
        let Ok(data) = frame.map_err(|e| Error::with(502, e.to_string()))?.into_data() else { continue };
        rest.extend_from_slice(&data);
        while let Some(end) = rest.iter().position(|b| *b == b'\n') {
            let line: Vec<u8> = rest.drain(..=end).collect();
            handle(&line);
        }
    }
    handle(&rest);
    if failure.is_empty() { Ok(()) } else { Err(Error::new(explain(&failure))) }
}

/// Deletes an unfinished file, also when the task is cancelled.
struct Unfinished(PathBuf);
impl Drop for Unfinished {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

pub struct Manager {
    client: Arc<Client>,
    windows_paths: bool,
    exec_limit: Duration,
}

impl Manager {
    pub fn new(client: Arc<Client>, windows_paths: bool) -> Manager {
        Manager { client, windows_paths, exec_limit: Duration::from_secs(60) }
    }

    async fn containers(&self) -> Result<Vec<Value>> {
        Ok(self.client.json("GET", "/containers/json?all=1", None, 20_000).await?.as_array().cloned().unwrap_or_default())
    }

    pub async fn images(&self) -> Result<Value> {
        let (images, all) = tokio::try_join!(self.client.json("GET", "/images/json", None, 30_000), self.containers())?;
        let mut rows: Vec<(String, i64, Value)> = images.as_array().into_iter().flatten().map(|i| {
            let tags: Vec<&str> = list(i, "RepoTags").iter().filter_map(Value::as_str).filter(|t| !t.contains("<none>")).collect();
            let used: Vec<String> = all.iter().filter(|c| c["ImageID"] == i["Id"]).map(short_name).collect();
            let created = i["Created"].as_i64().unwrap_or(0);
            let row = json!({ "id": i["Id"], "tags": tags, "size": i["Size"], "created": created, "usedBy": used });
            (tags.first().unwrap_or(&"~").to_lowercase(), created, row)
        }).collect();
        rows.sort_by(|a, b| a.0.cmp(&b.0).then(b.1.cmp(&a.1)));
        Ok(json!({ "images": rows.into_iter().map(|r| r.2).collect::<Vec<_>>() }))
    }

    pub async fn pull(&self, name: &str, task: &Task) -> Result<()> {
        let name = image_name(name)?;
        let (repo, tag) = split_tag(&name);
        let (shown, query) = if tag.is_empty() { (repo.to_string(), String::new()) } else { (format!("{repo}:{tag}"), format!("&tag={}", enc(tag))) };
        task.log(&format!("Pulling {shown}"));
        let reply = self.client.stream("POST", &format!("/images/create?fromImage={}{query}", enc(repo)), None, 120_000).await;
        let mut reply = reply.map_err(|e| Error { message: explain(&e.message), ..e })?;
        follow(&mut reply.body, task).await?;
        task.log("Done.");
        Ok(())
    }

    async fn has(&self, image: &str) -> Result<bool> {
        match self.client.get(&format!("/images/{}/json", enc(image))).await {
            Ok(_) => Ok(true),
            Err(e) if e.engine == 404 => Ok(false),
            Err(e) => Err(e),
        }
    }

    pub fn check_form(&self, form: &Value) -> Result<()> {
        container_spec(form, self.windows_paths).map(|_| ())
    }

    pub async fn run(&self, form: &Value, task: &Task) -> Result<()> {
        let (name, body) = container_spec(form, self.windows_paths)?;
        let image = text(&body, "Image");
        if !self.has(&image).await? {
            self.pull(&image, task).await?;
        }
        let query = if name.is_empty() { String::new() } else { format!("?name={}", enc(&name)) };
        let made = self.client.json("POST", &format!("/containers/create{query}"), Some(&body), 60_000).await?;
        let id = text(&made, "Id");
        task.log(&format!("Created {}", if name.is_empty() { id.chars().take(12).collect() } else { name }));
        if let Err(e) = self.client.raw("POST", &format!("/containers/{id}/start"), None, 60_000).await {
            let _ = self.client.raw("DELETE", &format!("/containers/{id}?force=1"), None, 20_000).await; // do not leave half a container behind
            return Err(e);
        }
        task.log("Started.");
        Ok(())
    }

    pub async fn save(&self, image: &str, file: &Path, task: &Task) -> Result<()> {
        let mut reply = self.client.stream("GET", &format!("/images/{}/get", enc(&image_name(image)?)), None, 300_000).await?;
        task.log(&format!("Storing {image}"));
        let mut part = file.as_os_str().to_owned();
        part.push(".part");
        let part = Unfinished(part.into());
        let mut out = tokio::fs::File::create(&part.0).await?;
        while let Some(frame) = reply.body.frame().await {
            if let Ok(data) = frame.map_err(|e| Error::with(502, e.to_string()))?.into_data() {
                out.write_all(&data).await?;
            }
        }
        out.flush().await?;
        drop(out);
        tokio::fs::rename(&part.0, file).await?;
        task.log(&format!("Stored as {}", file.file_name().unwrap_or_default().to_string_lossy()));
        Ok(())
    }

    pub async fn load(&self, path: &Path, task: &Task) -> Result<()> {
        let file = tokio::fs::File::open(path).await?;
        let size = file.metadata().await?.len();
        task.log(&format!("Loading {}", path.file_name().unwrap_or_default().to_string_lossy()));
        let progress = task.clone();
        let body = FileBody { file, size, sent: 0, on_progress: Box::new(move |p| progress.progress(p)) };
        let mut reply = self.client.upload("/images/load", body, 900_000).await?;
        follow(&mut reply.body, task).await?;
        task.log("Done.");
        Ok(())
    }

    /// Runs one command in a container.
    pub async fn exec(&self, id: &str, command: &str) -> Result<Value> {
        if command.trim().is_empty() || command.chars().count() > 5000 {
            return Err(Error::bad("Type a command first"));
        }
        let how = json!({ "AttachStdout": true, "AttachStderr": true, "Cmd": ["sh", "-c", command] });
        let made = text(&self.client.json("POST", &format!("/containers/{id}/exec"), Some(&how), 10_000).await?, "Id");
        let mut reply = self.client.stream("POST", &format!("/exec/{made}/start"), Some(&json!({ "Detach": false, "Tty": false })), 60_000).await?;
        let (mut output, mut ended) = (Vec::new(), false);
        let until = Instant::now() + self.exec_limit;
        // Podman does not close the connection when the command is done, so ask whether it still runs.
        let info = loop {
            read_for(&mut reply.body, &mut output, &mut ended, 150).await;
            let info = self.client.get(&format!("/exec/{made}/json")).await?;
            if info["Running"] != true || Instant::now() > until {
                break info;
            }
        };
        for _ in 0..20 {
            let before = output.len();
            read_for(&mut reply.body, &mut output, &mut ended, 100).await;
            if ended || output.len() == before {
                break;
            }
        }
        let all = demux(&output);
        let skip = all.chars().count().saturating_sub(200_000);
        let shown: String = all.chars().skip(skip).collect();
        if info["Running"] == true {
            let note = format!("{shown}\n(still running after {} seconds; it was left running in the container)", self.exec_limit.as_secs());
            return Ok(json!({ "output": note, "exitCode": 0 }));
        }
        Ok(json!({ "output": shown, "exitCode": info["ExitCode"] }))
    }

    pub async fn volumes(&self) -> Result<Value> {
        let (found, all) = tokio::try_join!(self.client.get("/volumes"), self.containers())?;
        let mut rows: Vec<(bool, String, Value)> = list(&found, "Volumes").iter().map(|v| {
            let name = text(v, "Name");
            let used: Vec<String> = all.iter().filter(|c| list(c, "Mounts").iter().any(|m| m["Type"] == "volume" && m["Name"] == v["Name"])).map(short_name).collect();
            let anonymous = name.len() == 64 && name.chars().all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c));
            let row = json!({ "name": name, "created": parse_time(&text(v, "CreatedAt")).unwrap_or(0), "anonymous": anonymous, "usedBy": used });
            (anonymous, name.to_lowercase(), row)
        }).collect();
        rows.sort_by(|a, b| (a.0, &a.1).cmp(&(b.0, &b.1)));
        Ok(json!({ "volumes": rows.into_iter().map(|r| r.2).collect::<Vec<_>>() }))
    }

    pub async fn networks(&self) -> Result<Value> {
        let (found, all) = tokio::try_join!(self.client.get("/networks"), self.containers())?;
        let mut rows: Vec<(String, Value)> = found.as_array().into_iter().flatten().map(|n| {
            let name = text(n, "Name");
            let used: Vec<String> = all.iter().filter(|c| c["NetworkSettings"]["Networks"].get(&name).is_some()).map(short_name).collect();
            let subnet = n["IPAM"]["Config"][0]["Subnet"].as_str().unwrap_or_default();
            let built_in = ["bridge", "host", "none", "podman"].contains(&name.as_str());
            let row = json!({ "name": name, "driver": n["Driver"], "subnet": subnet, "builtIn": built_in, "usedBy": used });
            (name.to_lowercase(), row)
        }).collect();
        rows.sort_by(|a, b| a.0.cmp(&b.0));
        Ok(json!({ "networks": rows.into_iter().map(|r| r.1).collect::<Vec<_>>() }))
    }

    pub async fn image_details(&self, image: &str) -> Result<Value> {
        let i = self.client.get(&format!("/images/{}/json", enc(&image_name(image)?))).await?;
        let usual = Regex::new(r"^(PATH|HOME|LANG|GOSU_VERSION|.*_VERSION|.*_SHA256|container)=").unwrap();
        let env: Vec<&str> = list(&i, "Config/Env").iter().filter_map(Value::as_str).filter(|e| !usual.is_match(e)).collect();
        Ok(json!({ "ports": keys(&i, "Config/ExposedPorts"), "volumes": keys(&i, "Config/Volumes"), "env": env, "command": list(&i, "Config/Cmd") }))
    }

    pub async fn search(&self, term: &str) -> Result<Value> {
        let term = term.trim();
        if term.is_empty() || term.chars().count() > 100 {
            return Err(Error::bad("Type what to search for"));
        }
        let found = self.client.json("GET", &format!("/images/search?term={}&limit=20", enc(term)), None, 20_000).await;
        let found = found.map_err(|e| Error { message: explain(&e.message), ..e })?;
        let either = |i: &Value, a: &str, b: &str| if i[a].is_null() { i[b].clone() } else { i[a].clone() };
        let rows: Vec<Value> = found.as_array().into_iter().flatten().map(|i| json!({
            "name": either(i, "name", "Name"),
            "about": either(i, "description", "Description").as_str().unwrap_or_default(),
            "stars": either(i, "star_count", "Stars").as_i64().unwrap_or(0),
            "official": match either(i, "is_official", "Official") { Value::Bool(b) => b, Value::String(s) => !s.is_empty(), _ => false },
        })).collect();
        Ok(json!({ "results": rows }))
    }

    pub async fn tag(&self, image: &str, target: &str) -> Result<()> {
        let target = image_name(target)?;
        let (repo, tag) = split_tag(&target);
        self.client.raw("POST", &format!("/images/{}/tag?repo={}&tag={}", enc(&image_name(image)?), enc(repo), enc(tag)), None, 10_000).await.map(|_| ())
    }

    pub async fn remove_image(&self, image: &str) -> Result<()> {
        self.client.raw("DELETE", &format!("/images/{}", enc(&image_name(image)?)), None, 60_000).await.map(|_| ())
    }

    /// Without `all`: only leftovers that have no name any more.
    pub async fn prune_images(&self, all: bool) -> Result<Value> {
        let filters = json!({ "dangling": [(!all).to_string()] }).to_string();
        let r = self.client.json("POST", &format!("/images/prune?filters={}", enc(&filters)), None, 300_000).await?;
        Ok(json!({ "freed": r["SpaceReclaimed"].as_u64().unwrap_or(0) }))
    }

    /// What takes up space on that machine, and how much of it nothing uses.
    pub async fn disk(&self) -> Result<Value> {
        Ok(disk_rows(&self.client.json("GET", "/system/df", None, 120_000).await?))
    }

    pub async fn prune_cache(&self, task: &Task) -> Result<()> {
        task.log("Removing what no build uses at this moment. This can take a few minutes.");
        let r = self.client.json("POST", "/build/prune?all=1", None, 1_800_000).await?;
        task.log(&format!("{:.1} GB freed.", r["SpaceReclaimed"].as_f64().unwrap_or(0.0) / 1_073_741_824.0));
        Ok(())
    }

    pub async fn remove_container(&self, id: &str, volumes: bool) -> Result<()> {
        self.client.raw("DELETE", &format!("/containers/{id}?force=1&v={}", u8::from(volumes)), None, 60_000).await.map(|_| ())
    }

    pub async fn inspect(&self, id: &str) -> Result<Value> {
        self.client.get(&format!("/containers/{id}/json")).await
    }

    pub async fn create_volume(&self, name: &str) -> Result<()> {
        let body = json!({ "Name": named(name, "That volume name is not valid")? });
        self.client.raw("POST", "/volumes/create", Some(&body), 10_000).await.map(|_| ())
    }
    pub async fn remove_volume(&self, name: &str) -> Result<()> {
        self.client.raw("DELETE", &format!("/volumes/{}", enc(named(name, "That volume name is not valid")?)), None, 10_000).await.map(|_| ())
    }
    pub async fn create_network(&self, name: &str) -> Result<()> {
        let body = json!({ "Name": named(name, "That network name is not valid")?, "Driver": "bridge" });
        self.client.raw("POST", "/networks/create", Some(&body), 10_000).await.map(|_| ())
    }
    pub async fn remove_network(&self, name: &str) -> Result<()> {
        self.client.raw("DELETE", &format!("/networks/{}", enc(named(name, "That network name is not valid")?)), None, 10_000).await.map(|_| ())
    }
}

/// Counted the way "docker system df" does it. New engines add it up themselves.
fn disk_rows(df: &Value) -> Value {
    let size = |v: &Value| v.as_f64().unwrap_or(0.0).max(0.0); // -1: not known
    let sum = |rows: &[Value], of: &dyn Fn(&Value) -> f64| rows.iter().map(of).sum::<f64>();
    let row = |key: &str, usage: &str, count: usize, total: f64, free: f64| {
        let known = df[usage]["TotalSize"].is_number().then(|| (size(&df[usage]["TotalSize"]), size(&df[usage]["Reclaimable"])));
        let (total, free) = known.unwrap_or((total, free));
        json!({ "key": key, "count": count, "size": total, "free": free.min(total) })
    };
    let (images, containers, volumes, cache) = (list(df, "Images"), list(df, "Containers"), list(df, "Volumes"), list(df, "BuildCache"));
    let layers = size(&df["LayersSize"]);
    let used = sum(images, &|i| if i["Containers"].as_i64().unwrap_or(0) > 0 { size(&i["Size"]) - size(&i["SharedSize"]) } else { 0.0 });
    let volume = |v: &Value| size(&v["UsageData"]["Size"]);
    let own = |c: &Value| if c["Shared"] == true { 0.0 } else { size(&c["Size"]) };
    json!({ "disk": [
        row("images", "ImageUsage", images.len(), layers, (layers - used).max(0.0)),
        row("cache", "BuildCacheUsage", cache.len(), sum(cache, &own), sum(cache, &|c| if c["InUse"] == true { 0.0 } else { own(c) })),
        row("volumes", "VolumeUsage", volumes.len(), sum(volumes, &volume), sum(volumes, &|v| if v["UsageData"]["RefCount"] == 0 { volume(v) } else { 0.0 })),
        row("containers", "ContainerUsage", containers.len(), sum(containers, &|c| size(&c["SizeRw"])), sum(containers, &|c| if c["State"] == "running" { 0.0 } else { size(&c["SizeRw"]) })),
    ] })
}

/// Collects what arrives within that time.
async fn read_for(body: &mut Incoming, output: &mut Vec<u8>, ended: &mut bool, ms: u64) {
    if *ended {
        return pause(ms).await;
    }
    let reading = async {
        while let Some(Ok(frame)) = body.frame().await {
            if let (Ok(data), true) = (frame.into_data(), output.len() < 5_000_000) {
                output.extend_from_slice(&data);
            }
        }
        *ended = true;
    };
    let _ = tokio::time::timeout(Duration::from_millis(ms), reading).await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::client::Target;
    use crate::store::tests::Temp;
    use std::sync::Mutex;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn the_run_form_becomes_what_the_engine_expects() {
        let form = json!({
            "image": "postgres:17", "name": "db", "ports": "5433:5432\n53/udp", "env": "POSTGRES_PASSWORD=a=b c\n# note\n", "restart": "always",
            "volumes": "data:/var/lib/data\nC:\\My files\\x:/in:ro\n/srv:/srv", "command": "postgres -c \"shared buffers=1\"", "networkName": "shop",
        });
        let (name, body) = container_spec(&form, true).unwrap();
        assert_eq!(name, "db");
        assert_eq!(body["Cmd"], json!(["postgres", "-c", "shared buffers=1"]));
        assert_eq!(body["Env"], json!(["POSTGRES_PASSWORD=a=b c"]));
        assert_eq!(body["HostConfig"], json!({
            "PortBindings": { "5432/tcp": [{ "HostIp": "127.0.0.1", "HostPort": "5433" }], "53/udp": [{ "HostIp": "127.0.0.1", "HostPort": "53" }] },
            "Binds": ["data:/var/lib/data", "/mnt/c/My files/x:/in:ro", "/srv:/srv"], "RestartPolicy": { "Name": "always" }, "NetworkMode": "shop",
        }));
        assert_eq!(container_spec(&json!({ "image": "x", "ports": "80", "network": true }), false).unwrap().1["HostConfig"]["PortBindings"]["80/tcp"][0]["HostIp"], "");
        for wrong in [json!({ "image": "" }), json!({ "image": "x; rm" }), json!({ "image": "x", "name": "-x" }), json!({ "image": "x", "ports": "70000:80" }), json!({ "image": "x", "env": "no value" }), json!({ "image": "x", "volumes": "data" })] {
            assert_eq!(container_spec(&wrong, false).unwrap_err().status, 400, "{wrong}");
        }
    }

    #[test]
    fn space_is_counted_like_docker_does() {
        let mut df = json!({
            "LayersSize": 1000,
            "Images": [{ "Size": 700, "SharedSize": 100, "Containers": 2 }, { "Size": 400, "SharedSize": 100, "Containers": 0 }],
            "Containers": [{ "State": "running", "SizeRw": 5 }, { "State": "exited", "SizeRw": 7 }, { "State": "exited" }],
            "Volumes": [{ "UsageData": { "Size": 30, "RefCount": 1 } }, { "UsageData": { "Size": 20, "RefCount": 0 } }, { "UsageData": { "Size": -1, "RefCount": 0 } }],
            "BuildCache": [{ "Size": 50, "InUse": false, "Shared": false }, { "Size": 60, "InUse": true, "Shared": false }, { "Size": 70, "InUse": false, "Shared": true }],
        });
        let short = |df: &Value| list(&disk_rows(df), "disk").iter().map(|r| (text(r, "key"), r["size"].as_f64().unwrap(), r["free"].as_f64().unwrap())).collect::<Vec<_>>();
        assert_eq!(short(&df), [("images".into(), 1000.0, 400.0), ("cache".into(), 110.0, 50.0), ("volumes".into(), 50.0, 20.0), ("containers".into(), 12.0, 7.0)]);
        df["BuildCacheUsage"] = json!({ "TotalSize": 111, "Reclaimable": 99 });
        assert_eq!(short(&df)[1], ("cache".into(), 111.0, 99.0));
        assert!(short(&Value::Null).iter().all(|r| r.1 == 0.0 && r.2 == 0.0), "an engine that says nothing");
    }

    #[test]
    fn image_names_are_split_at_the_tag_not_at_a_registry_port() {
        assert_eq!(split_tag("nginx"), ("nginx", "latest"));
        assert_eq!(split_tag("reg.lan:5000/a/b"), ("reg.lan:5000/a/b", "latest"));
        assert_eq!(split_tag("reg.lan:5000/a/b:2"), ("reg.lan:5000/a/b", "2"));
        assert_eq!(split_tag("a@sha256:ab"), ("a@sha256:ab", ""));
        assert_eq!(words(r#"a 'b c' "d \"e""#), ["a", "b c", "d \"e"]);
    }

    /// A small engine: answers with what the test says, and remembers what it was asked.
    type Answer = Arc<dyn Fn(&str, usize) -> (u16, Vec<u8>, bool) + Send + Sync>;
    type Seen = Arc<Mutex<Vec<(String, Vec<u8>)>>>;
    async fn engine(answer: Answer) -> (Manager, Seen) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen = Seen::default();
        let log = seen.clone();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let (answer, log) = (answer.clone(), log.clone());
                tokio::spawn(async move {
                    let mut data = Vec::new();
                    let head_end = loop {
                        if let Some(at) = data.windows(4).position(|w| w == b"\r\n\r\n") {
                            break at + 4;
                        }
                        if socket.read_buf(&mut data).await.unwrap_or(0) == 0 {
                            return;
                        }
                    };
                    let head = String::from_utf8_lossy(&data[..head_end]).to_string();
                    let length: usize = head.lines().find_map(|l| l.to_lowercase().strip_prefix("content-length: ").and_then(|v| v.trim().parse().ok())).unwrap_or(0);
                    while data.len() < head_end + length {
                        socket.read_buf(&mut data).await.unwrap();
                    }
                    let call = head.split(' ').take(2).collect::<Vec<_>>().join(" ");
                    let nth = {
                        let mut log = log.lock().unwrap();
                        log.push((call.clone(), data[head_end..].to_vec()));
                        log.iter().filter(|(c, _)| *c == call).count()
                    };
                    let (status, body, ends) = answer(&call, nth);
                    let length = if ends { format!("Content-Length: {}\r\n", body.len()) } else { String::new() };
                    socket.write_all(format!("HTTP/1.1 {status} X\r\n{length}\r\n").as_bytes()).await.unwrap();
                    socket.write_all(&body).await.unwrap();
                    if !ends {
                        pause(30_000).await; // Podman never closes this one
                    }
                });
            }
        });
        (Manager::new(Arc::new(Client::new(Target::Tcp { host: "127.0.0.1".into(), port })), false), seen)
    }
    fn calls(seen: &Mutex<Vec<(String, Vec<u8>)>>) -> Vec<String> {
        seen.lock().unwrap().iter().map(|(c, _)| c.replace(&"c".repeat(64), "ID")).collect()
    }

    #[tokio::test]
    async fn pull_shows_progress_and_finds_errors_inside_an_ok_answer() {
        let (m, seen) = engine(Arc::new(|call, _| {
            let lines = if call.contains("redis&tag=7") {
                r#"{"status":"Pulling","id":"l1"}~{"status":"Downloading","id":"l1","progressDetail":{"current":5,"total":10}}~{"status":"Status: Downloaded"}"#
            } else {
                r#"{"error":"lookup index.docker.io: Temporary failure in name resolution"}"#
            };
            (200, lines.replace('~', "\r\n").into_bytes(), true)
        })).await;
        let task = Task::quiet();
        m.pull("redis:7", &task).await.unwrap();
        assert_eq!(calls(&seen), ["POST /images/create?fromImage=redis&tag=7"]);
        assert_eq!(task.lines(), ["Pulling redis:7", "l1: Pulling", "Status: Downloaded", "Done."]);
        assert!(m.pull("redis", &task).await.unwrap_err().message.contains("cannot reach the internet"));
    }

    #[tokio::test]
    async fn run_pulls_a_missing_image_and_cleans_up_a_container_that_cannot_start() {
        let (m, seen) = engine(Arc::new(|call, _| match call {
            c if c.starts_with("POST /images/create") => (200, br#"{"status":"ok"}"#.to_vec(), true),
            c if c.starts_with("POST /containers/create") => (201, format!(r#"{{"Id":"{}"}}"#, "c".repeat(64)).into_bytes(), true),
            c if c.ends_with("/start") => (500, br#"{"message":"port is already allocated"}"#.to_vec(), true),
            c if c.starts_with("DELETE") => (204, vec![], true),
            _ => (404, br#"{"message":"no such image"}"#.to_vec(), true),
        })).await;
        let e = m.run(&json!({ "image": "nginx", "name": "web", "ports": "80:80" }), &Task::quiet()).await.unwrap_err();
        assert_eq!(e.message, "port is already allocated");
        assert_eq!(calls(&seen), ["GET /images/nginx/json", "POST /images/create?fromImage=nginx&tag=latest", "POST /containers/create?name=web", "POST /containers/ID/start", "DELETE /containers/ID?force=1"]);
    }

    #[tokio::test]
    async fn a_command_ends_even_when_the_connection_stays_open() {
        let (mut m, _) = engine(Arc::new(|call, nth| match call {
            c if c.ends_with("/exec") => (201, br#"{"Id":"e1"}"#.to_vec(), true),
            c if c.ends_with("/start") => (200, b"\x01\0\0\0\0\0\0\x03hi\n".to_vec(), false),
            _ => (200, format!(r#"{{"Running":{},"ExitCode":3}}"#, nth < 3).into_bytes(), true),
        })).await;
        assert_eq!(m.exec("c1", "echo hi; exit 3").await.unwrap(), json!({ "output": "hi\n", "exitCode": 3 }));
        assert!(m.exec("c1", " ").await.is_err());
        m.exec_limit = Duration::ZERO;
        let (mut m, _) = engine(Arc::new(|call, _| match call {
            c if c.ends_with("/exec") => (201, br#"{"Id":"e1"}"#.to_vec(), true),
            c if c.ends_with("/start") => (200, b"\x01\0\0\0\0\0\0\x03hi\n".to_vec(), false),
            _ => (200, br#"{"Running":true}"#.to_vec(), true),
        })).await;
        m.exec_limit = Duration::from_millis(200);
        assert!(m.exec("c1", "sleep 99").await.unwrap()["output"].as_str().unwrap().starts_with("hi\n\n(still running"));
    }

    #[tokio::test]
    async fn an_image_is_stored_and_loaded_back_unchanged() {
        let t = Temp::new();
        let tar = vec![7u8; 300_000];
        let copy = tar.clone();
        let (m, seen) = engine(Arc::new(move |call, _| if call.starts_with("GET") { (200, copy.clone(), true) } else { (200, br#"{"stream":"Loaded image: x"}"#.to_vec(), true) })).await;
        let file = t.0.join("x.tar");
        m.save("docker.io/library/redis:7", &file, &Task::quiet()).await.unwrap();
        assert!(std::fs::read(&file).unwrap() == tar && !t.0.join("x.tar.part").exists());
        m.load(&file, &Task::quiet()).await.unwrap();
        assert!(seen.lock().unwrap()[1].1 == tar);
    }
}
