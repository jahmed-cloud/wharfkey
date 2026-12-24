//! Starts Podman and the chosen apps when you sign in to Windows. Only runs when the server was
//! started by the startup shortcut, so restarting Wharfkey by hand never brings back an app you
//! stopped on purpose.

use std::sync::{Arc, Mutex};

use futures_util::future::BoxFuture;
use serde::Serialize;

use crate::podman::Podman;
use crate::store::Autostart;
use crate::util::{now_ms, pause, Item, Result};

/// What this needs from an engine.
pub trait Engine: Send + Sync {
    fn items(&self) -> BoxFuture<'_, Vec<Item>>;
    fn start_group<'a>(&'a self, members: &'a [Item]) -> BoxFuture<'a, Result<()>>;
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Line {
    pub ok: bool,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub ran_at: i64,
    pub running: bool,
    pub lines: Vec<Line>,
}

#[derive(Default, Clone)]
pub struct SignIn(Arc<Mutex<Report>>);

impl SignIn {
    pub fn report(&self) -> Report {
        self.0.lock().unwrap().clone()
    }
    fn note(&self, ok: bool, text: String) {
        self.0.lock().unwrap().lines.push(Line { ok, text });
    }

    pub async fn run(&self, choices: Autostart, podman: &Podman, docker: &dyn Engine) {
        if !choices.podman && choices.apps.is_empty() {
            return;
        }
        *self.0.lock().unwrap() = Report { ran_at: now_ms(), running: true, lines: vec![] };
        let wants_podman = choices.podman || choices.apps.iter().any(|k| !k.starts_with("docker:"));
        if wants_podman && podman.machine_state().await.state == "stopped" {
            match podman.machine_action("start").await {
                Ok(()) => self.note(true, "Started Podman".into()),
                Err(e) => self.note(false, format!("Podman did not start: {}", e.message)),
            }
        }
        self.start_apps(choices.apps, podman, docker, 60, 5000).await;
        self.0.lock().unwrap().running = false;
    }

    /// Looks for the apps up to `rounds` times, because an engine may need minutes after signing in.
    async fn start_apps(&self, apps: Vec<String>, podman: &dyn Engine, docker: &dyn Engine, rounds: u32, wait_ms: u64) {
        let mut left: Vec<(String, u32)> = apps.into_iter().map(|key| (key, 0)).collect(); // and failed tries
        for round in 0..=rounds {
            if left.is_empty() {
                return;
            }
            if round > 0 {
                pause(wait_ms).await;
            }
            let (p, d) = tokio::join!(podman.items(), docker.items());
            let mut waiting = Vec::new();
            for (key, tries) in left {
                let from = |items: &[Item]| items.iter().filter(|i| i.group == key).cloned().collect::<Vec<Item>>();
                let (engine, members) = match from(&p) {
                    m if !m.is_empty() => (podman, m),
                    _ => (docker, from(&d)),
                };
                let Some(name) = members.first().map(|m| m.group_label.clone()) else {
                    waiting.push((key, tries));
                    continue;
                };
                if members.iter().any(|m| m.state == "running") {
                    self.note(true, format!("{name} was already running"));
                    continue;
                }
                match engine.start_group(&members).await {
                    Ok(()) => self.note(true, format!("Started {name}")),
                    Err(e) if tries >= 2 => self.note(false, format!("{name} did not start: {}", e.message)),
                    Err(_) => waiting.push((key, tries + 1)),
                }
            }
            left = waiting;
        }
        for (key, _) in left {
            self.note(false, format!("{} was not found", key.trim_start_matches("docker:")));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::util::Error;

    struct Fake(Vec<(&'static str, &'static str)>, Mutex<Vec<String>>);
    impl Engine for Fake {
        fn items(&self) -> BoxFuture<'_, Vec<Item>> {
            let items = self.0.iter().map(|(g, s)| Item { group: g.to_string(), group_label: g.to_string(), state: s.to_string(), ..Item::default() }).collect();
            Box::pin(async move { items })
        }
        fn start_group<'a>(&'a self, members: &'a [Item]) -> BoxFuture<'a, Result<()>> {
            self.1.lock().unwrap().push(members[0].group.clone());
            let result = if members[0].group == "broken" { Err(Error::new("port in use")) } else { Ok(()) };
            Box::pin(async move { result })
        }
    }

    #[tokio::test]
    async fn only_chosen_and_stopped_apps_are_started() {
        let podman = Fake(vec![("shop", "exited"), ("blog", "running"), ("other", "exited"), ("broken", "exited")], Mutex::default());
        let docker = Fake(vec![], Mutex::default());
        let signin = SignIn::default();
        signin.start_apps(["shop", "blog", "broken", "gone"].map(String::from).into(), &podman, &docker, 4, 1).await;
        assert_eq!(*podman.1.lock().unwrap(), ["shop", "broken", "broken", "broken"]);
        let lines: Vec<_> = signin.report().lines.into_iter().map(|l| (l.ok, l.text)).collect();
        let want = [(true, "Started shop"), (true, "blog was already running"), (false, "broken did not start: port in use"), (false, "gone was not found")];
        assert_eq!(lines, want.map(|(ok, t)| (ok, t.to_string())));
    }
}
