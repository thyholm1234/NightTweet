//! `BatchScheduler`: the sessions of one (model, provider) and the queue in front of them.
//!
//! Jobs send requests of up to `batch` windows on a bounded channel. Each session has a worker thread that takes the
//! first waiting request, then keeps taking requests (from any job) until it has `batch` windows or 20 ms have passed,
//! runs them as one inference call and sends every job its part. A GPU thereby stays full even with several small
//! files. Inference is blocking, so the workers are plain threads (ADR-010).

use crate::error::{Error, Result};
use crate::model::{BatchOutput, Model};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, SyncSender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const GATHER: Duration = Duration::from_millis(20);

struct Request {
    input: Vec<f32>,
    n: usize,
    reply: SyncSender<Result<BatchOutput>>,
}

/// A request in flight; `wait` blocks for its result.
pub struct Pending(Receiver<Result<BatchOutput>>);

impl Pending {
    pub fn wait(self) -> Result<BatchOutput> {
        self.0
            .recv()
            .unwrap_or_else(|_| Err(Error::Inference("modelmotoren stoppede".into())))
    }
}

pub struct BatchScheduler {
    tx: SyncSender<Request>,
    pub provider: String,
    pub batch: usize,
    pub sessions: usize,
    pub window: usize,
    pub classes: usize,
}

impl BatchScheduler {
    /// Starts one worker per model. `pad` pads every call to exactly `batch` windows (fixed-shape providers).
    pub fn start(models: Vec<Model>, provider: String, batch: usize, pad: bool) -> Result<BatchScheduler> {
        let first = models
            .first()
            .ok_or_else(|| Error::Inference("ingen sessioner".into()))?;
        let window = if first.entry.kind == "geo" {
            3
        } else {
            first.entry.window_samples
        };
        let classes = first.entry.classes;
        let sessions = models.len();
        let (tx, rx) = mpsc::sync_channel::<Request>(4 * sessions);
        let rx = Arc::new(Mutex::new(rx));
        for (i, model) in models.into_iter().enumerate() {
            let rx = Arc::clone(&rx);
            std::thread::Builder::new()
                .name(format!("nattraek-infer-{i}"))
                .spawn(move || worker(model, rx, batch, window, pad))
                .map_err(|e| Error::Inference(e.to_string()))?;
        }
        Ok(BatchScheduler {
            tx,
            provider,
            batch,
            sessions,
            window,
            classes,
        })
    }

    /// Queues `n` windows (`input.len() == n * window`, `n ≤ batch`). Blocks while the queue is full.
    pub fn submit(&self, input: Vec<f32>, n: usize) -> Result<Pending> {
        let (reply, rx) = mpsc::sync_channel(1);
        self.tx
            .send(Request { input, n, reply })
            .map_err(|_| Error::Inference("modelmotoren stoppede".into()))?;
        Ok(Pending(rx))
    }

    pub fn run(&self, input: Vec<f32>, n: usize) -> Result<BatchOutput> {
        self.submit(input, n)?.wait()
    }
}

fn worker(mut model: Model, rx: Arc<Mutex<Receiver<Request>>>, batch: usize, window: usize, pad: bool) {
    let mut buf: Vec<f32> = Vec::with_capacity(batch * window);
    let mut carry: Option<Request> = None;
    loop {
        let mut reqs: Vec<Request> = Vec::new();
        {
            let Ok(rx) = rx.lock() else { return };
            let first = match carry.take() {
                Some(r) => r,
                None => match rx.recv() {
                    Ok(r) => r,
                    Err(_) => return,
                },
            };
            let mut total = first.n;
            reqs.push(first);
            let until = Instant::now() + GATHER;
            while total < batch {
                let left = until.saturating_duration_since(Instant::now());
                match rx.recv_timeout(left) {
                    Ok(r) if total + r.n <= batch => {
                        total += r.n;
                        reqs.push(r);
                    }
                    Ok(r) => {
                        // does not fit: first in the next call
                        carry = Some(r);
                        break;
                    }
                    Err(RecvTimeoutError::Timeout | RecvTimeoutError::Disconnected) => break,
                }
            }
        }
        run_and_reply(&mut model, &mut buf, reqs, window, batch, pad);
    }
}

fn run_and_reply(model: &mut Model, buf: &mut Vec<f32>, reqs: Vec<Request>, window: usize, batch: usize, pad: bool) {
    if reqs.is_empty() {
        return;
    }
    let n: usize = reqs.iter().map(|r| r.n).sum();
    buf.clear();
    for r in &reqs {
        buf.extend_from_slice(&r.input);
    }
    let rows = if pad && n < batch { batch } else { n };
    buf.resize(rows * window, 0.0);
    let res = match model.run(buf, rows) {
        Ok(out) => Ok(out),
        // e.g. out of GPU memory: once more in two halves
        Err(e) if rows > 1 && !pad => {
            tracing::warn!("inference of {rows} windows failed ({e}); retrying in halves");
            let h = rows / 2;
            let (a, b) = buf.split_at(h * window);
            match (model.run(a, h), model.run(b, rows - h)) {
                (Ok(x), Ok(y)) => Ok(concat(x, y)),
                (Err(e), _) | (_, Err(e)) => Err(e),
            }
        }
        Err(e) => Err(e),
    };
    match res {
        Ok(out) => {
            let mut off = 0;
            for r in reqs {
                let part = BatchOutput {
                    n: r.n,
                    classes: out.classes,
                    scores: out.scores[off * out.classes..(off + r.n) * out.classes].to_vec(),
                    dim: out.dim,
                    embeddings: if out.dim > 0 {
                        out.embeddings[off * out.dim..(off + r.n) * out.dim].to_vec()
                    } else {
                        Vec::new()
                    },
                };
                off += r.n;
                let _ = r.reply.send(Ok(part));
            }
        }
        Err(e) => {
            let msg = e.to_string();
            for r in reqs {
                let _ = r.reply.send(Err(Error::Inference(msg.clone())));
            }
        }
    }
}

fn concat(mut a: BatchOutput, b: BatchOutput) -> BatchOutput {
    a.n += b.n;
    a.scores.extend(b.scores);
    a.embeddings.extend(b.embeddings);
    a
}
