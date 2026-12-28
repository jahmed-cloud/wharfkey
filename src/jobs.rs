//! Long tasks (pulling, compose, storing images) with their output, so a page can follow along or
//! come back later.

use std::collections::VecDeque;
use std::future::Future;
use std::sync::{Arc, Mutex};

use futures_util::FutureExt;
use serde::Serialize;
use serde_json::{json, Value};
use tokio::sync::Notify;

use crate::util::{now_ms, uuid, Error, Result};

const KEEP: usize = 30;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Job {
    id: String,
    title: String,
    conn: String,
    kind: &'static str,
    place: String,
    status: &'static str,
    started_at: i64,
    ended_at: i64,
    progress: Option<f64>,
    /// Number of the oldest line that is still kept.
    first: usize,
    #[serde(skip)]
    lines: VecDeque<String>,
    #[serde(skip)]
    max_lines: usize,
}

type Shared = Arc<Mutex<Job>>;

/// What a task uses to say how it is going.
#[derive(Clone)]
pub struct Task(Shared);

impl Task {
    pub fn log(&self, text: &str) {
        let mut job = self.0.lock().unwrap();
        for line in text.lines().filter(|l| !l.trim().is_empty()) {
            job.lines.push_back(line.chars().take(2000).collect());
            if job.lines.len() > job.max_lines {
                job.lines.pop_front();
                job.first += 1;
            }
        }
    }
    pub fn progress(&self, value: f64) {
        self.0.lock().unwrap().progress = Some(value.clamp(0.0, 1.0));
    }
    /// A task that is not in the list: whoever made it reads its lines.
    pub fn loose() -> Task {
        Task(Arc::new(Mutex::new(new_job("", "", "", "", 3000))))
    }
    /// The lines since the last time.
    pub fn take_lines(&self) -> Vec<String> {
        self.0.lock().unwrap().lines.drain(..).collect()
    }
    #[cfg(test)]
    pub fn quiet() -> Task {
        Task(Arc::new(Mutex::new(new_job("", "", "", "", 1000))))
    }
    #[cfg(test)]
    pub fn lines(&self) -> Vec<String> {
        self.0.lock().unwrap().lines.iter().cloned().collect()
    }
}

fn new_job(title: &str, conn: &str, kind: &'static str, place: &str, max_lines: usize) -> Job {
    Job { id: uuid(), title: title.into(), conn: conn.into(), kind, place: place.into(), status: "running", started_at: now_ms(), ended_at: 0, progress: None, first: 0, lines: VecDeque::new(), max_lines }
}

fn summary(job: &Job) -> Value {
    let mut v = serde_json::to_value(job).unwrap_or_default();
    v["last"] = json!(job.lines.back().cloned().unwrap_or_default());
    v
}

#[derive(Default)]
pub struct Jobs {
    list: Mutex<Vec<(Shared, Arc<Notify>)>>,
}

impl Jobs {
    /// Runs the work in the background. Cancelling drops it, which ends whatever it had started.
    pub fn start<F, W>(&self, title: &str, conn: &str, kind: &'static str, place: &str, work: W) -> String
    where
        W: FnOnce(Task) -> F,
        F: Future<Output = Result<()>> + Send + 'static,
    {
        self.start_with(new_job(title, conn, kind, place, 3000), work)
    }

    fn start_with<F, W>(&self, job: Job, work: W) -> String
    where
        W: FnOnce(Task) -> F,
        F: Future<Output = Result<()>> + Send + 'static,
    {
        let id = job.id.clone();
        let shared = Arc::new(Mutex::new(job));
        let stop = Arc::new(Notify::new());
        {
            let mut list = self.list.lock().unwrap();
            list.push((shared.clone(), stop.clone()));
            while list.len() > KEEP {
                let Some(old) = list.iter().position(|(j, _)| j.lock().unwrap().status != "running") else { break };
                list.remove(old);
            }
        }
        let task = Task(shared.clone());
        // A mistake in here must end the task, not leave it "working" for ever.
        let work = std::panic::AssertUnwindSafe(work(task.clone())).catch_unwind();
        let work = async move { work.await.unwrap_or_else(|_| Err(Error::new("Something went wrong inside Wharfkey"))) };
        tokio::spawn(async move {
            let status = tokio::select! {
                result = work => match result {
                    Ok(()) => "done",
                    Err(e) => {
                        task.log(&e.message);
                        "failed"
                    }
                },
                _ = stop.notified() => {
                    task.log("Cancelled.");
                    "cancelled"
                }
            };
            let mut job = shared.lock().unwrap();
            job.status = status;
            job.ended_at = now_ms();
            job.progress = None;
        });
        id
    }

    pub fn summaries(&self, max: usize) -> Vec<Value> {
        self.list.lock().unwrap().iter().rev().take(max).map(|(j, _)| summary(&j.lock().unwrap())).collect()
    }

    /// Lines from number `from` on, so a page only fetches what is new.
    pub fn read(&self, id: &str, from: usize) -> Option<Value> {
        let list = self.list.lock().unwrap();
        let job = list.iter().map(|(j, _)| j.lock().unwrap()).find(|j| j.id == id)?;
        let mut v = summary(&job);
        v["from"] = json!(from.max(job.first));
        v["next"] = json!(job.first + job.lines.len());
        v["lines"] = json!(job.lines.iter().skip(from.saturating_sub(job.first)).collect::<Vec<_>>());
        Some(v)
    }

    pub fn cancel(&self, id: &str) -> bool {
        let list = self.list.lock().unwrap();
        let found = list.iter().find(|(j, _)| j.lock().unwrap().id == id);
        if let Some((_, stop)) = found {
            stop.notify_one();
        }
        found.is_some()
    }

    pub fn cancel_all(&self) {
        self.list.lock().unwrap().iter().for_each(|(_, stop)| stop.notify_one());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::util::pause;

    async fn until_ended(jobs: &Jobs, id: &str) -> Value {
        loop {
            let v = jobs.read(id, 0).unwrap();
            if v["status"] != "running" {
                return v;
            }
            pause(10).await;
        }
    }

    #[tokio::test]
    async fn tasks_keep_output_report_failure_and_can_be_cancelled() {
        let jobs = Jobs::default();
        let id = jobs.start_with(new_job("a", "podman", "x", "Podman", 3), |t| async move {
            t.log("1\n2\n\n3\n4");
            Err(Error::new("broke"))
        });
        let v = until_ended(&jobs, &id).await;
        assert_eq!((&v["status"], &v["from"], &v["next"], &v["lines"]), (&json!("failed"), &json!(2), &json!(5), &json!(["3", "4", "broke"])));
        assert_eq!(jobs.read(&id, 4).unwrap()["lines"], json!(["broke"]));
        let id = jobs.start("b", "", "x", "", |_| async {
            pause(60_000).await;
            Ok(())
        });
        assert!(jobs.cancel(&id) && !jobs.cancel("nope"));
        assert_eq!(until_ended(&jobs, &id).await["status"], "cancelled");
        assert!(jobs.read("nope", 0).is_none());
        assert_eq!(jobs.summaries(1)[0]["title"], "b");
        let id = jobs.start("c", "", "x", "", |_| async { panic!("a mistake (this message belongs to the test)") });
        assert_eq!(until_ended(&jobs, &id).await["status"], "failed");
    }
}
