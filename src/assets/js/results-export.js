// Result files made in the browser (same layouts as `nattraek analyse --format …`).
// A detection here is {t, dur, label, sci, conf, m}; `t` is seconds from the start of the file.
const tab = (s) => String(s ?? "").replace(/[\t\r\n]+/g, " ");
const csv = (s) => { s = String(s ?? ""); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };

export const FORMATS = {
  csv: { ext: "csv", label: "CSV", type: "text/csv;charset=utf-8" },
  raven: { ext: "selections.txt", label: "Raven-valgtabel", type: "text/plain;charset=utf-8" },
  audacity: { ext: "labels.txt", label: "Audacity-labels", type: "text/plain;charset=utf-8" },
  ebird: { ext: "ebird.csv", label: "eBird Record Format", type: "text/csv;charset=utf-8" },
};

const p2 = (n) => String(n).padStart(2, "0");

/**
 * @param {string} format csv | raven | audacity | ebird  @param {string} file audio file name
 * @param {{lowHz?:number, highHz?:number, start?:Date, duration?:number, lat?:number, lon?:number, place?:string}} o
 */
export function render(format, file, dets, { lowHz = 0, highHz = 12000, start = null, duration = 0, lat = null, lon = null, place = "" } = {}) {
  const rows = [...dets].sort((a, b) => a.t - b.t);
  if (format === "csv") {
    return ["file,start_s,end_s,species,common_name,confidence,model",
      ...rows.map((d) => [csv(file), d.t.toFixed(3), (d.t + (d.dur || 3)).toFixed(3), csv(d.sci), csv(d.label), d.conf.toFixed(4), csv(d.m)].join(","))].join("\n") + "\n";
  }
  if (format === "raven") {
    return ["Selection\tView\tChannel\tBegin File\tBegin Time (s)\tEnd Time (s)\tLow Freq (Hz)\tHigh Freq (Hz)\tCommon Name\tSpecies\tConfidence\tModel",
      ...rows.map((d, i) => [i + 1, "Spectrogram 1", 1, tab(file), d.t.toFixed(3), (d.t + (d.dur || 3)).toFixed(3), Math.round(lowHz), Math.round(highHz), tab(d.label), tab(d.sci), d.conf.toFixed(4), tab(d.m)].join("\t"))].join("\n") + "\n";
  }
  if (format === "audacity") {
    return rows.map((d) => `${d.t.toFixed(6)}\t${(d.t + (d.dur || 3)).toFixed(6)}\t${tab(d.label)} (${Math.round(d.conf * 100)} %)`).join("\n") + "\n";
  }
  if (format === "ebird") {
    // eBird Record Format (Extended), no header: one line per species for the recording as one stationary checklist.
    // eBird matches species on the scientific name (Genus + Species); the common name is the one shown here.
    const by = new Map();
    for (const d of rows) {
      if (!d.sci || d.nb) continue;
      const b = by.get(d.sci) || { label: d.label, n: 0, best: 0, models: new Set() };
      b.n += 1; b.best = Math.max(b.best, d.conf); if (d.m) b.models.add(d.m);
      by.set(d.sci, b);
    }
    const at = start instanceof Date && !isNaN(start) ? start : null;
    const date = at ? `${p2(at.getMonth() + 1)}/${p2(at.getDate())}/${at.getFullYear()}` : "";
    const time = at ? `${p2(at.getHours())}:${p2(at.getMinutes())}` : "";
    const mins = duration ? Math.max(1, Math.round(duration / 60)) : "";
    return [...by].map(([sci, b]) => {
      const [genus, ...rest] = sci.split(" ");
      return [csv(b.label), csv(genus), csv(rest.join(" ")), b.n,
        csv(`Nattræk: ${b.n} fund i ${file}, højeste sikkerhed ${Math.round(b.best * 100)} % (${[...b.models].join(", ")})`),
        csv(place || "Nattræk-optagelse"), lat ?? "", lon ?? "", date, time, "", "", "Stationary", 1, mins, "N", "", "",
        csv(`Natoptagelse analyseret med Nattræk (${file}). Antal = antal fund, ikke antal fugle.`)].join(",");
    }).join("\n") + "\n";
  }
  throw new Error("Ukendt format: " + format);
}

export function fileName(src, format) {
  const base = String(src && src.name || "optagelse").replace(/\.[^.]+$/, "").replace(/[^\w.-]+/g, "_");
  return `${base}.${FORMATS[format].ext}`;
}
