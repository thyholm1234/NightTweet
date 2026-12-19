// Audio sources for the analyser.
//  - WavSource streams straight from the file (works for whole-night recordings of any length)
//  - Mp3Source indexes an MP3's frames and decodes only the part that is read (whole nights of any length)
//  - MemSource holds other formats (flac, ogg, m4a …) decoded whole by the browser
//  - DemoSource synthesises a night of migrating-bird calls for trying the app
import { loadEngine } from "./engine.js";

const td = new TextDecoder("latin1");

async function readBytes(file, start, len) {
  const end = Math.min(file.size, start + len);
  if (end <= start) return new Uint8Array(0);
  return new Uint8Array(await file.slice(start, end).arrayBuffer());
}

/** Open any audio file. */
export async function openAudio(file, onProgress) {
  const head = await readBytes(file, 0, 12);
  const tag = td.decode(head.subarray(0, 4)), wave = td.decode(head.subarray(8, 12));
  if ((tag === "RIFF" || tag === "RF64" || tag === "BW64") && wave === "WAVE") {
    const src = new WavSource(file);
    await src.init();
    return src;
  }
  // desktop app: a compressed file opened through Rust is decoded there, page by page, never unpacked whole
  if (file.nativeId && typeof window !== "undefined" && window.__TAURI__) {
    try { const src = new NativeSource(file); await src.init(); return src; }
    catch { /* a format only the web view can decode: unpack it below */ }
  }
  // MP3 in the browser: frames are indexed once and only the part that is read is decoded, so whole nights fit
  if (looksLikeMp3(file, head)) {
    try { const src = new Mp3Source(file); await src.init(onProgress); return src; }
    catch (err) { if (err && err.mp3Fatal) throw err; /* not a plain MPEG layer III stream: let the browser try */ }
  }
  return decodeToMemory(file, onProgress);
}

// ---------------------------------------------------------------- MP3, decoded page by page
const MP3_BITRATES = {
  1: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
const MP3_RATES = { 1: [44100, 48000, 32000], 2: [22050, 24000, 16000], 2.5: [11025, 12000, 8000] };
/** Decoder delay of MPEG layer III (the standard decoder's 529 samples), trimmed like gapless players do. */
const MP3_DECODER_DELAY = 529;
const MP3_PREROLL = 10;   // frames decoded before the wanted part: the bit reservoir reaches back a few frames

/** Header of one MPEG-1/2/2.5 layer III frame at `b[i]`, or null. */
function mp3Header(b, i) {
  if (i + 4 > b.length || b[i] !== 0xff || (b[i + 1] & 0xe0) !== 0xe0) return null;
  const ver = (b[i + 1] >> 3) & 3, layer = (b[i + 1] >> 1) & 3;
  if (ver === 1 || layer !== 1) return null;                     // reserved version, or not layer III
  const brI = b[i + 2] >> 4, srI = (b[i + 2] >> 2) & 3, pad = (b[i + 2] >> 1) & 1;
  if (brI === 0 || brI === 15 || srI === 3) return null;         // free format and invalid values are not handled
  const v = ver === 3 ? 1 : ver === 2 ? 2 : 2.5;
  const rate = MP3_RATES[v][srI], kbps = MP3_BITRATES[v === 1 ? 1 : 2][brI];
  const len = Math.floor(((v === 1 ? 144 : 72) * kbps * 1000) / rate) + pad;
  const mono = (b[i + 3] >> 6) === 3;
  return { v, rate, len, spf: v === 1 ? 1152 : 576, mono };
}

function looksLikeMp3(file, head) {
  const ext = (file.name.split(".").pop() || "").toLowerCase();
  if (ext === "mp3" || file.type === "audio/mpeg" || file.type === "audio/mp3") return true;
  return td.decode(head.subarray(0, 3)) === "ID3" || !!mp3Header(head, 0);
}

/** ID3v2 text frames (title, date, comment …) as {TDRC: "…", TYER: "…", …}. */
function parseId3(b) {
  const out = {};
  const major = b[3], flags = b[5];
  const syncsafe = (o) => ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f);
  const end = Math.min(b.length, 10 + syncsafe(6));
  let p = 10;
  if (flags & 0x40) p += major === 4 ? syncsafe(10) : 4 + ((b[10] << 24) | (b[11] << 16) | (b[12] << 8) | b[13]);   // extended header
  const text = (body) => {
    const enc = body[0], data = body.subarray(1);
    const dec = enc === 1 || enc === 2 ? new TextDecoder(enc === 2 ? "utf-16be" : "utf-16") : enc === 3 ? new TextDecoder("utf-8") : td;
    return dec.decode(data).replace(/\0+$/, "").replace(/\0/g, " ").trim();
  };
  while (major >= 3 && p + 10 <= end) {
    const id = td.decode(b.subarray(p, p + 4));
    if (!/^[A-Z0-9]{4}$/.test(id)) break;
    const size = major === 4 ? syncsafe(p + 4) : (b[p + 4] << 24) | (b[p + 5] << 16) | (b[p + 6] << 8) | b[p + 7];
    if (size <= 0 || p + 10 + size > end) break;
    const body = b.subarray(p + 10, p + 10 + size);
    if (id[0] === "T" && !out[id]) out[id] = text(body);
    else if (id === "COMM" && !out.COMM && body.length > 4) out.COMM = text(Uint8Array.of(body[0], ...body.subarray(4)));   // skips the language code
    p += 10 + size;
  }
  return out;
}

/**
 * MP3 read straight from the file: the frame positions are indexed once (a few seconds for a whole night) and
 * read(t0, t1) decodes only those frames (plus a few before, for the bit reservoir) with the browser's decoder.
 * Times follow the gapless convention: the LAME/Info header's encoder delay and the decoder's delay are skipped.
 */
export class Mp3Source {
  constructor(file) { this.file = file; this.kind = "mp3"; this.meta = {}; this.name = file.name; this.channels = 1; }

  async init(onProgress) {
    const f = this.file;
    let start = 0;
    const head = await readBytes(f, 0, 10);
    if (td.decode(head.subarray(0, 3)) === "ID3") {
      const size = ((head[6] & 0x7f) << 21) | ((head[7] & 0x7f) << 14) | ((head[8] & 0x7f) << 7) | (head[9] & 0x7f);
      start = 10 + size + (head[5] & 0x10 ? 10 : 0);
      try { this.meta.id3 = parseId3(await readBytes(f, 0, Math.min(start, 1 << 20))); } catch { /* tags are optional */ }
    }
    // index every frame; offsets fit in a Float64Array (files above 4 GB are fine)
    let offs = new Float64Array(1 << 16), n = 0, first = null;
    const CH = 8 << 20;
    let pos = start, carry = new Uint8Array(0), base = start, lastShown = 0;
    while (pos < f.size || carry.length) {
      const chunk = pos < f.size ? await readBytes(f, pos, CH) : new Uint8Array(0);
      pos += chunk.length;
      const b = new Uint8Array(carry.length + chunk.length); b.set(carry); b.set(chunk, carry.length);
      let i = 0;
      const atEnd = pos >= f.size;
      while (i + 4 <= b.length) {
        const h = mp3Header(b, i);
        // a frame counts when the next one follows it (or the file ends): stray 0xFFE bits inside tags are skipped
        const ok = h && (first ? h.rate === first.rate && h.v === first.v : true) &&
          (i + h.len + 4 <= b.length ? !!mp3Header(b, i + h.len) : atEnd && i + h.len <= b.length + 128);
        if (!ok) {
          if (h && !atEnd && i + h.len + 4 > b.length) break;    // the next header is in the next chunk
          if (!first && base + i - start > 1 << 20) throw new Error("not mp3");
          i++; continue;
        }
        if (!first) first = h;
        if (n === offs.length) { const o = new Float64Array(n * 2); o.set(offs); offs = o; }
        offs[n++] = base + i;
        i += h.len;
      }
      carry = atEnd ? new Uint8Array(0) : b.subarray(i);
      base += i;
      if (atEnd) break;
      if (onProgress && pos - lastShown > 32 << 20) { lastShown = pos; onProgress(`Læser mp3-filen … ${Math.round((pos / f.size) * 100)} %`); }
    }
    if (!first || n < 2) throw new Error("not mp3");
    // Xing/Info header (first frame carries no audio) with LAME's encoder delay and padding
    let delay = 0, padding = 0;
    const f0 = await readBytes(f, offs[0], first.len);
    const side = first.v === 1 ? (first.mono ? 17 : 32) : (first.mono ? 9 : 17);
    const tag = td.decode(f0.subarray(4 + side, 8 + side));
    if (tag === "Xing" || tag === "Info") {
      const x = 4 + side, fl = (f0[x + 4] << 24) | (f0[x + 5] << 16) | (f0[x + 6] << 8) | f0[x + 7];
      let lame = x + 8 + (fl & 1 ? 4 : 0) + (fl & 2 ? 4 : 0) + (fl & 4 ? 100 : 0) + (fl & 8 ? 4 : 0);
      if (/^[A-Za-z]{4}/.test(td.decode(f0.subarray(lame, lame + 4))) && lame + 24 <= f0.length) {
        delay = (f0[lame + 21] << 4) | (f0[lame + 22] >> 4);
        padding = ((f0[lame + 22] & 0x0f) << 8) | f0[lame + 23];
      }
      offs = offs.subarray(1); n -= 1;
    }
    this.offs = offs.subarray(0, n);
    this.frames = n;
    this.spf = first.spf;
    this.sampleRate = first.rate;
    this.lead = delay + MP3_DECODER_DELAY;
    const total = n * first.spf - this.lead - (padding ? Math.max(0, padding - MP3_DECODER_DELAY) : 0);
    this.duration = Math.max(0, total) / first.rate;
    this.format = `MP3 (${first.rate / 1000} kHz, læses bid for bid)`;
    this.ctx = new (window.OfflineAudioContext || window.webkitOfflineAudioContext)(1, 1, first.rate);
  }

  async read(t0, t1) {
    const sr = this.sampleRate;
    const a = Math.max(0, Math.floor(t0 * sr)), b = Math.min(Math.round(this.duration * sr), Math.ceil(t1 * sr));
    if (b <= a) return new Float32Array(0);
    // stream positions (decoded samples counted from the first audio frame)
    const s0 = a + this.lead, s1 = b + this.lead;
    const k0 = Math.floor(s0 / this.spf), k1 = Math.min(this.frames - 1, Math.floor((s1 - 1) / this.spf) + 1);
    const kp = Math.max(0, k0 - MP3_PREROLL);
    const end = k1 + 1 < this.frames ? this.offs[k1 + 1] : this.file.size;
    const bytes = await this.file.slice(this.offs[kp], end).arrayBuffer();
    let audio;
    try { audio = await this.ctx.decodeAudioData(bytes); }
    catch { throw new Error(`MP3-filen kunne ikke afkodes omkring ${Math.floor(t0 / 60)}:${String(Math.floor(t0 % 60)).padStart(2, "0")}.`); }
    const out = new Float32Array(b - a);
    const skip = s0 - kp * this.spf;
    const nch = audio.numberOfChannels;
    for (let c = 0; c < nch; c++) {
      const d = audio.getChannelData(c);
      const m = Math.min(out.length, d.length - skip);
      for (let i = 0; i < m; i++) out[i] += d[skip + i] / nch;
    }
    return out;
  }
}

/** A compressed file read by the desktop app's engine: only the part on screen is decoded (in Rust). */
export class NativeSource {
  constructor(file) { this.file = file; this.kind = "native"; this.meta = {}; this.name = file.name; this.channels = 1; }
  async init() {
    const info = await window.__TAURI__.core.invoke("audio_info", { id: this.file.nativeId });
    this.sampleRate = info.sample_rate; this.duration = info.duration;
    this.format = `${(this.name.split(".").pop() || "lyd").toUpperCase()} (${info.sample_rate / 1000} kHz, læses af motoren)`;
  }
  async read(t0, t1) {
    const a = Math.max(0, t0), b = Math.min(this.duration, t1);
    if (b <= a) return new Float32Array(0);
    const res = await window.__TAURI__.core.invoke("audio_read", { id: this.file.nativeId, t0: a, t1: b });
    const ab = res instanceof ArrayBuffer ? res : new Uint8Array(res).buffer;
    return new Float32Array(ab);
  }
}

// ---------------------------------------------------------------- WAV
export class WavSource {
  constructor(file) { this.file = file; this.kind = "wav"; this.meta = {}; this.name = file.name; }

  async init() {
    const f = this.file;
    let pos = 12, fmt = null, dataOff = 0, dataLen = 0, ds64Data = 0;
    while (pos + 8 <= f.size) {
      const h = await readBytes(f, pos, 8);
      const id = td.decode(h.subarray(0, 4));
      let size = new DataView(h.buffer).getUint32(4, true);
      const body = pos + 8;
      if (id === "ds64") {
        const b = await readBytes(f, body, 28);
        const dv = new DataView(b.buffer);
        ds64Data = dv.getUint32(8, true) + dv.getUint32(12, true) * 2 ** 32;
      } else if (id === "fmt ") {
        const b = await readBytes(f, body, Math.min(size, 40));
        const dv = new DataView(b.buffer);
        let format = dv.getUint16(0, true);
        const channels = dv.getUint16(2, true), sampleRate = dv.getUint32(4, true), bits = dv.getUint16(14, true);
        if (format === 0xfffe && b.length >= 26) format = dv.getUint16(24, true);
        fmt = { format, channels, sampleRate, bits };
      } else if (id === "data") {
        dataOff = body;
        dataLen = size === 0xffffffff || size === 0 || body + size > f.size ? (ds64Data || f.size - body) : size;
        dataLen = Math.min(dataLen, f.size - body);
        if (fmt) break; // fmt normally comes first; metadata after data is read below
        size = dataLen;
      } else if (id === "LIST") {
        const b = await readBytes(f, body, Math.min(size, 65536));
        if (td.decode(b.subarray(0, 4)) === "INFO") {
          let p = 4;
          while (p + 8 <= b.length) {
            const sid = td.decode(b.subarray(p, p + 4));
            const sl = new DataView(b.buffer, b.byteOffset + p + 4, 4).getUint32(0, true);
            const txt = new TextDecoder("utf-8").decode(b.subarray(p + 8, p + 8 + sl)).replace(/\0+$/, "").trim();
            this.meta[sid] = txt;
            p += 8 + sl + (sl & 1);
          }
        }
      } else if (id === "bext") {
        const b = await readBytes(f, body, Math.min(size, 360));
        this.meta.bextDate = td.decode(b.subarray(320, 330)).replace(/\0/g, "").trim();
        this.meta.bextTime = td.decode(b.subarray(330, 338)).replace(/\0/g, "").trim();
        this.meta.bextDesc = td.decode(b.subarray(0, 256)).replace(/\0[\s\S]*$/, "").trim();
      } else if (id === "guan") {
        const b = await readBytes(f, body, Math.min(size, 65536));
        this.meta.guano = new TextDecoder("utf-8").decode(b);
      }
      pos = body + size + (size & 1);
    }
    if (!fmt || !dataOff) throw new Error("WAV-filen mangler lyddata eller formatoplysninger.");
    if (![1, 3].includes(fmt.format)) throw new Error(`WAV-format ${fmt.format} understøttes ikke (kun PCM og float).`);
    // metadata chunks placed after the audio data (common for recorders)
    if (pos < dataOff + dataLen) {
      let p2 = dataOff + dataLen + (dataLen & 1);
      while (p2 + 8 <= f.size && p2 < f.size) {
        const h = await readBytes(f, p2, 8);
        const id = td.decode(h.subarray(0, 4));
        const size = new DataView(h.buffer).getUint32(4, true);
        if (id === "guan") this.meta.guano = new TextDecoder("utf-8").decode(await readBytes(f, p2 + 8, Math.min(size, 65536)));
        if (id === "LIST") {
          const b = await readBytes(f, p2 + 8, Math.min(size, 65536));
          if (td.decode(b.subarray(0, 4)) === "INFO") {
            let p = 4;
            while (p + 8 <= b.length) {
              const sid = td.decode(b.subarray(p, p + 4));
              const sl = new DataView(b.buffer, b.byteOffset + p + 4, 4).getUint32(0, true);
              this.meta[sid] = new TextDecoder("utf-8").decode(b.subarray(p + 8, p + 8 + sl)).replace(/\0+$/, "").trim();
              p += 8 + sl + (sl & 1);
            }
          }
        }
        if (!size) break;
        p2 += 8 + size + (size & 1);
      }
    }
    this.fmt = fmt;
    this.sampleRate = fmt.sampleRate;
    this.channels = fmt.channels;
    this.frameBytes = (fmt.bits / 8) * fmt.channels;
    this.dataOff = dataOff;
    this.frames = Math.floor(dataLen / this.frameBytes);
    this.duration = this.frames / this.sampleRate;
    this.format = `WAV ${fmt.bits}-bit${fmt.format === 3 ? " float" : ""}, ${fmt.channels === 1 ? "mono" : fmt.channels + " kanaler"}`;
    this.engine = await loadEngine();
  }

  /** Mono samples between t0 and t1 seconds. */
  async read(t0, t1) {
    const f0 = Math.max(0, Math.floor(t0 * this.sampleRate));
    const f1 = Math.min(this.frames, Math.ceil(t1 * this.sampleRate));
    if (f1 <= f0) return new Float32Array(0);
    const bytes = await readBytes(this.file, this.dataOff + f0 * this.frameBytes, (f1 - f0) * this.frameBytes);
    return this.engine.pcmToMono(bytes, this.fmt.bits, this.fmt.format === 3, this.channels);
  }
}

// ---------------------------------------------------------------- other formats
const TOO_LONG = "Hele nætter kan åbnes som WAV eller MP3, som læses bid for bid; flac, ogg og m4a skal pakkes helt ud i hukommelsen.";
async function decodeToMemory(file, onProgress) {
  const rate = 48000;
  if (file.size > 400 * 1024 * 1024) {
    throw new Error(TOO_LONG);
  }
  onProgress && onProgress("Pakker lyden ud …");
  const buf = await file.arrayBuffer();
  const Ctx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const ctx = new Ctx(1, 1, rate);
  let audio;
  // the browser unpacks everything at once: a long night in flac/ogg/m4a can be more than it will hold
  try { audio = await ctx.decodeAudioData(buf); }
  catch { throw new Error(`${file.name} kunne ikke pakkes ud. Enten er filen beskadiget, eller den er for lang til at blive pakket helt ud i browseren. ${TOO_LONG}`); }
  let mono;
  if (audio.numberOfChannels === 1) mono = audio.getChannelData(0);
  else {
    mono = new Float32Array(audio.length);
    for (let c = 0; c < audio.numberOfChannels; c++) {
      const d = audio.getChannelData(c);
      for (let i = 0; i < d.length; i++) mono[i] += d[i] / audio.numberOfChannels;
    }
  }
  const src = new MemSource(mono, audio.sampleRate, file.name);
  src.file = file;
  src.format = `${(file.name.split(".").pop() || "lyd").toUpperCase()} (udpakket til ${audio.sampleRate / 1000} kHz)`;
  return src;
}

export class MemSource {
  constructor(samples, sampleRate, name) {
    this.kind = "memory"; this.samples = samples; this.sampleRate = sampleRate; this.name = name;
    this.duration = samples.length / sampleRate; this.meta = {}; this.channels = 1;
  }
  async read(t0, t1) {
    const a = Math.max(0, Math.floor(t0 * this.sampleRate)), b = Math.min(this.samples.length, Math.ceil(t1 * this.sampleRate));
    return b > a ? this.samples.slice(a, b) : new Float32Array(0);
  }
}

/** Several recordings played back to back as one continuous recording. Parts with another sample rate are resampled. */
export class ConcatSource {
  constructor(srcs) {
    this.kind = "concat"; this.channels = 1;
    this.sampleRate = srcs[0].sampleRate;
    let off = 0;
    this.parts = srcs.map((src) => { const p = { src, offset: off, duration: src.duration }; off += src.duration; return p; });
    this.duration = off;
    this.meta = srcs[0].meta || {};
    this.name = `${srcs[0].name} + ${srcs.length - 1} filer`;
    this.format = `${srcs.length} filer i forlængelse`;
    let h = 5381; for (const x of srcs) for (const c of `${x.name}|${x.file ? x.file.size : 0};`) h = ((h * 33) ^ c.charCodeAt(0)) >>> 0;
    this.key = `concat:${srcs.length}:${h.toString(36)}`;
  }
  async read(t0, t1) {
    const out = [];
    for (const p of this.parts) {
      const a = Math.max(t0, p.offset), b = Math.min(t1, p.offset + p.duration);
      if (b <= a) continue;
      let x = await p.src.read(a - p.offset, b - p.offset);
      if (p.src.sampleRate !== this.sampleRate && x.length) {
        const n = Math.round(x.length * this.sampleRate / p.src.sampleRate), y = new Float32Array(n), r = (x.length - 1) / Math.max(1, n - 1);
        for (let i = 0; i < n; i++) { const f = i * r, k = Math.floor(f), g = f - k; y[i] = x[k] * (1 - g) + (x[Math.min(k + 1, x.length - 1)]) * g; }
        x = y;
      }
      out.push(x);
    }
    let len = 0; for (const x of out) len += x.length;
    const all = new Float32Array(len); let o = 0;
    for (const x of out) { all.set(x, o); o += x.length; }
    return all;
  }
}

// ---------------------------------------------------------------- demo night
function hash(n) { let x = Math.imul(n ^ 0x9e3779b9, 0x85ebca6b); x ^= x >>> 13; x = Math.imul(x, 0xc2b2ae35); x ^= x >>> 16; return (x >>> 0) / 4294967296; }
const DEMO_TYPES = [
  // [name, f0, f1, duration, harmonic]
  ["Rødvingedrossel", 7800, 6200, 0.38, 0],
  ["Sangdrossel", 6800, 5200, 0.12, 0],
  ["Solsort", 8600, 7600, 0.30, 0],
  ["Vandrikse", 2400, 1900, 0.45, 1],
  ["Hjejle", 3300, 2700, 0.35, 1],
  ["Rødhals", 8200, 7900, 0.25, 0],
];

export class DemoSource {
  constructor() {
    this.kind = "demo"; this.name = "demo_nat_20261014_182100.wav"; this.sampleRate = 24000; this.channels = 1;
    this.duration = 13.6 * 3600; this.meta = { demo: true }; this.format = "Demo – syntetisk natoptagelse";
  }
  /** Synthetic calls are placed deterministically in 2.5-second slots. */
  events(t0, t1) {
    const out = [];
    for (let b = Math.floor(t0 / 2.5) - 1; b <= Math.ceil(t1 / 2.5); b++) {
      if (b < 0) continue;
      const busy = 0.22 + 0.18 * Math.sin(b / 1100) + (hash(Math.floor(b / 400) * 7 + 1) > 0.7 ? 0.2 : 0);
      if (hash(b * 3 + 11) < busy) {
        const k = Math.floor(hash(b * 5 + 7) * DEMO_TYPES.length);
        out.push({ t: b * 2.5 + hash(b * 13 + 3) * 2.0, type: DEMO_TYPES[k], amp: 0.05 + hash(b * 17 + 5) * 0.2 });
      }
    }
    return out;
  }
  async read(t0, t1) {
    const sr = this.sampleRate;
    const a = Math.max(0, Math.floor(t0 * sr)), b = Math.min(Math.floor(this.duration * sr), Math.ceil(t1 * sr));
    const n = Math.max(0, b - a), out = new Float32Array(n);
    let lp = 0, lp2 = 0;
    for (let i = 0; i < n; i++) {
      const w = hash(a + i) * 2 - 1;
      lp += 0.02 * (w - lp); lp2 += 0.3 * (w - lp2);
      out[i] = 0.004 * w + 0.03 * lp + 0.004 * lp2;
    }
    // wind gusts (low rumble)
    for (const ev of this.events(t0, t1)) {
      const [, f0, f1, dur, harm] = ev.type;
      const s0 = Math.floor(ev.t * sr) - a, len = Math.floor(dur * sr);
      let ph = 0;
      for (let j = 0; j < len; j++) {
        const i = s0 + j;
        const p = j / len;
        const f = f0 + (f1 - f0) * p;
        ph += (2 * Math.PI * f) / sr;
        if (i < 0 || i >= n) continue;
        const env = Math.sin(Math.PI * p) ** 2 * ev.amp;
        out[i] += env * (Math.sin(ph) + (harm ? 0.45 * Math.sin(2 * ph) + 0.2 * Math.sin(3 * ph) : 0));
      }
    }
    return out;
  }
}

// ---------------------------------------------------------------- start time
const pad = (n) => String(n).padStart(2, "0");
/** Work out when the recording started: metadata → file name → file date. */
export function detectStart(src) {
  const whole = src;
  if (src.parts) src = src.parts[0].src;   // a concatenation starts when its first file starts
  const m = src.meta || {};
  const tryDate = (y, mo, d, h, mi, s) => {
    const dt = new Date(+y, +mo - 1, +d, +h, +mi, +(s || 0));
    return isNaN(dt) || +y < 1990 ? null : dt;
  };
  if (m.demo) return { date: new Date(2026, 9, 14, 18, 21, 0), source: "demo" };
  if (m.guano) {
    const g = /Timestamp:\s*(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})/.exec(m.guano);
    if (g) { const d = tryDate(g[1], g[2], g[3], g[4], g[5], g[6]); if (d) return { date: d, source: "metadata (GUANO)" }; }
  }
  if (m.bextDate && m.bextTime) {
    const a = /(\d{4})\D(\d{2})\D(\d{2})/.exec(m.bextDate), b = /(\d{2})\D(\d{2})\D(\d{2})/.exec(m.bextTime);
    if (a && b) { const d = tryDate(a[1], a[2], a[3], b[1], b[2], b[3]); if (d) return { date: d, source: "metadata (BWF)" }; }
  }
  const comment = [m.ICMT, m.bextDesc, m.INAM].filter(Boolean).join(" ");
  const am = /(\d{2}):(\d{2}):(\d{2})\s+(\d{2})\/(\d{2})\/(\d{4})/.exec(comment); // AudioMoth style
  if (am) { const d = tryDate(am[6], am[5], am[4], am[1], am[2], am[3]); if (d) return { date: d, source: "metadata (kommentar)" }; }
  if (m.ICRD) {
    const c = /(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/.exec(m.ICRD);
    if (c) { const d = tryDate(c[1], c[2], c[3], c[4], c[5], c[6]); if (d) return { date: d, source: "metadata (ICRD)" }; }
  }
  // MP3 tags: ID3v2.4 TDRC "2020-10-10T19:05", or ID3v2.3 TYER + TDAT (DDMM) + TIME (HHMM)
  const id3 = m.id3 || {};
  if (id3.TDRC || id3.TDOR) {
    const c = /(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/.exec(id3.TDRC || id3.TDOR);
    if (c) { const d = tryDate(c[1], c[2], c[3], c[4], c[5], c[6]); if (d) return { date: d, source: "metadata (ID3)" }; }
  }
  if (id3.TYER && /^\d{4}$/.test(id3.TDAT || "") && /^\d{4}$/.test(id3.TIME || "")) {
    const d = tryDate(id3.TYER, id3.TDAT.slice(2), id3.TDAT.slice(0, 2), id3.TIME.slice(0, 2), id3.TIME.slice(2));
    if (d) return { date: d, source: "metadata (ID3)" };
  }
  const name = src.name || "";
  let f = /(20\d{2})(\d{2})(\d{2})[_T\- ]?(\d{2})(\d{2})(\d{2})/.exec(name);
  if (f) { const d = tryDate(f[1], f[2], f[3], f[4], f[5], f[6]); if (d) return { date: d, source: "filnavn" }; }
  f = /(20\d{2})-(\d{2})-(\d{2})[ _T](\d{2})[-:.h]?(\d{2})[-:.m]?(\d{2})?/.exec(name);
  if (f) { const d = tryDate(f[1], f[2], f[3], f[4], f[5], f[6]); if (d) return { date: d, source: "filnavn" }; }
  // only a date (in the name, or in the tags): the night is right, the clock time is a guess the user should set
  const dateOnly = dateFromName(name, tagYear(m)) || dateFromTags(m);
  if (dateOnly) return { date: dateOnly, source: "kun dato – ret klokkeslættet", guess: true };
  if (src.file && src.file.lastModified) {
    return { date: new Date(src.file.lastModified - src.duration * 1000), source: "filens ændringstid – tjek den", guess: true };
  }
  const now = new Date();
  return { date: new Date(now.getFullYear(), now.getMonth(), now.getDate(), 18, 0, 0), source: "ukendt – sæt selv", guess: true };
}

/** The year a recording's tags give (ID3 TYER/TDRC, RIFF ICRD), or 0. */
function tagYear(m) {
  const y = /^(\d{4})/.exec((m.id3 && (m.id3.TDRC || m.id3.TYER || m.id3.TDOR)) || m.ICRD || "");
  return y ? +y[1] : 0;
}
/** A full date in the tags without a clock time (ID3 TDRC "2020-10-10", TYER + TDAT). */
function dateFromTags(m) {
  const id3 = m.id3 || {};
  const c = /^(\d{4})-(\d{2})-(\d{2})$/.exec(id3.TDRC || id3.TDOR || m.ICRD || "");
  if (c) return eveningOf(+c[1], +c[2], +c[3]);
  if (id3.TYER && /^\d{4}$/.test(id3.TDAT || "")) return eveningOf(+id3.TYER, +id3.TDAT.slice(2), +id3.TDAT.slice(0, 2));
  return null;
}
/**
 * A date in a file name without a clock time: "20201010", "2020-10-10", or six digits ("101020") when the tags'
 * year says how to read them (DDMMYY or YYMMDD). Recordings of a night start in the evening, so 18:00 is used.
 */
function dateFromName(name, year) {
  let f = /(?:^|\D)(20\d{2})[-_.]?(\d{2})[-_.]?(\d{2})(?!\d)/.exec(name);
  if (f) return eveningOf(+f[1], +f[2], +f[3]);
  if (!year) return null;
  for (const g of name.matchAll(/(?:^|\D)(\d{2})(\d{2})(\d{2})(?!\d)/g)) {
    const [a, b, c] = [+g[1], +g[2], +g[3]];
    if (2000 + c === year) { const d = eveningOf(year, b, a); if (d) return d; }   // DDMMYY
    if (2000 + a === year) { const d = eveningOf(year, b, c); if (d) return d; }   // YYMMDD
  }
  return null;
}
function eveningOf(y, mo, d) {
  if (y < 1990 || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const dt = new Date(y, mo - 1, d, 18, 0, 0);
  return dt.getMonth() === mo - 1 ? dt : null;
}

export function recordingKey(src) {
  return src.key ? src.key : src.kind === "demo" ? "demo" : `${src.name}|${src.file ? src.file.size : 0}`;
}
export { pad };
