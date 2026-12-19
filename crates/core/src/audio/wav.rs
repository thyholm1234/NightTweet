//! Streaming WAV reader. Samples go through `dsp::pcm_to_mono`, exactly like the browser's WAV path, so the native
//! engine sees bit-identical mono audio for WAV files.

use crate::error::{Error, Result};
use std::io::{Read, Seek, SeekFrom};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WavFormat {
    pub sample_rate: u32,
    pub channels: u16,
    pub bits: u16,
    pub is_float: bool,
    /// Bytes of sample data.
    pub data_len: u64,
}

impl WavFormat {
    pub fn frame_bytes(&self) -> usize {
        (self.bits as usize / 8) * self.channels as usize
    }
    pub fn frames(&self) -> u64 {
        self.data_len / self.frame_bytes().max(1) as u64
    }
    pub fn duration(&self) -> f64 {
        self.frames() as f64 / self.sample_rate.max(1) as f64
    }
}

pub struct WavReader<R> {
    inner: R,
    pub format: WavFormat,
    left: u64,
    buf: Vec<u8>,
}

fn u16le(b: &[u8]) -> u16 {
    u16::from_le_bytes([b[0], b[1]])
}
fn u32le(b: &[u8]) -> u32 {
    u32::from_le_bytes([b[0], b[1], b[2], b[3]])
}

impl<R: Read + Seek> WavReader<R> {
    /// Reads the header up to the start of the sample data.
    pub fn new(mut inner: R) -> Result<Self> {
        let bad = |m: &str| Error::UnsupportedFormat(format!("WAV: {m}"));
        let mut head = [0u8; 12];
        inner.read_exact(&mut head).map_err(|_| bad("for kort fil"))?;
        if &head[0..4] != b"RIFF" || &head[8..12] != b"WAVE" {
            return Err(bad("ikke en RIFF/WAVE-fil"));
        }
        let mut fmt: Option<(u16, u16, u32, u16)> = None;
        loop {
            let mut ch = [0u8; 8];
            inner.read_exact(&mut ch).map_err(|_| bad("data-blok mangler"))?;
            let size = u32le(&ch[4..8]) as u64;
            match &ch[0..4] {
                b"fmt " => {
                    if size < 16 {
                        return Err(bad("fmt-blok for kort"));
                    }
                    let mut f = vec![0u8; size as usize];
                    inner.read_exact(&mut f).map_err(|_| bad("fmt-blok afkortet"))?;
                    let mut tag = u16le(&f[0..2]);
                    if tag == 0xFFFE && f.len() >= 26 {
                        tag = u16le(&f[24..26]); // WAVE_FORMAT_EXTENSIBLE: sub-format GUID starts with the tag
                    }
                    fmt = Some((tag, u16le(&f[2..4]), u32le(&f[4..8]), u16le(&f[14..16])));
                    if size % 2 == 1 {
                        inner.seek(SeekFrom::Current(1)).map_err(|_| bad("afkortet"))?;
                    }
                }
                b"data" => {
                    let (tag, channels, sample_rate, bits) = fmt.ok_or_else(|| bad("data før fmt"))?;
                    let is_float = match (tag, bits) {
                        (1, 8 | 16 | 24 | 32) => false,
                        (3, 32 | 64) => true,
                        _ => return Err(bad(&format!("kodning {tag} med {bits} bit"))),
                    };
                    if channels == 0 || sample_rate == 0 {
                        return Err(bad("0 kanaler eller 0 Hz"));
                    }
                    // a streamed file may say 0 or 0xFFFFFFFF: then read to the end
                    let data_len = if size == 0 || size == u32::MAX as u64 {
                        let here = inner.stream_position().map_err(|_| bad("afkortet"))?;
                        let end = inner.seek(SeekFrom::End(0)).map_err(|_| bad("afkortet"))?;
                        inner.seek(SeekFrom::Start(here)).map_err(|_| bad("afkortet"))?;
                        end - here
                    } else {
                        size
                    };
                    let format = WavFormat {
                        sample_rate,
                        channels,
                        bits,
                        is_float,
                        data_len,
                    };
                    let fb = format.frame_bytes() as u64;
                    return Ok(WavReader {
                        inner,
                        left: data_len / fb * fb,
                        format,
                        buf: Vec::new(),
                    });
                }
                _ => {
                    inner
                        .seek(SeekFrom::Current((size + (size & 1)) as i64))
                        .map_err(|_| bad("afkortet blok"))?;
                }
            }
        }
    }

    /// Moves to `frame` (sample frames from the start of the data).
    pub fn seek_frame(&mut self, frame: u64) -> Result<()> {
        let fb = self.format.frame_bytes() as u64;
        let total = self.format.data_len / fb * fb;
        let off = (frame * fb).min(total);
        let consumed = total - self.left;
        let delta = off as i64 - consumed as i64;
        self.inner.seek(SeekFrom::Current(delta)).map_err(|e| Error::Io {
            path: "wav".into(),
            source: e,
        })?;
        self.left = total - off;
        Ok(())
    }

    /// Next block of at most `max_frames` mono samples; empty at the end. A file cut short simply ends early.
    pub fn read_mono(&mut self, max_frames: usize) -> Result<Vec<f32>> {
        let fb = self.format.frame_bytes();
        let want = (max_frames as u64 * fb as u64).min(self.left) as usize;
        if want == 0 {
            return Ok(Vec::new());
        }
        self.buf.resize(want, 0);
        let mut got = 0;
        while got < want {
            let n = self.inner.read(&mut self.buf[got..]).map_err(|e| Error::Io {
                path: "wav".into(),
                source: e,
            })?;
            if n == 0 {
                break;
            }
            got += n;
        }
        let got = got / fb * fb;
        self.left = if got < want { 0 } else { self.left - got as u64 };
        Ok(nattraek_dsp::pcm_to_mono(
            &self.buf[..got],
            self.format.bits as u32,
            self.format.is_float,
            self.format.channels as u32,
        ))
    }
}

/// Whole file as mono samples plus its sample rate.
pub fn read_mono_file(path: &std::path::Path) -> Result<(Vec<f32>, u32)> {
    let f = std::fs::File::open(path).map_err(Error::io(path))?;
    let mut r = WavReader::new(std::io::BufReader::new(f))?;
    let mut out = Vec::with_capacity(r.format.frames() as usize);
    loop {
        let b = r.read_mono(1 << 16)?;
        if b.is_empty() {
            break;
        }
        out.extend_from_slice(&b);
    }
    Ok((out, r.format.sample_rate))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    use std::io::Cursor;

    fn wav(channels: u16, rate: u32, bits: u16, tag: u16, data: &[u8], extra_chunk: bool) -> Vec<u8> {
        let mut v = b"RIFF\0\0\0\0WAVE".to_vec();
        if extra_chunk {
            v.extend_from_slice(b"LIST\x03\0\0\0abc\0");
        }
        v.extend_from_slice(b"fmt \x10\0\0\0");
        v.extend_from_slice(&tag.to_le_bytes());
        v.extend_from_slice(&channels.to_le_bytes());
        v.extend_from_slice(&rate.to_le_bytes());
        v.extend_from_slice(&(rate * (bits as u32 / 8) * channels as u32).to_le_bytes());
        v.extend_from_slice(&((bits / 8) * channels).to_le_bytes());
        v.extend_from_slice(&bits.to_le_bytes());
        v.extend_from_slice(b"data");
        v.extend_from_slice(&(data.len() as u32).to_le_bytes());
        v.extend_from_slice(data);
        v
    }

    #[test]
    fn stereo_16bit_with_extra_chunk() {
        let data = [0x00, 0x40, 0x00, 0x40, 0x00, 0xC0, 0x00, 0xC0, 0xFF];
        let mut r = WavReader::new(Cursor::new(wav(2, 44100, 16, 1, &data, true))).unwrap();
        assert_eq!(r.format.sample_rate, 44100);
        assert_eq!(r.format.frames(), 2);
        assert_eq!(r.read_mono(1).unwrap(), vec![0.5]);
        assert_eq!(r.read_mono(10).unwrap(), vec![-0.5]);
        assert!(r.read_mono(10).unwrap().is_empty());
    }

    #[test]
    fn rejects_garbage_and_unknown_codings() {
        assert!(WavReader::new(Cursor::new(b"not a wav file at all".to_vec())).is_err());
        assert!(WavReader::new(Cursor::new(wav(1, 8000, 8, 2, &[1, 2], false))).is_err());
        assert!(WavReader::new(Cursor::new(wav(0, 8000, 16, 1, &[1, 2], false))).is_err());
        assert!(WavReader::new(Cursor::new(b"RIFF\0\0\0\0WAVE".to_vec())).is_err());
    }

    #[test]
    fn seek() {
        let data: Vec<u8> = (0..8i16).flat_map(|v| (v * 1000).to_le_bytes()).collect();
        let mut r = WavReader::new(Cursor::new(wav(1, 8000, 16, 1, &data, false))).unwrap();
        r.read_mono(3).unwrap();
        r.seek_frame(6).unwrap();
        assert_eq!(r.read_mono(10).unwrap(), vec![6000.0 / 32768.0, 7000.0 / 32768.0]);
        r.seek_frame(1).unwrap();
        assert_eq!(r.read_mono(1).unwrap(), vec![1000.0 / 32768.0]);
    }

    #[test]
    fn truncated_data_ends_early() {
        let mut v = wav(1, 8000, 16, 1, &[0, 0x40, 0, 0x40], false);
        v.truncate(v.len() - 2);
        let mut r = WavReader::new(Cursor::new(v)).unwrap();
        assert_eq!(r.read_mono(10).unwrap(), vec![0.5]);
        assert!(r.read_mono(10).unwrap().is_empty());
    }
}
