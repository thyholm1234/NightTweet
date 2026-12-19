//! `Engine`: the one object the transports use. It loads ONNX Runtime and the manifest, runs analysis jobs and
//! reports status. It never fails to construct: without ONNX Runtime or models it reports `available: false`.

use crate::audio;
use crate::error::{Error, Result};
use crate::manifest::{Manifest, ModelEntry, OutputKind};
use crate::providers::{self, CPU};
use crate::registry::{Label, ModelRegistry, Opened};
use crate::scheduler::{BatchScheduler, Pending};
use crate::types::*;
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, RwLock};
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

/// Receives a job's events (Tauri `Channel`, WebSocket …). Called from the job's thread.
pub type Sink = Arc<dyn Fn(JobEvent) + Send + Sync>;

pub struct EngineConfig {
    /// Folder with manifest.json and the model files.
    pub model_dir: PathBuf,
    /// Folders searched for the ONNX Runtime library (after `NATTRAEK_ORT_DYLIB`).
    pub runtime_dirs: Vec<PathBuf>,
    /// App cache (TensorRT engines).
    pub cache_dir: Option<PathBuf>,
    /// Folder of the NVIDIA GPU pack (gpu_pack.rs); loaded at start when installed.
    pub gpu_pack_dir: Option<PathBuf>,
    /// Folder of downloaded models (downloads.rs).
    pub download_dir: Option<PathBuf>,
    pub settings: Settings,
}

struct Job {
    token: CancellationToken,
    result: Mutex<JobResult>,
}

pub struct Engine {
    registry: RwLock<Option<Arc<ModelRegistry>>>,
    model_dir: PathBuf,
    download_dir: Option<PathBuf>,
    cache_dir: Option<PathBuf>,
    runtime: std::result::Result<crate::runtime::RuntimeInfo, String>,
    settings: RwLock<Settings>,
    jobs: Mutex<HashMap<String, Arc<Job>>>,
    next_id: AtomicU64,
    slots: Arc<(Mutex<usize>, Condvar)>,
    max_parallel: usize,
}

const BLOCK: usize = 1 << 16;
const PROGRESS_EVERY: Duration = Duration::from_millis(100);
const DETECTIONS_EVERY: Duration = Duration::from_millis(200);
/// Finished jobs kept for `result`.
const KEEP_JOBS: usize = 64;

impl Engine {
    pub fn new(cfg: EngineConfig) -> Engine {
        let runtime = crate::runtime::init(&cfg.runtime_dirs).map_err(|e| e.to_string());
        if let Some(dir) = cfg
            .gpu_pack_dir
            .as_deref()
            .filter(|_| runtime.is_ok() && providers::has_cuda())
        {
            if let Err(e) = crate::gpu_pack::preload(dir) {
                tracing::warn!("{e}");
            }
        }
        let registry = build_registry(&cfg.model_dir, cfg.download_dir.as_deref(), cfg.cache_dir.clone());
        let max_parallel = providers::physical_cores().saturating_sub(1).clamp(1, 8);
        Engine {
            registry: RwLock::new(registry),
            model_dir: cfg.model_dir,
            download_dir: cfg.download_dir,
            cache_dir: cfg.cache_dir,
            runtime,
            settings: RwLock::new(cfg.settings),
            jobs: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
            slots: Arc::new((Mutex::new(0), Condvar::new())),
            max_parallel,
        }
    }

    fn registry(&self) -> Result<Arc<ModelRegistry>> {
        if let Err(reason) = &self.runtime {
            return Err(Error::RuntimeUnavailable { reason: reason.clone() });
        }
        self.loaded()
            .ok_or_else(|| Error::Manifest("models/manifest.json mangler".into()))
    }

    fn loaded(&self) -> Option<Arc<ModelRegistry>> {
        self.registry.read().ok().and_then(|r| r.clone())
    }

    /// Reads the manifest and the downloaded models again (after an install or removal).
    fn reload(&self) {
        let r = build_registry(&self.model_dir, self.download_dir.as_deref(), self.cache_dir.clone());
        if let Ok(mut cur) = self.registry.write() {
            *cur = r;
        }
    }

    /// Downloadable models and whether they are installed: the shipped manifest's models (fetched from the models
    /// release, ADR-025), then the large models from their publishers (ADR-017).
    pub fn downloads(&self) -> Vec<crate::downloads::DownloadStatus> {
        let Some(dl) = self.download_dir.as_deref() else {
            return Vec::new();
        };
        let mut out = Manifest::load(&self.model_dir)
            .map(|m| crate::release_models::status(&m, dl))
            .unwrap_or_default();
        out.extend(crate::downloads::status(dl));
        out
    }

    /// Model and label file of an installed downloadable model (served to browsers, ADR-024).
    pub fn download_paths(&self, id: &str) -> Option<(std::path::PathBuf, std::path::PathBuf)> {
        crate::downloads::installed_paths(self.download_dir.as_deref()?, id)
    }

    /// Fetches a downloadable model (and the models that come with it) and makes it available.
    pub fn install_model(
        &self,
        id: &str,
        token: &CancellationToken,
        progress: &dyn Fn(crate::downloads::DownloadProgress),
    ) -> Result<()> {
        let dir = self
            .download_dir
            .as_deref()
            .ok_or_else(|| Error::ModelDownload("ingen mappe til hentede modeller".into()))?;
        if crate::release_models::is_release_model(id) {
            let m = Manifest::load(&self.model_dir)?;
            crate::release_models::install(&m, dir, id, token, progress)?;
        } else {
            crate::downloads::install(dir, id, token, progress)?;
        }
        self.reload();
        Ok(())
    }

    pub fn remove_model(&self, id: &str) -> Result<()> {
        let dir = self
            .download_dir
            .as_deref()
            .ok_or_else(|| Error::ModelDownload("ingen mappe til hentede modeller".into()))?;
        if crate::release_models::is_release_model(id) {
            let m = Manifest::load(&self.model_dir)?;
            crate::release_models::remove(&m, dir, id)?;
        } else {
            crate::downloads::remove(dir, id)?;
        }
        self.reload();
        Ok(())
    }

    pub fn available(&self) -> bool {
        self.registry().is_ok()
    }

    pub fn settings(&self) -> Settings {
        self.settings.read().map(|s| s.clone()).unwrap_or_default()
    }

    /// New settings; open sessions are dropped so the next job uses them.
    pub fn set_settings(&self, s: Settings) {
        if let Ok(mut cur) = self.settings.write() {
            *cur = s;
        }
        if let Some(r) = self.loaded() {
            r.reset();
        }
    }

    /// Loads a freshly installed GPU pack and drops open sessions, so the next one tries the GPU providers again.
    pub fn load_gpu_pack(&self, dir: &std::path::Path) -> Result<bool> {
        let loaded = crate::gpu_pack::preload(dir)?;
        if let Some(r) = self.loaded() {
            r.reset_providers();
        }
        Ok(loaded)
    }

    pub fn models(&self) -> Vec<ModelInfo> {
        let Some(r) = self.loaded() else { return Vec::new() };
        r.manifest
            .models
            .iter()
            // only what can run: shipped models that have not been fetched yet are in downloads()
            .filter(|m| r.manifest.is_present(m))
            .map(|m| ModelInfo {
                id: m.id.clone(),
                name: m.name.clone(),
                kind: m.kind.clone(),
                sample_rate: m.sample_rate,
                window_samples: m.window_samples,
                classes: m.classes,
                labels_url: format!("models/{}", m.labels),
                licence: m.licence.clone(),
                source: m.source.clone(),
            })
            .collect()
    }

    pub fn labels(&self, id: &str) -> Result<Arc<Vec<Label>>> {
        self.registry()?.labels(id)
    }

    fn default_model(&self) -> Option<String> {
        let r = self.loaded()?;
        r.manifest
            .models
            .iter()
            .find(|m| m.kind == "classifier" && r.manifest.is_present(m))
            .map(|m| m.id.clone())
    }

    /// The provider analyses really run on: opens the default model (a small test session) if needed.
    pub fn active_provider(&self) -> Result<(String, Option<String>)> {
        let r = self.registry()?;
        let Some(id) = self.default_model() else {
            // the runtime works; the models are fetched on first use (ADR-025)
            return Ok((
                CPU.to_string(),
                Some("Ingen model er hentet endnu – den hentes ved første analyse".into()),
            ));
        };
        let o = r.open(&id, &self.settings(), false)?;
        // one tiny inference so a provider that only fails at run time is caught here and not in the first job
        let w = o.scheduler.window;
        o.scheduler.run(vec![0.0; w], 1)?;
        Ok((o.scheduler.provider.clone(), o.warning))
    }

    pub fn status(&self) -> EngineStatus {
        let cores = num_cpus::get();
        let physical_cores = providers::physical_cores();
        let runtime = match &self.runtime {
            // file name only: no server paths in API answers (docs/security.md)
            Ok(i) => format!(
                "ONNX Runtime {} ({})",
                i.version,
                i.path.file_name().unwrap_or(i.path.as_os_str()).to_string_lossy()
            ),
            Err(_) => String::new(),
        };
        let base = EngineStatus {
            available: false,
            provider: String::new(),
            providers: providers::compiled_names(),
            device: String::new(),
            cores,
            physical_cores,
            version: env!("CARGO_PKG_VERSION").to_string(),
            runtime,
            message: String::new(),
        };
        match self.active_provider() {
            Ok((p, warning)) => EngineStatus {
                available: true,
                device: providers::describe(&p).to_string(),
                provider: p,
                message: warning.unwrap_or_default(),
                ..base
            },
            Err(e) => EngineStatus {
                message: e.to_string(),
                ..base
            },
        }
    }

    /// Starts a job on `path` (already resolved and allowed by the transport). Returns its id at once; events go
    /// to `sink`, the last one is `Finished` or `Failed`.
    pub fn analyse(self: &Arc<Self>, req: AnalyseRequest, path: PathBuf, sink: Sink) -> Result<String> {
        let reg = self.registry()?;
        let entry = reg.entry(&req.model)?;
        if entry.kind != "classifier" {
            return Err(Error::ModelMissing(req.model.clone()));
        }
        let id = format!(
            "j{:x}{:04x}",
            unix_ms(),
            self.next_id.fetch_add(1, Ordering::Relaxed) & 0xffff
        );
        let job = Arc::new(Job {
            token: CancellationToken::new(),
            result: Mutex::new(JobResult::default()),
        });
        {
            let mut jobs = self.jobs.lock().map_err(|_| Error::Inference("lås".into()))?;
            if jobs.len() >= KEEP_JOBS {
                let done: Vec<String> = jobs
                    .iter()
                    .filter(|(_, j)| j.result.lock().map(|r| r.status != JobStatus::Running).unwrap_or(true))
                    .map(|(k, _)| k.clone())
                    .collect();
                for k in done.into_iter().take(jobs.len() + 1 - KEEP_JOBS) {
                    jobs.remove(&k);
                }
            }
            jobs.insert(id.clone(), Arc::clone(&job));
        }
        let me = Arc::clone(self);
        let jid = id.clone();
        std::thread::Builder::new()
            .name(format!("nattraek-job-{id}"))
            .spawn(move || {
                let _slot = Slot::take(&me.slots, me.max_parallel, &job.token);
                let started = Instant::now();
                let out = if job.token.is_cancelled() {
                    Err(Error::Cancelled)
                } else {
                    me.run_job(&jid, &req, &path, &job, &sink, started)
                };
                let mut r = job.result.lock().unwrap_or_else(|p| p.into_inner());
                match out {
                    Ok(stats) => {
                        r.status = JobStatus::Finished;
                        r.stats = stats.clone();
                        drop(r);
                        sink(JobEvent::Finished { stats });
                    }
                    Err(e) => {
                        r.status = if matches!(e, Error::Cancelled) {
                            JobStatus::Cancelled
                        } else {
                            JobStatus::Failed
                        };
                        r.error = Some(e.to_string());
                        drop(r);
                        tracing::warn!("job {jid}: {e:?}");
                        sink(JobEvent::Failed {
                            code: e.code().to_string(),
                            message: e.to_string(),
                            detail: format!("{e:?}"),
                        });
                    }
                }
            })
            .map_err(|e| Error::Inference(e.to_string()))?;
        Ok(id)
    }

    pub fn cancel(&self, job_id: &str) -> bool {
        match self.jobs.lock().ok().and_then(|j| j.get(job_id).cloned()) {
            Some(j) => {
                j.token.cancel();
                true
            }
            None => false,
        }
    }

    /// Cancels every running job (app shutdown).
    pub fn cancel_all(&self) {
        if let Ok(j) = self.jobs.lock() {
            for job in j.values() {
                job.token.cancel();
            }
        }
    }

    pub fn result(&self, job_id: &str) -> Option<JobResult> {
        let j = self.jobs.lock().ok()?.get(job_id).cloned()?;
        let r = j.result.lock().ok()?.clone();
        Some(r)
    }

    fn run_job(
        &self,
        job_id: &str,
        req: &AnalyseRequest,
        path: &Path,
        job: &Job,
        sink: &Sink,
        started: Instant,
    ) -> Result<JobStats> {
        let reg = self.registry()?;
        let settings = self.settings();
        let entry = reg.entry(&req.model)?.clone();
        let labels = reg.labels(&req.model)?;
        let mut opened: Opened = reg.open(&req.model, &settings, false)?;
        if let Some(w) = &opened.warning {
            sink(JobEvent::Warning { message: w.clone() });
        }
        let geo_set = match &req.geo {
            Some(g) => self.geo_set(&reg, g, &req.model, &settings)?,
            None => None,
        };

        let mut src = audio::open(path)?;
        let sr_in = src.sample_rate();
        let sr = entry.sample_rate;
        let window = entry.window_samples;
        let window_s = window as f64 / sr as f64;
        let step_s = (window_s - req.overlap.max(0.0)).max(0.5);
        let step = ((step_s * sr as f64).round() as usize).max(1);
        let from = req.from.unwrap_or(0.0).max(0.0);
        if from > 0.0 {
            src.seek(from)?;
        }
        let file_dur = src.duration();
        let end = match (req.to, file_dur) {
            (Some(t), Some(d)) => Some(t.min(d)),
            (Some(t), None) => Some(t),
            (None, d) => d,
        };
        let span = end.map(|e| (e - from).max(0.0));
        let est_total = span
            .map(|s| audio::window_count((s * sr as f64).round() as usize, window, step) as u64)
            .unwrap_or(0);
        let limit_in: Option<u64> = req.to.map(|t| ((t - from).max(0.0) * sr_in as f64).round() as u64);

        sink(JobEvent::Started {
            job_id: job_id.to_string(),
            duration: span.unwrap_or(0.0),
            windows: est_total,
            provider: opened.scheduler.provider.clone(),
        });

        let mut resampler = nattraek_dsp::Resampler::new(sr_in as f32, sr as f32);
        let mut band = req
            .band
            .map(|(lo, hi)| nattraek_dsp::BandFilter::new(sr as f32, lo, hi));
        let post = Post {
            output: entry.output.clone(),
            threshold: req.threshold,
            top_k: req.top_k.max(1),
            labels: &labels,
            geo: geo_set.as_ref(),
            model: &req.model,
            from,
            step_s,
            window_s,
        };

        let mut ring: Vec<f32> = Vec::with_capacity(window + 4 * BLOCK);
        let mut ring_base: usize = 0; // resampled sample index of ring[0]
        let mut produced: usize = 0; // resampled samples so far
        let mut next_win: usize = 0;
        let mut batch_buf: Vec<f32> = Vec::new();
        let mut batch_first: usize = 0;
        let mut in_read: u64 = 0;
        let mut eof = false;
        let mut tmp: Vec<f32> = Vec::with_capacity(BLOCK * 2);

        let mut inflight: VecDeque<(usize, usize, Vec<f32>, Pending)> = VecDeque::new();
        let mut st = Collect::new(sink, req.embeddings, step_s, from);
        let mut on_cpu = opened.scheduler.provider == CPU;

        loop {
            if job.token.is_cancelled() {
                return Err(Error::Cancelled);
            }
            // 1. decode a block
            if !eof {
                let mut max = BLOCK;
                if let Some(l) = limit_in {
                    max = max.min((l - in_read.min(l)) as usize);
                }
                let block = if max == 0 { Vec::new() } else { src.read_mono(max)? };
                in_read += block.len() as u64;
                tmp.clear();
                if block.is_empty() {
                    resampler.finish(&mut tmp);
                    eof = true;
                } else {
                    resampler.push(&block, &mut tmp);
                }
                if let Some(b) = band.as_mut() {
                    b.process(&mut tmp);
                }
                produced += tmp.len();
                ring.extend_from_slice(&tmp);
            }
            // 2. cut windows: complete ones, or at the end every remaining window (zero-padded)
            let total_now = if eof {
                Some(audio::window_count(produced, window, step))
            } else {
                None
            };
            loop {
                let start = next_win * step;
                let complete = start + window <= produced;
                let more = match total_now {
                    Some(t) => next_win < t,
                    None => complete,
                };
                if !more {
                    break;
                }
                if batch_buf.is_empty() {
                    batch_first = next_win;
                }
                let off = batch_buf.len();
                batch_buf.resize(off + window, 0.0);
                let a = start.saturating_sub(ring_base);
                if start >= ring_base && a < ring.len() {
                    let b = (a + window).min(ring.len());
                    batch_buf[off..off + (b - a)].copy_from_slice(&ring[a..b]);
                }
                next_win += 1;
                let n = batch_buf.len() / window;
                if n >= opened.scheduler.batch {
                    let input = std::mem::take(&mut batch_buf);
                    let p = opened.scheduler.submit(input.clone(), n)?;
                    inflight.push_back((batch_first, n, input, p));
                }
                // keep at most two batches in flight per job (GPU busy while we decode the next)
                while inflight.len() > 2 {
                    self.collect_one(&mut inflight, &mut opened, &mut on_cpu, &reg, &settings, &post, &mut st)?;
                }
            }
            // drop samples no later window needs
            let keep_from = (next_win * step).min(produced);
            if keep_from > ring_base {
                let d = (keep_from - ring_base).min(ring.len());
                ring.drain(..d);
                ring_base += d;
            }
            st.progress(next_win as u64, est_total.max(next_win as u64), started);
            if eof {
                break;
            }
        }
        if !batch_buf.is_empty() {
            let n = batch_buf.len() / window;
            let input = std::mem::take(&mut batch_buf);
            let p = opened.scheduler.submit(input.clone(), n)?;
            inflight.push_back((batch_first, n, input, p));
        }
        while !inflight.is_empty() {
            if job.token.is_cancelled() {
                return Err(Error::Cancelled);
            }
            self.collect_one(&mut inflight, &mut opened, &mut on_cpu, &reg, &settings, &post, &mut st)?;
        }
        st.flush();
        let secs = started.elapsed().as_secs_f64();
        let dur = produced as f64 / sr as f64;
        let stats = JobStats {
            duration: dur,
            windows: next_win as u64,
            detections: st.all.len() as u64,
            seconds: secs,
            speed_x_realtime: (dur / secs.max(1e-6)) as f32,
            provider: opened.scheduler.provider.clone(),
            batch_size: opened.scheduler.batch,
        };
        if let Some(j) = self.jobs.lock().ok().and_then(|j| j.get(job_id).cloned()) {
            if let Ok(mut r) = j.result.lock() {
                r.detections = std::mem::take(&mut st.all);
                r.embeddings = st.emb.take();
            }
        }
        Ok(stats)
    }

    #[allow(clippy::too_many_arguments)]
    fn collect_one(
        &self,
        inflight: &mut VecDeque<(usize, usize, Vec<f32>, Pending)>,
        opened: &mut Opened,
        on_cpu: &mut bool,
        reg: &ModelRegistry,
        settings: &Settings,
        post: &Post,
        st: &mut Collect,
    ) -> Result<()> {
        let Some((first, n, input, p)) = inflight.pop_front() else {
            return Ok(());
        };
        let out = match p.wait() {
            Ok(o) => o,
            Err(e) if !*on_cpu => {
                // GPU failed even with half batches: the rest of the job (and this batch) on the CPU
                let cpu = reg.open(post.model, settings, true)?;
                (st.sink)(JobEvent::Warning {
                    message: format!("GPU-analysen fejlede ({e}); fortsætter på CPU"),
                });
                *opened = cpu;
                *on_cpu = true;
                let mut redo = VecDeque::new();
                for (f, k, inp, _) in inflight.drain(..) {
                    redo.push_back((f, k, inp));
                }
                let out = run_split(&opened.scheduler, input, n)?;
                for (f, k, inp) in redo {
                    let p = opened.scheduler.submit(inp.clone(), k)?;
                    inflight.push_back((f, k, inp, p));
                }
                out
            }
            Err(e) => return Err(e),
        };
        post.apply(first, &out, st);
        Ok(())
    }

    fn geo_set(&self, reg: &ModelRegistry, g: &GeoFilter, model: &str, settings: &Settings) -> Result<Option<GeoSet>> {
        let Some(geo) = geo_for(reg, g.model.as_deref(), Some(model)) else {
            return Ok(None);
        };
        let scores = geo_run(reg, geo, settings, g.lat, g.lon, g.week)?;
        let labels = reg.labels(&geo.id)?;
        let mut set = GeoSet::default();
        for (l, s) in labels.iter().zip(scores.iter()) {
            let key = l.sci.to_lowercase();
            if *s >= g.threshold {
                set.expected.insert(key.clone());
            }
            set.known.insert(key);
        }
        Ok(Some(set))
    }

    /// Geomodel scores for one place and week (-1 = whole year), in the geomodel's label order. `model` picks the
    /// geomodel (None = the first).
    pub fn geo_scores(&self, model: Option<&str>, lat: f32, lon: f32, week: i32) -> Result<Vec<(Label, f32)>> {
        let reg = self.registry()?;
        let geo = geo_for(&reg, model, None).ok_or_else(|| Error::ModelMissing(model.unwrap_or("geomodel").into()))?;
        let scores = geo_run(&reg, geo, &self.settings(), lat, lon, week)?;
        let labels = reg.labels(&geo.id)?;
        Ok(labels.iter().cloned().zip(scores).collect())
    }

    /// Times inference on deterministic synthetic audio: `seconds` of audio per row, each batch size on the
    /// current provider and (if that is a GPU) also on the CPU. Rows are reported through `on_row`.
    pub fn benchmark(
        &self,
        model: &str,
        seconds: f64,
        batches: &[usize],
        token: &CancellationToken,
        on_row: &dyn Fn(&BenchRow),
    ) -> Result<Vec<BenchRow>> {
        let reg = self.registry()?;
        let entry = reg.entry(model)?.clone();
        let base = self.settings();
        let mut rows = Vec::new();
        let mut plans: Vec<Settings> = Vec::new();
        // the GPU is measured whenever this build has a GPU provider, also when the settings say CPU (that may be the
        // result of an earlier measurement, and the user may have installed the GPU pack since)
        if !providers::compiled().is_empty() {
            for &b in batches {
                plans.push(Settings {
                    provider: ProviderMode::Gpu,
                    gpu_batch: b,
                    ..base.clone()
                });
            }
        }
        for &b in batches.iter().filter(|b| **b <= 64) {
            plans.push(Settings {
                provider: ProviderMode::Cpu,
                cpu_batch: b,
                cpu_sessions: 0,
                ..base.clone()
            });
        }
        // K sessions × fewer threads (like the old Python pool), K up to the logical core count
        let logical = num_cpus::get();
        let mut k = 1;
        while k <= logical {
            plans.push(Settings {
                provider: ProviderMode::Cpu,
                cpu_batch: 16,
                cpu_sessions: k,
                ..base.clone()
            });
            k *= 2;
        }
        if logical > 2 && !logical.is_power_of_two() {
            plans.push(Settings {
                provider: ProviderMode::Cpu,
                cpu_batch: 16,
                cpu_sessions: logical,
                ..base.clone()
            });
        }
        let sr = entry.sample_rate as f64;
        let window = entry.window_samples;
        let n_windows = ((seconds * sr) as usize / window).max(1);
        for plan in plans {
            if token.is_cancelled() {
                return Err(Error::Cancelled);
            }
            let tmp = ModelRegistry::new(reg.manifest.clone(), None);
            let o = match tmp.open(model, &plan, false) {
                Ok(o) => o,
                Err(e) => {
                    tracing::warn!("bench: {e}");
                    continue;
                }
            };
            let s = &o.scheduler;
            // a GPU plan whose providers all failed runs on the CPU: that row would only repeat a CPU row
            if plan.provider == ProviderMode::Gpu && s.provider == CPU {
                tracing::info!(
                    "bench: no GPU provider available ({})",
                    o.warning.as_deref().unwrap_or("")
                );
                continue;
            }
            let mut gen = Pink::new(7);
            let t0 = Instant::now();
            let mut first_ms = 0.0f32;
            let mut infer = Duration::ZERO;
            let mut done = 0usize;
            let mut q: VecDeque<Pending> = VecDeque::new();
            while done < n_windows {
                if token.is_cancelled() {
                    return Err(Error::Cancelled);
                }
                let n = s.batch.min(n_windows - done);
                let mut buf = vec![0.0f32; n * window];
                gen.fill(&mut buf, sr as f32);
                let ti = Instant::now();
                q.push_back(s.submit(buf, n)?);
                done += n;
                while q.len() > s.sessions * 2 {
                    if let Some(p) = q.pop_front() {
                        p.wait()?;
                    }
                }
                infer += ti.elapsed();
                if first_ms == 0.0 {
                    first_ms = t0.elapsed().as_secs_f32() * 1000.0;
                }
            }
            let ti = Instant::now();
            for p in q {
                p.wait()?;
            }
            infer += ti.elapsed();
            let total = t0.elapsed().as_secs_f64();
            let audio_s = (n_windows * window) as f64 / sr;
            let row = BenchRow {
                provider: s.provider.clone(),
                precision: if s.provider == CPU || !crate::registry::gpu_fp16(model, &plan) {
                    "fp32".into()
                } else {
                    "fp16".into()
                },
                batch: s.batch,
                sessions: s.sessions,
                x_realtime: (audio_s / total) as f32,
                x_realtime_inference: (audio_s / infer.as_secs_f64().max(1e-9)) as f32,
                first_result_ms: first_ms,
                max_rss_mb: max_rss_mb(),
            };
            on_row(&row);
            rows.push(row);
        }
        Ok(rows)
    }
}

/// Splits a batch in halves on failure (once), for the CPU retry.
fn run_split(s: &BatchScheduler, input: Vec<f32>, n: usize) -> Result<crate::model::BatchOutput> {
    let per = s.batch.max(1);
    let w = input.len() / n.max(1);
    let mut out = crate::model::BatchOutput::default();
    for (i, chunk) in input.chunks(per * w).enumerate() {
        let k = chunk.len() / w;
        let o = s.run(chunk.to_vec(), k)?;
        if i == 0 {
            out = o;
        } else {
            out.n += o.n;
            out.scores.extend(o.scores);
            out.embeddings.extend(o.embeddings);
        }
    }
    Ok(out)
}

struct Post<'a> {
    output: OutputKind,
    threshold: f32,
    top_k: usize,
    labels: &'a [Label],
    geo: Option<&'a GeoSet>,
    model: &'a str,
    from: f64,
    step_s: f64,
    window_s: f64,
}

impl Post<'_> {
    fn apply(&self, first: usize, out: &crate::model::BatchOutput, st: &mut Collect) {
        let c = out.classes;
        let mut idx: Vec<(usize, f32)> = Vec::with_capacity(c);
        for w in 0..out.n {
            let row = &out.scores[w * c..(w + 1) * c];
            idx.clear();
            let (max, sum) = if self.output == OutputKind::Softmax {
                let max = row.iter().copied().fold(f32::NEG_INFINITY, f32::max);
                (max, row.iter().map(|v| (v - max).exp()).sum::<f32>())
            } else {
                (0.0, 1.0)
            };
            for (k, &v) in row.iter().enumerate() {
                let p = match self.output {
                    OutputKind::Logits => 1.0 / (1.0 + (-v).exp()),
                    OutputKind::Probabilities => v,
                    OutputKind::Softmax => (v - max).exp() / sum,
                };
                if p >= self.threshold {
                    idx.push((k, p));
                }
            }
            idx.sort_by(|a, b| b.1.total_cmp(&a.1).then(a.0.cmp(&b.0)));
            idx.truncate(self.top_k);
            let t = self.from + (first + w) as f64 * self.step_s;
            for &(k, p) in &idx {
                let l = self.labels.get(k);
                let sci = l.map(|l| l.sci.clone()).unwrap_or_else(|| format!("#{k}"));
                if let Some(g) = self.geo {
                    if g.removes(&sci.to_lowercase()) && l.is_some_and(|l| l.sci != l.common) {
                        continue;
                    }
                }
                st.push(Detection {
                    t_start: round3(t),
                    t_end: round3(t + self.window_s),
                    class: k,
                    species: sci,
                    common: l.map(|l| l.common.clone()).unwrap_or_default(),
                    confidence: p,
                    model: self.model.to_string(),
                });
            }
            if out.dim > 0 {
                st.embedding(&out.embeddings[w * out.dim..(w + 1) * out.dim], out.dim);
            }
        }
    }
}

fn round3(x: f64) -> f64 {
    (x * 1000.0).round() / 1000.0
}

/// Gathers detections and throttles events (progress ≤ 10/s, detections in ≤ 200 ms chunks).
struct Collect<'a> {
    sink: &'a Sink,
    all: Vec<Detection>,
    pending: Vec<Detection>,
    last_det: Instant,
    last_prog: Instant,
    step: f64,
    emb: Option<Embeddings>,
}

impl<'a> Collect<'a> {
    fn new(sink: &'a Sink, embeddings: bool, step: f64, from: f64) -> Collect<'a> {
        Collect {
            sink,
            all: Vec::new(),
            pending: Vec::new(),
            last_det: Instant::now(),
            last_prog: Instant::now(),
            step,
            emb: embeddings.then(|| Embeddings {
                dim: 0,
                step,
                from,
                data: Vec::new(),
            }),
        }
    }
    fn push(&mut self, d: Detection) {
        self.pending.push(d);
        if self.last_det.elapsed() >= DETECTIONS_EVERY {
            self.flush();
        }
    }
    fn embedding(&mut self, e: &[f32], dim: usize) {
        if let Some(em) = self.emb.as_mut() {
            em.dim = dim;
            em.data.extend_from_slice(e);
        }
    }
    fn flush(&mut self) {
        self.last_det = Instant::now();
        if self.pending.is_empty() {
            return;
        }
        let items = std::mem::take(&mut self.pending);
        self.all.extend(items.iter().cloned());
        (self.sink)(JobEvent::Detections { items });
    }
    fn progress(&mut self, done: u64, total: u64, started: Instant) {
        if self.last_prog.elapsed() < PROGRESS_EVERY {
            return;
        }
        self.last_prog = Instant::now();
        let secs = started.elapsed().as_secs_f64().max(1e-6);
        (self.sink)(JobEvent::Progress {
            done,
            total,
            speed_x_realtime: (done as f64 * self.step / secs) as f32,
        });
    }
}

/// One running job slot (at most `max` jobs decode at once).
struct Slot(Arc<(Mutex<usize>, Condvar)>);

impl Slot {
    fn take(slots: &Arc<(Mutex<usize>, Condvar)>, max: usize, token: &CancellationToken) -> Slot {
        let (m, cv) = &**slots;
        let mut n = m.lock().unwrap_or_else(|p| p.into_inner());
        while *n >= max && !token.is_cancelled() {
            n = cv
                .wait_timeout(n, Duration::from_millis(200))
                .map(|(g, _)| g)
                .unwrap_or_else(|p| p.into_inner().0);
        }
        *n += 1;
        Slot(Arc::clone(slots))
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        let (m, cv) = &*self.0;
        let mut n = m.lock().unwrap_or_else(|p| p.into_inner());
        *n = n.saturating_sub(1);
        cv.notify_one();
    }
}

/// Deterministic pink noise with a few tones (benchmark input).
struct Pink {
    seed: u64,
    b: [f32; 3],
    t: u64,
}

impl Pink {
    fn new(seed: u64) -> Pink {
        Pink {
            seed,
            b: [0.0; 3],
            t: 0,
        }
    }
    fn fill(&mut self, out: &mut [f32], sr: f32) {
        for x in out.iter_mut() {
            self.seed = self
                .seed
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            let w = ((self.seed >> 40) as f32 / (1u64 << 24) as f32) * 2.0 - 1.0;
            self.b[0] = 0.99765 * self.b[0] + w * 0.099046;
            self.b[1] = 0.96300 * self.b[1] + w * 0.2965164;
            self.b[2] = 0.57000 * self.b[2] + w * 1.0526913;
            let pink = (self.b[0] + self.b[1] + self.b[2] + w * 0.1848) * 0.05;
            let t = self.t as f32 / sr;
            let tone = if (t % 5.0) < 0.15 {
                0.2 * (std::f32::consts::TAU * 4000.0 * t).sin()
            } else {
                0.0
            };
            *x = pink + tone;
            self.t += 1;
        }
    }
}

fn unix_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Peak resident memory of this process in MB (Linux/macOS; 0 elsewhere).
fn max_rss_mb() -> f32 {
    #[cfg(target_os = "linux")]
    {
        if let Ok(s) = std::fs::read_to_string("/proc/self/status") {
            for l in s.lines() {
                if let Some(v) = l.strip_prefix("VmHWM:") {
                    let kb: f32 = v.trim().trim_end_matches("kB").trim().parse().unwrap_or(0.0);
                    return kb / 1024.0;
                }
            }
        }
    }
    0.0
}

/// The species a geomodel expects at a place and week, and all species it knows. A species it does not know (a frog
/// in FrogNET or Perch, a background class) is never removed by the geo filter.
#[derive(Default)]
struct GeoSet {
    expected: HashSet<String>,
    known: HashSet<String>,
}

impl GeoSet {
    fn removes(&self, sci: &str) -> bool {
        self.known.contains(sci) && !self.expected.contains(sci)
    }
}

/// The geomodel to use: the one asked for, else the companion of `classifier`, else the first.
fn geo_for<'a>(reg: &'a ModelRegistry, want: Option<&str>, classifier: Option<&str>) -> Option<&'a ModelEntry> {
    let geos = || reg.manifest.models.iter().filter(|m| m.kind == "geo");
    if let Some(w) = want.filter(|w| !w.is_empty()) {
        return geos().find(|m| m.id == w);
    }
    classifier
        .and_then(|c| geos().find(|m| m.companion_of.as_deref() == Some(c)))
        .or_else(|| geos().next())
}

/// One geomodel run. Week < 1 means the whole year: models without such an input take the maximum over all weeks.
fn geo_run(
    reg: &ModelRegistry,
    geo: &ModelEntry,
    settings: &Settings,
    lat: f32,
    lon: f32,
    week: i32,
) -> Result<Vec<f32>> {
    let o = reg.open(&geo.id, settings, true)?;
    if week >= 1 || !geo.year_by_weeks {
        return Ok(o.scheduler.run(vec![lat, lon, week as f32], 1)?.scores);
    }
    let input: Vec<f32> = (1..=48).flat_map(|w| [lat, lon, w as f32]).collect();
    let out = o.scheduler.run(input, 48)?;
    let c = out.classes;
    let mut best = vec![0f32; c];
    for row in out.scores.chunks(c) {
        for (b, v) in best.iter_mut().zip(row) {
            *b = b.max(*v);
        }
    }
    Ok(best)
}

/// The shipped manifest plus every installed download. Without a shipped manifest the downloads alone are used.
fn build_registry(
    model_dir: &Path,
    download_dir: Option<&Path>,
    cache_dir: Option<PathBuf>,
) -> Option<Arc<ModelRegistry>> {
    let mut m = match Manifest::load(model_dir) {
        Ok(m) => m,
        Err(e) => {
            tracing::warn!("no shipped models: {e}");
            Manifest {
                version: 1,
                models: Vec::new(),
                dir: model_dir.to_path_buf(),
            }
        }
    };
    if let Some(d) = download_dir {
        // shipped models that were fetched on first use: their files are in the download folder (ADR-025)
        for e in m.models.iter_mut() {
            if e.dir.is_none() && !m.dir.join(&e.labels).exists() && d.join(&e.labels).exists() {
                e.dir = Some(d.to_path_buf());
            }
        }
        for e in crate::downloads::installed_entries(d) {
            m.models.retain(|x| x.id != e.id);
            m.models.push(e);
        }
    }
    (!m.models.is_empty()).then(|| Arc::new(ModelRegistry::new(m, cache_dir)))
}
