//! Execution providers: which ones this build has, in what order they are tried, and which one a session really got.
//!
//! ORT falls back to the CPU silently when an EP is registered with `error_on_failure` off. To know which provider
//! runs, each candidate is registered alone *with* `error_on_failure` and a session is built: the first that
//! succeeds is the active provider, and a failure is logged and the next one tried (ADR-010).

use crate::types::ProviderMode;
use ort::ep::ExecutionProviderDispatch;

pub const CPU: &str = "CPUExecutionProvider";

/// Input name and window length of the model a session is built for (TensorRT optimisation profile).
pub struct Shape<'a> {
    pub input: &'a str,
    pub window: usize,
    pub batch: usize,
}

/// One candidate provider.
pub struct Candidate {
    pub name: &'static str,
    pub gpu: bool,
    /// Builds the EP registration; `cache` is the app's cache dir (TensorRT engines).
    pub build: fn(cache: Option<&std::path::Path>, shape: &Shape) -> ExecutionProviderDispatch,
}

/// Providers this build was compiled with, in the platform's order of preference (spec: TensorRT → CUDA →
/// DirectML/MIGraphX → OpenVINO; macOS CoreML), CPU last.
// the pushes depend on features, so vec![] cannot be used
#[allow(clippy::vec_init_then_push)]
pub fn compiled() -> Vec<Candidate> {
    #[allow(unused_mut)]
    let mut v: Vec<Candidate> = Vec::new();
    #[cfg(feature = "tensorrt")]
    v.push(Candidate {
        name: "TensorrtExecutionProvider",
        gpu: true,
        build: |cache, s| {
            let mut ep = ort::ep::TensorRT::default()
                .with_fp16(true)
                .with_engine_cache(cache.is_some())
                .with_timing_cache(cache.is_some())
                .with_profile_min_shapes(format!("{}:1x{}", s.input, s.window))
                .with_profile_opt_shapes(format!("{}:{}x{}", s.input, s.batch, s.window))
                .with_profile_max_shapes(format!("{}:512x{}", s.input, s.window));
            if let Some(dir) = cache {
                let d = dir.join("trt");
                ep = ep
                    .with_engine_cache_path(d.display())
                    .with_timing_cache_path(d.display());
            }
            ep.build().error_on_failure()
        },
    });
    #[cfg(feature = "cuda")]
    v.push(Candidate {
        name: "CUDAExecutionProvider",
        gpu: true,
        build: |_, _| ort::ep::CUDA::default().build().error_on_failure(),
    });
    #[cfg(feature = "directml")]
    v.push(Candidate {
        name: "DmlExecutionProvider",
        gpu: true,
        build: |_, _| ort::ep::DirectML::default().build().error_on_failure(),
    });
    #[cfg(feature = "migraphx")]
    v.push(Candidate {
        name: "MIGraphXExecutionProvider",
        gpu: true,
        build: |_, _| ort::ep::MIGraphX::default().build().error_on_failure(),
    });
    #[cfg(feature = "coreml")]
    v.push(Candidate {
        name: "CoreMLExecutionProvider",
        gpu: true,
        build: |_, _| ort::ep::CoreML::default().build().error_on_failure(),
    });
    #[cfg(feature = "openvino")]
    v.push(Candidate {
        name: "OpenVINOExecutionProvider",
        gpu: true,
        build: |_, _| ort::ep::OpenVINO::default().build().error_on_failure(),
    });
    v
}

/// This build has the CUDA execution provider (and so can use the NVIDIA GPU pack).
pub fn has_cuda() -> bool {
    cfg!(feature = "cuda")
}

/// Names of every provider this build can use (CPU included).
pub fn compiled_names() -> Vec<String> {
    let mut v: Vec<String> = compiled().iter().map(|c| c.name.to_string()).collect();
    v.push(CPU.to_string());
    v
}

/// Candidates to try for `mode`: `cpu` gives none (plain CPU session), `auto`/`gpu` give the GPU ones.
pub fn for_mode(mode: ProviderMode) -> Vec<Candidate> {
    match mode {
        ProviderMode::Cpu => Vec::new(),
        ProviderMode::Auto | ProviderMode::Gpu => compiled(),
    }
}

/// Short Danish description for the UI.
pub fn describe(provider: &str) -> &'static str {
    match provider {
        "TensorrtExecutionProvider" => "NVIDIA-GPU via TensorRT",
        "CUDAExecutionProvider" => "NVIDIA-GPU via CUDA",
        "DmlExecutionProvider" => "GPU via DirectML",
        "MIGraphXExecutionProvider" => "AMD-GPU via MIGraphX",
        "CoreMLExecutionProvider" => "Apple GPU/Neural Engine via CoreML",
        "OpenVINOExecutionProvider" => "Intel via OpenVINO",
        _ => "CPU",
    }
}

/// Number of physical cores (at least 1).
pub fn physical_cores() -> usize {
    num_cpus::get_physical().max(1)
}
