//! `nattraek`: serve the web app and API, analyse files from the command line, benchmark, manage users and models.

mod export;
mod species;

use clap::{Parser, Subcommand};
use nattraek_core::{
    AnalyseRequest, CancellationToken, Engine, EngineConfig, JobEvent, JobStatus, ProviderMode, Settings, Source,
};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

#[derive(Parser)]
#[command(name = "nattraek", version, about = "Nattræk: analyse af natlige fuglekald")]
struct Cli {
    /// Folder with manifest.json and the .onnx files [env NATTRAEK_MODELS; default: ./models]
    #[arg(long, global = true, env = "NATTRAEK_MODELS")]
    models: Option<PathBuf>,
    /// Data folder (database, uploads, settings) [env NATTRAEK_DATA; default: ./data]
    #[arg(long, global = true, env = "NATTRAEK_DATA", default_value = "data")]
    data: PathBuf,
    /// auto, gpu or cpu [env NATTRAEK_PROVIDER]
    #[arg(long, global = true, env = "NATTRAEK_PROVIDER")]
    provider: Option<String>,
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// Serve the web app and the API
    Serve {
        #[arg(long, env = "NATTRAEK_BIND", default_value = "127.0.0.1:8765")]
        bind: std::net::SocketAddr,
        /// Folder the server may list and analyse files from (repeatable)
        #[arg(long = "root")]
        roots: Vec<PathBuf>,
        /// The built web app [env NATTRAEK_WEB; default: ./dist]
        #[arg(long, env = "NATTRAEK_WEB")]
        web: Option<PathBuf>,
        /// Hours an upload is kept
        #[arg(long, default_value_t = 24)]
        upload_hours: u64,
        /// Mark cookies Secure (behind an HTTPS proxy)
        #[arg(long)]
        secure_cookie: bool,
    },
    /// Analyse audio files
    Analyse {
        files: Vec<PathBuf>,
        #[arg(long, default_value = "birdnet-v2.4")]
        model: String,
        #[arg(long, default_value_t = 0.5)]
        threshold: f32,
        #[arg(long, default_value_t = 8)]
        top_k: usize,
        #[arg(long, default_value_t = 0.0)]
        overlap: f64,
        /// csv, json, raven or audacity
        #[arg(long, default_value = "csv")]
        format: String,
        /// Write one result file per input here instead of printing
        #[arg(long)]
        out: Option<PathBuf>,
        /// Species names in the export: da (Danish where known, as in the web app) or en (the model's own)
        #[arg(long, default_value = "da")]
        names: String,
    },
    /// Measure speed on synthetic audio
    Bench {
        #[arg(long, default_value = "birdnet-v2.4")]
        model: String,
        #[arg(long, default_value_t = 3600.0)]
        seconds: f64,
    },
    /// Manage users
    User {
        #[command(subcommand)]
        cmd: UserCmd,
    },
    /// Reset a user's token (default: admin)
    Token {
        #[command(subcommand)]
        cmd: TokenCmd,
    },
    /// Ask a running server for /healthz (exit code 0 = ok); for Docker HEALTHCHECK, which has no curl
    Healthcheck {
        #[arg(long, env = "NATTRAEK_BIND", default_value = "127.0.0.1:8765")]
        addr: String,
    },
    /// Check the model files
    Models {
        #[command(subcommand)]
        cmd: ModelsCmd,
    },
    /// NVIDIA GPU pack: CUDA 12 + cuDNN 9 from NVIDIA, stored in <data>/gpu-pack
    GpuPack {
        #[command(subcommand)]
        cmd: GpuPackCmd,
    },
}

#[derive(Subcommand)]
enum GpuPackCmd {
    Status,
    /// Download and install what is missing (CUDA 12 and cuDNN 9 already on the computer are used from where they
    /// are); accepts NVIDIA's licence terms for CUDA and cuDNN
    Install {
        /// Fetch every part from NVIDIA, also those the computer already has
        #[arg(long)]
        own: bool,
    },
    Remove,
}

#[derive(Subcommand)]
enum UserCmd {
    Add {
        name: String,
        #[arg(long)]
        admin: bool,
    },
    List,
}

#[derive(Subcommand)]
enum TokenCmd {
    Reset {
        #[arg(default_value = "admin")]
        user: String,
    },
}

#[derive(Subcommand)]
enum ModelsCmd {
    Verify,
    List,
    /// Models that can be fetched (BirdNET+ V3.0, Perch v2, BirdNET+ Geomodel V4.1) and whether they are installed
    Available,
    /// Fetch a model into <data>/models (with the models that come with it)
    Install {
        id: String,
    },
    Remove {
        id: String,
    },
}

fn main() -> ExitCode {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "warn,nattraek_core=info,nattraek_server=info,nattraek=info".into()),
        )
        .with_writer(std::io::stderr)
        .init();
    let cli = Cli::parse();
    match run(cli) {
        Ok(code) => code,
        Err(e) => {
            eprintln!("Fejl: {e}");
            ExitCode::FAILURE
        }
    }
}

fn first_existing(cands: Vec<PathBuf>, marker: &str) -> Option<PathBuf> {
    cands.into_iter().find(|c| c.join(marker).exists())
}

fn exe_dir() -> PathBuf {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf))
        .unwrap_or_default()
}

fn model_dir(cli: &Cli) -> PathBuf {
    cli.models.clone().unwrap_or_else(|| {
        first_existing(
            vec!["models".into(), exe_dir().join("models"), "/app/models".into()],
            "manifest.json",
        )
        .unwrap_or_else(|| "models".into())
    })
}

fn runtime_dirs() -> Vec<PathBuf> {
    let mut v = vec![exe_dir(), exe_dir().join("lib"), "/app/lib".into()];
    for s in ["cuda12", "cuda13", "cpu"] {
        v.push(PathBuf::from(".ort").join(s).join("lib"));
    }
    v
}

fn engine(cli: &Cli) -> Result<Arc<Engine>, String> {
    let mut settings: Settings = std::fs::read_to_string(cli.data.join("settings.json"))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    if let Some(p) = &cli.provider {
        settings.provider = match p.as_str() {
            "auto" => ProviderMode::Auto,
            "gpu" => ProviderMode::Gpu,
            "cpu" => ProviderMode::Cpu,
            o => return Err(format!("ukendt provider «{o}» (brug auto, gpu eller cpu)")),
        };
    }
    Ok(Arc::new(Engine::new(EngineConfig {
        model_dir: model_dir(cli),
        runtime_dirs: {
            // ONNX Runtime for CUDA from the GPU pack first (ADR-025)
            let mut d = runtime_dirs();
            if let Some(o) = nattraek_core::gpu_pack::ort_runtime_dir(&cli.data.join("gpu-pack")) {
                d.insert(0, o);
            }
            d
        },
        cache_dir: Some(cli.data.join("cache")),
        gpu_pack_dir: Some(cli.data.join("gpu-pack")),
        download_dir: Some(cli.data.join("models")),
        settings,
    })))
}

fn need_engine(e: &Engine) -> Result<(), String> {
    if e.available() {
        Ok(())
    } else {
        Err(e.status().message)
    }
}

fn run(cli: Cli) -> Result<ExitCode, String> {
    match &cli.cmd {
        Cmd::Serve {
            bind,
            roots,
            web,
            upload_hours,
            secure_cookie,
        } => {
            let e = engine(&cli)?;
            std::fs::create_dir_all(&cli.data).map_err(|e| e.to_string())?;
            let mut cfg = nattraek_server::ServerConfig::new(cli.data.clone());
            cfg.bind = *bind;
            cfg.roots = roots.clone();
            cfg.web_dir = web.clone().or_else(|| {
                first_existing(
                    vec!["dist".into(), exe_dir().join("dist"), "/app/dist".into()],
                    "index.html",
                )
            });
            cfg.upload_ttl = Duration::from_secs(upload_hours * 3600);
            cfg.secure_cookie = *secure_cookie;
            let state = nattraek_server::build_state(e.clone(), cfg).map_err(|e| e.to_string())?;
            if let Some(token) = nattraek_server::bootstrap_admin(&state).map_err(|e| e.to_string())? {
                eprintln!("Første start: administratoren «admin» er oprettet.");
                eprintln!("Token (vises kun denne ene gang): {token}");
            }
            let st = e.status();
            eprintln!(
                "Nattræk {} lytter på http://{bind} · motor: {}",
                env!("CARGO_PKG_VERSION"),
                if st.available {
                    format!("{} ({})", st.device, st.provider)
                } else {
                    // the Docker image: no ONNX Runtime or models on purpose (ADR-019)
                    format!("ingen – analysen sker i brugernes browser ({})", st.message)
                }
            );
            let rt = tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
                .map_err(|e| e.to_string())?;
            rt.block_on(nattraek_server::serve(state, async {
                let _ = tokio::signal::ctrl_c().await;
                eprintln!("Stopper …");
            }))
            .map_err(|e| e.to_string())?;
            e.cancel_all();
            Ok(ExitCode::SUCCESS)
        }
        Cmd::Analyse {
            files,
            model,
            threshold,
            top_k,
            overlap,
            format,
            out,
            names,
        } => {
            let danish = match names.as_str() {
                "da" => true,
                "en" => false,
                o => return Err(format!("ukendt navnesprog «{o}» (brug da eller en)")),
            };
            if files.is_empty() {
                return Err("angiv mindst én lydfil".into());
            }
            export::render(format, "", &[], (0.0, 0.0))?; // validates the format before any work
            let e = engine(&cli)?;
            need_engine(&e)?;
            if let Some(o) = out {
                std::fs::create_dir_all(o).map_err(|e| e.to_string())?;
            }
            let mut failed = false;
            for f in files {
                let name = f
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_default();
                let req = AnalyseRequest {
                    source: Source::Path(f.clone()),
                    model: model.clone(),
                    from: None,
                    to: None,
                    overlap: *overlap,
                    threshold: *threshold,
                    top_k: *top_k,
                    band: None,
                    geo: None,
                    embeddings: false,
                };
                let sink: nattraek_core::Sink = {
                    let name = name.clone();
                    Arc::new(move |ev| match ev {
                        JobEvent::Progress {
                            done,
                            total,
                            speed_x_realtime,
                        } if total > 0 => {
                            eprint!(
                                "\r{name}: {:3.0} % ({speed_x_realtime:.0}× realtid)   ",
                                done as f64 / total as f64 * 100.0
                            )
                        }
                        JobEvent::Warning { message } => eprintln!("\n{message}"),
                        _ => {}
                    })
                };
                let id = e.analyse(req, f.clone(), sink).map_err(|e| e.to_string())?;
                let r = loop {
                    match e.result(&id) {
                        Some(r) if r.status != JobStatus::Running => break r,
                        _ => std::thread::sleep(Duration::from_millis(50)),
                    }
                };
                eprintln!();
                if r.status != JobStatus::Finished {
                    eprintln!("{name}: {}", r.error.unwrap_or_else(|| "mislykkedes".into()));
                    failed = true;
                    continue;
                }
                eprintln!(
                    "{name}: {} fund på {:.1} s ({:.0}× realtid, {})",
                    r.stats.detections, r.stats.seconds, r.stats.speed_x_realtime, r.stats.provider
                );
                let mut dets = r.detections;
                if danish {
                    for d in &mut dets {
                        if let Some(da) = species::danish(&d.species) {
                            d.common = da.to_string();
                        }
                    }
                }
                let text = export::render(format, &name, &dets, (150.0, 15000.0))?;
                match out {
                    Some(dir) => {
                        let stem = f
                            .file_stem()
                            .map(|s| s.to_string_lossy().into_owned())
                            .unwrap_or_default();
                        let p = dir.join(format!("{stem}.{}", export::extension(format)));
                        std::fs::write(&p, text).map_err(|e| format!("{}: {e}", p.display()))?;
                    }
                    None => print!("{text}"),
                }
            }
            Ok(if failed { ExitCode::FAILURE } else { ExitCode::SUCCESS })
        }
        Cmd::Bench { model, seconds } => {
            let e = engine(&cli)?;
            need_engine(&e)?;
            let st = e.status();
            println!("{} · {} · {} fysiske kerner", st.device, st.runtime, st.physical_cores);
            println!(
                "{:<26} {:>5} {:>6} {:>9} {:>11} {:>11} {:>8}",
                "provider", "præc.", "batch", "sessioner", "× realtid", "× inferens", "RSS MB"
            );
            e.benchmark(model, *seconds, &[32, 64, 128, 256], &CancellationToken::new(), &|r| {
                println!(
                    "{:<26} {:>5} {:>6} {:>9} {:>11.0} {:>11.0} {:>8.0}",
                    r.provider.replace("ExecutionProvider", ""),
                    r.precision,
                    r.batch,
                    r.sessions,
                    r.x_realtime,
                    r.x_realtime_inference,
                    r.max_rss_mb
                )
            })
            .map_err(|e| e.to_string())?;
            Ok(ExitCode::SUCCESS)
        }
        Cmd::User { cmd } => {
            let db = open_db(&cli)?;
            match cmd {
                UserCmd::Add { name, admin } => {
                    let token = nattraek_server::create_user(&db, name, *admin).map_err(|e| e.to_string())?;
                    println!("Bruger «{name}» oprettet. Token (vises kun én gang):\n{token}");
                }
                UserCmd::List => {
                    for u in db.users().map_err(|e| e.to_string())? {
                        println!("{}\t{}\t{}", u.id, u.name, if u.admin { "admin" } else { "bruger" });
                    }
                }
            }
            Ok(ExitCode::SUCCESS)
        }
        Cmd::Token {
            cmd: TokenCmd::Reset { user },
        } => {
            let db = open_db(&cli)?;
            let token = nattraek_server::reset_token(&db, user).map_err(|e| e.to_string())?;
            println!("Nyt token til «{user}» (vises kun én gang; det gamle og alle logins er ugyldige):\n{token}");
            Ok(ExitCode::SUCCESS)
        }
        Cmd::Healthcheck { addr } => {
            use std::io::{Read, Write};
            // 0.0.0.0 (listen on everything) is reached through loopback
            let target = addr.replace("0.0.0.0", "127.0.0.1");
            let mut s = std::net::TcpStream::connect_timeout(
                &target.parse().map_err(|e| format!("ugyldig adresse {addr}: {e}"))?,
                Duration::from_secs(3),
            )
            .map_err(|e| e.to_string())?;
            s.set_read_timeout(Some(Duration::from_secs(3)))
                .map_err(|e| e.to_string())?;
            s.write_all(format!("GET /healthz HTTP/1.0\r\nHost: {target}\r\n\r\n").as_bytes())
                .map_err(|e| e.to_string())?;
            let mut body = String::new();
            let _ = s.read_to_string(&mut body);
            if body.starts_with("HTTP/1.") && body.contains(" 200 ") && body.contains("\r\n\r\nok") {
                Ok(ExitCode::SUCCESS)
            } else {
                Err("serveren svarede ikke ok".into())
            }
        }
        Cmd::GpuPack { cmd } => {
            use nattraek_core::gpu_pack;
            let dir = cli.data.join("gpu-pack");
            let has_cuda = nattraek_core::providers::has_cuda();
            match cmd {
                GpuPackCmd::Status => {
                    let s = gpu_pack::status(&dir, has_cuda);
                    println!("{}", serde_json::to_string_pretty(&s).map_err(|e| e.to_string())?);
                }
                GpuPackCmd::Install { own } => {
                    let s = gpu_pack::status(&dir, has_cuda);
                    if !s.supported {
                        return Err("denne udgave har ikke CUDA, eller platformen har ingen GPU-pakke".into());
                    }
                    if !s.driver_ok {
                        return Err(s.message);
                    }
                    if !own {
                        for r in &s.reused {
                            eprintln!("Findes allerede på computeren og bruges derfra: {r}");
                        }
                    }
                    eprintln!(
                        "Henter det, der mangler (ca. {} MB), fra NVIDIA og Microsoft.\n\
                         Ved at installere accepterer du NVIDIA's licensvilkår for CUDA Toolkit og cuDNN.",
                        s.download_bytes / 1_000_000
                    );
                    gpu_pack::install(&dir, *own, &CancellationToken::new(), &|p| {
                        if p.phase == "download" && p.total > 0 {
                            eprint!(
                                "\r[{}/{}] {}: {} / {} MB   ",
                                p.index + 1,
                                p.count,
                                p.archive,
                                p.done / 1_000_000,
                                p.total / 1_000_000
                            );
                        } else if p.phase == "extract" && p.done == 0 {
                            eprint!("\r[{}/{}] {}: pakker ud…            ", p.index + 1, p.count, p.archive);
                        }
                    })
                    .map_err(|e| e.to_string())?;
                    eprintln!("\nGPU-pakken er installeret i {}", dir.display());
                }
                GpuPackCmd::Remove => {
                    gpu_pack::remove(&dir).map_err(|e| e.to_string())?;
                    eprintln!("GPU-pakken er fjernet");
                }
            }
            Ok(ExitCode::SUCCESS)
        }
        Cmd::Models {
            cmd: ModelsCmd::Available,
        } => {
            // the shipped models (fetched from the models release) and the large ones from their publishers
            for d in engine(&cli)?.downloads() {
                println!(
                    "{:<24} {:<26} {:<11} {}",
                    d.id,
                    d.name,
                    if d.installed { "installeret" } else { "kan hentes" },
                    if d.installed {
                        String::new()
                    } else {
                        format!("{} MB", d.download_bytes / 1_000_000)
                    }
                );
            }
            Ok(ExitCode::SUCCESS)
        }
        Cmd::Models {
            cmd: ModelsCmd::Install { id },
        } => {
            let dir = cli.data.join("models");
            engine(&cli)?
                .install_model(id, &CancellationToken::new(), &|p| {
                    if p.phase == "download" && p.total > 0 {
                        eprint!(
                            "\r{}: {} / {} MB      ",
                            p.file,
                            p.done / 1_000_000,
                            p.total / 1_000_000
                        );
                    }
                })
                .map_err(|e| e.to_string())?;
            eprintln!("\n{id} er installeret i {}", dir.display());
            Ok(ExitCode::SUCCESS)
        }
        Cmd::Models {
            cmd: ModelsCmd::Remove { id },
        } => {
            engine(&cli)?.remove_model(id).map_err(|e| e.to_string())?;
            eprintln!("{id} er fjernet");
            Ok(ExitCode::SUCCESS)
        }
        Cmd::Models { cmd } => {
            let dir = model_dir(&cli);
            let m = nattraek_core::manifest::Manifest::load(&dir).map_err(|e| e.to_string())?;
            let mut bad = false;
            for entry in &m.models {
                for f in &entry.files {
                    let status = if matches!(cmd, ModelsCmd::Verify) {
                        match m.verified_path(entry, f) {
                            Ok(_) => "ok".to_string(),
                            Err(e) => {
                                bad = true;
                                e.to_string()
                            }
                        }
                    } else {
                        format!("{} MB", f.bytes / 1_000_000)
                    };
                    println!(
                        "{:<28} {:<5} {:<42} {status}",
                        entry.id,
                        format!("{:?}", f.precision).to_lowercase(),
                        f.file
                    );
                }
            }
            Ok(if bad { ExitCode::FAILURE } else { ExitCode::SUCCESS })
        }
    }
}

fn open_db(cli: &Cli) -> Result<nattraek_server::Db, String> {
    std::fs::create_dir_all(&cli.data).map_err(|e| e.to_string())?;
    nattraek_server::Db::open(&cli.data.join("nattraek.db")).map_err(|e| e.to_string())
}
