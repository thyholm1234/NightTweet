//! Job event logs (what the WebSocket replays and follows) and the janitor that removes old data.

use crate::AppState;
use nattraek_core::JobEvent;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::watch;

pub struct JobLog {
    pub owner: i64,
    events: Mutex<Vec<JobEvent>>,
    /// (version, latest progress): progress is a snapshot, so only the newest is kept.
    progress: Mutex<(u64, Option<JobEvent>)>,
    done: AtomicBool,
    tx: watch::Sender<u64>,
}

/// What a follower has already been sent.
#[derive(Default, Clone, Copy)]
pub struct Cursor {
    events: usize,
    progress: u64,
}

impl JobLog {
    pub fn new(owner: i64) -> Arc<JobLog> {
        Arc::new(JobLog {
            owner,
            events: Mutex::new(Vec::new()),
            progress: Mutex::new((0, None)),
            done: AtomicBool::new(false),
            tx: watch::channel(0).0,
        })
    }

    pub fn push(&self, ev: JobEvent) {
        if matches!(ev, JobEvent::Progress { .. }) {
            let mut p = self.progress.lock().unwrap_or_else(|p| p.into_inner());
            p.0 += 1;
            p.1 = Some(ev);
        } else {
            let finish = matches!(ev, JobEvent::Finished { .. } | JobEvent::Failed { .. });
            self.events.lock().unwrap_or_else(|p| p.into_inner()).push(ev);
            if finish {
                self.done.store(true, Ordering::SeqCst);
            }
        }
        self.tx.send_modify(|v| *v += 1);
    }

    pub fn is_done(&self) -> bool {
        self.done.load(Ordering::SeqCst)
    }

    pub fn subscribe(&self) -> watch::Receiver<u64> {
        self.tx.subscribe()
    }

    /// Everything a follower with `cur` has not seen: new events in order, then the newest progress if it changed
    /// (before a final event, so `finished` stays last).
    pub fn since(&self, cur: &mut Cursor) -> Vec<JobEvent> {
        let mut out = Vec::new();
        {
            let p = self.progress.lock().unwrap_or_else(|p| p.into_inner());
            if p.0 != cur.progress {
                cur.progress = p.0;
                out.extend(p.1.clone());
            }
        }
        let e = self.events.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(rest) = e.get(cur.events..) {
            out.extend_from_slice(rest);
            cur.events = e.len();
        }
        out
    }

    /// Every detection so far.
    pub fn detections(&self) -> Vec<nattraek_core::Detection> {
        let e = self.events.lock().unwrap_or_else(|p| p.into_inner());
        e.iter()
            .flat_map(|ev| match ev {
                JobEvent::Detections { items } => items.clone(),
                _ => Vec::new(),
            })
            .collect()
    }
}

/// Hourly: expired uploads (files and rows), old jobs and sessions, and finished logs no one follows any more.
pub async fn janitor(state: Arc<AppState>) {
    let mut tick = tokio::time::interval(Duration::from_secs(3600));
    loop {
        tick.tick().await;
        let st = Arc::clone(&state);
        let _ = tokio::task::spawn_blocking(move || {
            let now = crate::db::now();
            if let Ok(paths) = st.db.expire_uploads(now - st.cfg.upload_ttl.as_secs() as i64) {
                for p in paths {
                    let _ = std::fs::remove_file(p);
                }
            }
            let _ = st.db.expire(now - st.cfg.job_ttl.as_secs() as i64);
            if let Ok(mut jobs) = st.jobs.lock() {
                jobs.retain(|_, j| !j.is_done());
            }
        })
        .await;
    }
}
