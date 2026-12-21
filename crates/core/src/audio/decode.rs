//! Decoding any supported file to mono f32 blocks with constant memory.
//!
//! WAV goes through [`super::wav::WavReader`] (`dsp::pcm_to_mono`, bit-identical with the browser); FLAC, MP3, AAC/M4A
//! and Ogg Vorbis through `symphonia`, packet by packet.

use super::wav::WavReader;
use crate::error::{Error, Result};
use std::fs::File;
use std::io::{BufReader, Read, Seek, SeekFrom};
use std::path::Path;
use symphonia::core::codecs::audio::{AudioDecoder, AudioDecoderOptions};
use symphonia::core::formats::probe::Hint;
use symphonia::core::formats::{FormatOptions, FormatReader, TrackType};
use symphonia::core::io::{MediaSourceStream, MediaSourceStreamOptions};
use symphonia::core::meta::MetadataOptions;

/// Largest file the engine opens (guard against nonsense headers): 64 GB.
pub const MAX_FILE_BYTES: u64 = 64 << 30;

pub trait AudioSource: Send {
    fn sample_rate(&self) -> u32;
    /// Duration in seconds, if the container says so.
    fn duration(&self) -> Option<f64>;
    /// Next block of mono samples (at most about `max` frames); empty at the end.
    fn read_mono(&mut self, max: usize) -> Result<Vec<f32>>;
    /// Skip to `seconds` from the start (approximate for compressed formats).
    fn seek(&mut self, seconds: f64) -> Result<()>;
}

/// Opens `path` by its content (the extension is only a hint).
pub fn open(path: &Path) -> Result<Box<dyn AudioSource>> {
    let meta = std::fs::metadata(path).map_err(Error::io(path))?;
    if meta.len() > MAX_FILE_BYTES {
        return Err(Error::UnsupportedFormat("filen er for stor".into()));
    }
    let mut f = File::open(path).map_err(Error::io(path))?;
    let mut head = [0u8; 12];
    let n = f.read(&mut head).map_err(Error::io(path))?;
    f.seek(SeekFrom::Start(0)).map_err(Error::io(path))?;
    if n == 12 && &head[0..4] == b"RIFF" && &head[8..12] == b"WAVE" {
        if let Ok(w) = WavReader::new(BufReader::with_capacity(1 << 20, f)) {
            return Ok(Box::new(Wav { r: w, base: 0 }));
        }
        // WAV variants our reader does not take (ADPCM, A-law …) go to symphonia
        f = File::open(path).map_err(Error::io(path))?;
    }
    let hint = {
        let mut h = Hint::new();
        if let Some(e) = path.extension().and_then(|e| e.to_str()) {
            h.with_extension(e);
        }
        h
    };
    Symphonia::open(f, hint)
}

struct Wav {
    r: WavReader<BufReader<File>>,
    base: u64,
}

impl AudioSource for Wav {
    fn sample_rate(&self) -> u32 {
        self.r.format.sample_rate
    }
    fn duration(&self) -> Option<f64> {
        Some(self.r.format.duration())
    }
    fn read_mono(&mut self, max: usize) -> Result<Vec<f32>> {
        self.r.read_mono(max)
    }
    fn seek(&mut self, seconds: f64) -> Result<()> {
        let frame = (seconds.max(0.0) * self.r.format.sample_rate as f64) as u64;
        self.r.seek_frame(frame)?;
        self.base = frame;
        Ok(())
    }
}

struct Symphonia {
    format: Box<dyn FormatReader>,
    decoder: Box<dyn AudioDecoder>,
    /// interleaved scratch buffer, reused between packets
    scratch: Vec<f32>,
    track: u32,
    rate: u32,
    frames: Option<u64>,
    pending: Vec<f32>,
    done: bool,
}

impl Symphonia {
    fn open(f: File, hint: Hint) -> Result<Box<dyn AudioSource>> {
        let unsupported = |e: symphonia::core::errors::Error| Error::UnsupportedFormat(e.to_string());
        let mss = MediaSourceStream::new(Box::new(f), MediaSourceStreamOptions::default());
        let format = symphonia::default::get_probe()
            .probe(&hint, mss, FormatOptions::default(), MetadataOptions::default())
            .map_err(unsupported)?;
        let no_track = || Error::UnsupportedFormat("ingen lydspor".into());
        let track = format.default_track(TrackType::Audio).ok_or_else(no_track)?;
        let params = track
            .codec_params
            .as_ref()
            .and_then(|p| p.audio())
            .ok_or_else(no_track)?;
        let rate = params
            .sample_rate
            .ok_or_else(|| Error::UnsupportedFormat("ukendt samplerate".into()))?;
        let decoder = symphonia::default::get_codecs()
            .make_audio_decoder(params, &AudioDecoderOptions::default())
            .map_err(unsupported)?;
        let (track, frames) = (track.id, track.num_frames);
        Ok(Box::new(Symphonia {
            track,
            rate,
            frames,
            format,
            decoder,
            scratch: Vec::new(),
            pending: Vec::new(),
            done: false,
        }))
    }

    fn next_packet(&mut self) -> Result<bool> {
        use symphonia::core::errors::Error as E;
        loop {
            let packet = match self.format.next_packet() {
                Ok(Some(p)) => p,
                Ok(None) => return Ok(false),
                Err(E::IoError(e)) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(false),
                Err(E::ResetRequired) => return Ok(false),
                Err(e) => return Err(Error::UnsupportedFormat(e.to_string())),
            };
            if packet.track_id != self.track {
                continue;
            }
            match self.decoder.decode(&packet) {
                Ok(buf) => {
                    let ch = buf.spec().channels().count().max(1);
                    buf.copy_to_vec_interleaved(&mut self.scratch);
                    let inv = 1.0 / ch as f32;
                    for frame in self.scratch.chunks_exact(ch) {
                        self.pending.push(frame.iter().sum::<f32>() * inv);
                    }
                    return Ok(true);
                }
                // a damaged packet is skipped, like browsers do
                Err(E::DecodeError(e)) => {
                    tracing::debug!("skipping damaged packet: {e}");
                    continue;
                }
                Err(e) => return Err(Error::UnsupportedFormat(e.to_string())),
            }
        }
    }
}

impl AudioSource for Symphonia {
    fn sample_rate(&self) -> u32 {
        self.rate
    }
    fn duration(&self) -> Option<f64> {
        self.frames.map(|f| f as f64 / self.rate as f64)
    }
    fn read_mono(&mut self, max: usize) -> Result<Vec<f32>> {
        while !self.done && self.pending.len() < max {
            if !self.next_packet()? {
                self.done = true;
            }
        }
        let n = self.pending.len().min(max);
        Ok(self.pending.drain(..n).collect())
    }
    fn seek(&mut self, seconds: f64) -> Result<()> {
        use symphonia::core::formats::{SeekMode, SeekTo};
        use symphonia::core::units::Time;
        if seconds <= 0.0 {
            return Ok(());
        }
        let to = self
            .format
            .seek(
                SeekMode::Accurate,
                SeekTo::Time {
                    time: Time::try_from_secs_f64(seconds)
                        .ok_or_else(|| Error::UnsupportedFormat("ugyldig tid".into()))?,
                    track_id: Some(self.track),
                },
            )
            .map_err(|e| Error::UnsupportedFormat(e.to_string()))?;
        self.decoder.reset();
        self.pending.clear();
        self.done = false;
        // the format seeks to a packet boundary at or before the target: drop the frames in between
        let mut skip = to.required_ts.get().saturating_sub(to.actual_ts.get()).max(0) as usize;
        while skip > 0 {
            if self.pending.is_empty() && !self.next_packet()? {
                break;
            }
            let n = skip.min(self.pending.len());
            self.pending.drain(..n);
            skip -= n;
        }
        Ok(())
    }
}
