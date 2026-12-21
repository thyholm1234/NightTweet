// Piberguide: step by step identification of a pipit's flight call (Eng-/Skær-/Bjergpiber after Böhmer 2024,
// Skov-/Tajgapiber after Martin 2013), measured in the analysis window's spectrogram. The criteria and the tables
// live in assets/data/piber-guide.json; this file only asks, measures, calculates and compares.
import { esc } from "./common.js";
import { isNative, openUrl } from "./transport/tauri.js";

const DATA_URL = new URL("../data/piber-guide.json", import.meta.url);
let dataP = null;
const loadData = () => (dataP = dataP || fetch(DATA_URL).then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); }).catch((e) => { dataP = null; throw e; }));

const nf = (x, d = 1) => (Number.isFinite(x) ? x.toLocaleString("da-DK", { minimumFractionDigits: d, maximumFractionDigits: d }) : "–");
const plain = (x, d) => x.toLocaleString("da-DK", { minimumFractionDigits: d, maximumFractionDigits: d, useGrouping: false });
const num = (v) => { if (v == null) return NaN; const s = String(v).trim().replace(/\s/g, "").replace(",", "."); return s === "" ? NaN : Number(s); };
const DIGITS = { kHz: 2, s: 3, ms: 1, "": 0 };

/** True for a detection (or hint) of a pipit: genus Anthus, or a Danish name ending in "piber". */
export function isPipit(d) {
  if (!d) return false;
  return /^anthus\b/i.test(d.sci || "") || /piber$/i.test(String(d.label || "").trim());
}

// what "Udfyld fra målerammen" puts in each field: the frame is dragged from the start of the call to its end
const FROM_FRAME = {
  esb: { start: (m) => m.from && m.from.f / 1000, end: (m) => m.to && m.to.f / 1000, dur: (m) => (m.t1 - m.t0) * 1000 },
  st: { msf: (m) => m.from && m.from.f / 1000, t2: (m, rel) => m.from && rel(m.from.t), endf: (m) => m.to && m.to.f / 1000, t3: (m, rel) => m.to && rel(m.to.t) },
};

// ---------------------------------------------------------------- calculations
function calcEsb(v) {
  const start = num(v.start), high = num(v.high), n = num(v.nmod), dur = num(v.dur);
  const ok = start > 0 && n > 0 && dur > 0;
  return {
    v1: ok ? (dur * n) / start : NaN,
    v2: ok && high > 0 ? (dur * n * high) / start : NaN,
  };
}
function calcSt(v) {
  const msf = num(v.msf), endf = num(v.endf), t2 = num(v.t2), t3 = num(v.t3), n = num(v.nmod), a = num(v.tfirst), b = num(v.tlast), high = num(v.high);
  const dt = t3 - t2;
  const grad = Number.isFinite(msf) && Number.isFinite(endf) && Math.abs(dt) > 1e-6 ? (msf - endf) / dt : NaN;
  const mod = n > 0 && Number.isFinite(a) && Number.isFinite(b) && b > a ? ((b - a) / n) * 1000 : NaN;
  return { msf: msf > 0 ? msf : NaN, high: high > 0 ? high : NaN, grad, p1: grad * msf, mod, p2: msf * grad * mod };
}
const isComplete = (g, vals) => g.values.filter((x) => !x.optional).every((x) => Number.isFinite(vals[x.id]));

/** Which species a set of values fits: inside [min, max] for every value that was measured. */
function compare(g, table, vals) {
  return g.species.map((sp) => {
    const out = [];
    for (const x of g.values) {
      const r = table.rows[x.id] && table.rows[x.id][sp];
      if (!r || !Number.isFinite(vals[x.id])) continue;
      if (vals[x.id] < r[0] || vals[x.id] > r[2]) out.push(x.id);
    }
    // how far from the species' mean, in standard deviations where the source gives them
    let z = 0, zn = 0;
    for (const x of g.values) {
      const r = table.rows[x.id] && table.rows[x.id][sp];
      if (!r || !Number.isFinite(vals[x.id])) continue;
      const sd = r[3] || (r[2] - r[0]) / 4;
      if (sd > 0) { z += Math.abs(vals[x.id] - r[1]) / sd; zn++; }
    }
    return { sp, out, fits: out.length === 0, z: zn ? z / zn : NaN };
  });
}

// ---------------------------------------------------------------- the panel
/**
 * Mount the guide in `host`. `api` comes from the analysis window:
 *   hint            the model's best detection on the marking ({ label, sci, conf }) or null
 *   rel(t)          seconds in the file → seconds from the marking's start
 *   measure()       the measurement frame ({ t0, t1, f0, f1, from, to }) or null
 *   pick(label)     resolves with the next clicked point { t, f } (null when cancelled)
 *   setMarks(list)  draw points/lines on the spectrogram: [{ t (from marking start), f (Hz), label, short }]
 *   setBand(lo, hi) show this frequency range
 *   onUse(label)    send a species to the entry form (or null)
 */
export function mountPiberGuide(host, api) {
  const st = { data: null, group: null, step: 0, checks: {}, excl: {}, calls: [{}], cur: 0 };
  host.innerHTML = `<p class="muted small">Henter piberguiden …</p>`;
  loadData().then((d) => {
    st.data = d;
    const g = api.hint && isPipit(api.hint) ? d.groups.find((x) => x.species.some((s) => d.species[s].da.toLowerCase() === String(api.hint.label).toLowerCase())) : null;
    if (g) st.group = g.id;
    render();
  }).catch((e) => { host.innerHTML = `<p class="small" style="color:var(--red)">Piberguiden kunne ikke hentes: ${esc(e.message)}</p>`; });

  const group = () => st.data.groups.find((g) => g.id === st.group);
  const src = (id, label) => {
    const s = st.data.sources[id];
    return s ? `<a class="pg-src" href="${esc(s.url)}" target="_blank" rel="noopener" title="${esc(s.author)} (${s.year}): ${esc(s.title)}">${esc(label || s.short)} ↗</a>` : "";
  };
  const STEPS = ["Gruppe", "Tjek", "Mål", "Resultat"];

  function render() {
    const d = st.data, g = st.group ? group() : null;
    if (!g) st.step = 0;
    const nav = `<ol class="pg-steps" aria-label="Trin">${STEPS.map((s, i) => `<li><button type="button" class="pg-step${i === st.step ? " is-on" : ""}" data-pg-step="${i}"${i === st.step ? ' aria-current="step"' : ""}${!g && i > 0 ? " disabled" : ""}>${i + 1}. ${s}</button></li>`).join("")}</ol>`;
    let body = "";
    if (st.step === 0) body = stepGroup(d, g);
    else if (st.step === 1) body = stepChecks(d, g);
    else if (st.step === 2) body = stepMeasure(d, g);
    else body = stepResult(d, g);
    host.innerHTML = `<div class="pg">${nav}<div class="pg-body">${body}</div>
      <p class="pg-foot small muted">Kilder: ${src("boehmer2024", "Böhmer 2024 (Eng-, Skær-, Bjergpiber)")} · ${src("martin2013", "Martin 2013 (Skov-, Tajgapiber)")}. Kriterierne er gengivet kort – læs kilderne for metode og forbehold.</p></div>`;
    marks();
  }

  function stepGroup(d, g) {
    const hint = api.hint;
    let h = "";
    if (hint && isPipit(hint)) {
      const covered = d.groups.some((x) => x.species.some((s) => d.species[s].da.toLowerCase() === String(hint.label).toLowerCase()));
      h = `<p class="pg-hint">Modellen foreslår <b>${esc(hint.label)}</b>${Number.isFinite(hint.conf) ? ` (${Math.round(hint.conf * 100)} %)` : ""}.${covered ? " Guiden har valgt gruppen – tjek, at kaldet passer til beskrivelsen." : " Den art dækker guiden ikke; vælg en gruppe, hvis kaldet ligner."}</p>`;
    } else if (hint) h = `<p class="pg-hint muted">Modellens bedste bud her er ${esc(hint.label)} – ikke en piber. Guiden kan stadig bruges på ethvert kald.</p>`;
    return `<h3>Hvilken slags piberkald?</h3>${h}
      <p class="small muted">Vælg ud fra lyd og form. Det afgør, hvilke målinger guiden beder om.</p>
      <div class="pg-choices">${d.groups.map((x) => `<button type="button" class="pg-choice${x.id === st.group ? " is-on" : ""}" data-pg-group="${x.id}" aria-pressed="${x.id === st.group}">
        <b>${esc(x.name)}</b><span>${esc(x.hint)}</span><span class="pg-choice-src">Efter ${esc(d.sources[x.source].short)}</span></button>`).join("")}</div>
      <p class="small muted">Andre pibere (${esc(d.otherPipits.join(", "))}) er ikke med i kilderne.</p>
      ${g ? `<div class="pg-next"><button type="button" class="btn btn-sm btn-primary" data-pg-go="1">Videre: tjek optagelsen</button></div>` : ""}`;
  }

  function stepChecks(d, g) {
    const items = d.checks.map((c) => `<label class="check pg-check"><input type="checkbox" data-pg-check="${c.id}"${st.checks[c.id] ? " checked" : ""}> <span>${esc(c.text)}${c.source ? " " + src(c.source) : ""}</span></label>`).join("");
    const excl = (g.exclude || []).map((c) => `<label class="check pg-check"><input type="checkbox" data-pg-excl="${c.id}"${st.excl[c.id] ? " checked" : ""}> <span>${esc(c.text)}</span></label>`).join("");
    const anyExcl = Object.values(st.excl).some(Boolean);
    return `<h3>Tjek optagelsen</h3>
      <div class="pg-list">${items}</div>
      <div class="btn-line"><button type="button" class="btn btn-sm" data-pg-band>Vis 3–11 kHz</button></div>
      ${excl ? `<h4>Passer kaldet slet ikke til målingerne? ${src(g.source)}</h4><div class="pg-list">${excl}</div>` : ""}
      ${anyExcl ? `<p class="pg-warn">Kilden fraråder at bestemme sådan et kald ud fra tallene. Find et andet kald fra samme fugl, hvis du kan.</p>` : ""}
      ${g.aural ? `<details class="pg-more"><summary>Hvad man hører ${src(g.source)}</summary><ul>${g.aural.map((a) => `<li>${esc(a)}</li>`).join("")}</ul></details>` : ""}
      <div class="pg-next"><button type="button" class="btn btn-sm" data-pg-go="0">Tilbage</button> <button type="button" class="btn btn-sm btn-primary" data-pg-go="2">Videre: mål kaldet</button></div>`;
  }

  function stepMeasure(d, g) {
    const multi = g.id === "st";
    const v = st.calls[st.cur];
    const tabs = multi ? `<div class="pg-calls" role="group" aria-label="Kald">${st.calls.map((c, i) => `<button type="button" class="btn btn-sm${i === st.cur ? " is-on" : ""}" data-pg-call="${i}" aria-pressed="${i === st.cur}">Kald ${i + 1}${isComplete(g, calcSt(c)) ? " ✓" : ""}</button>`).join("")}${st.calls.length < 6 ? `<button type="button" class="btn btn-sm" data-pg-addcall title="Mål et kald mere fra samme fugl">+ Kald</button>` : ""}${st.calls.length > 1 ? `<button type="button" class="btn btn-sm btn-ghost" data-pg-delcall title="Fjern dette kald">Fjern</button>` : ""}</div>
      <p class="small muted">Mål helst mindst tre kald fra samme fugl – så sammenlignes gennemsnittet med kildens tabel for serier. ${src(g.source)}</p>` : "";
    const fields = g.inputs.map((x) => {
      const unit = x.unit ? ` <span class="muted">${esc(x.unit)}</span>` : "";
      const pickBtn = x.pick ? `<button type="button" class="btn btn-sm btn-icon" data-pg-pick="${x.id}" title="Klik i spektrogrammet for at sætte ${esc(x.label.toLowerCase())}" aria-label="Klik i spektrogrammet: ${esc(x.label)}">⌖</button>` : "";
      return `<div class="pg-field"><label for="pg-${x.id}">${esc(x.label)}</label>
        <span class="pg-in"><input class="input mono" id="pg-${x.id}" inputmode="decimal" autocomplete="off" data-pg-in="${x.id}" value="${esc(v[x.id] ?? "")}">${unit}${pickBtn}</span>
        <p class="pg-how small muted">${esc(x.how)}</p></div>`;
    }).join("");
    return `<h3>Mål kaldet ${src(g.source)}</h3>
      ${tabs}
      <div class="pg-frame">
        <p class="small">Træk en måleramme fra kaldets start til dets slut (fra øverst til venstre ned mod højre for et faldende kald), og hent tallene:</p>
        <button type="button" class="btn btn-sm btn-teal" data-pg-frame>Udfyld fra målerammen</button>
        <span class="small muted">Felter med ⌖ kan også sættes med et klik i spektrogrammet.</span>
      </div>
      <div class="pg-fields">${fields}</div>
      <h4>Udregnet</h4><div data-pg-derived>${derivedHtml(g, v)}</div>
      ${g.formulaNote ? `<p class="small muted">${esc(g.formulaNote)}</p>` : ""}
      <div class="pg-next"><button type="button" class="btn btn-sm" data-pg-go="1">Tilbage</button> <button type="button" class="btn btn-sm btn-primary" data-pg-go="3">Se resultatet</button></div>`;
  }

  function stepResult(d, g) {
    let vals, table, basis, perCall = "";
    if (g.id === "esb") {
      vals = calcEsb(st.calls[0]); table = g.tables[0]; basis = "ét kald";
      if (!isComplete(g, vals)) return `<h3>Resultat</h3><p class="pg-warn">Mangler målinger: udfyld startfrekvens, højeste frekvens, antal modulationer og varighed.</p><div class="pg-next"><button type="button" class="btn btn-sm" data-pg-go="2">Tilbage til målingerne</button></div>`;
    } else {
      const done = st.calls.map(calcSt).filter((c) => isComplete(g, c));
      if (!done.length) return `<h3>Resultat</h3><p class="pg-warn">Mangler målinger: mindst ét kald skal have punkt 2 og 3 med tider, antal modulationer og tiderne for første og sidste top.</p><div class="pg-next"><button type="button" class="btn btn-sm" data-pg-go="2">Tilbage til målingerne</button></div>`;
      if (done.length === 1) { vals = done[0]; table = g.tables.find((t) => t.id === "single"); basis = "ét kald"; }
      else {
        vals = {};
        for (const x of g.values) { const xs = done.map((c) => c[x.id]).filter(Number.isFinite); vals[x.id] = xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN; }
        table = g.tables.find((t) => t.id === "series"); basis = `gennemsnit af ${done.length} kald`;
        const single = g.tables.find((t) => t.id === "single");
        perCall = `<details class="pg-more"><summary>Hvert kald for sig (tabel for enkelte kald)</summary><ul>${done.map((c, i) => {
          const r = compare(g, single, c).filter((x) => x.fits).map((x) => d.species[x.sp].da);
          return `<li>Kald ${i + 1}: ${r.length ? "passer på " + esc(r.join(" og ")) : "passer ikke på nogen"}</li>`;
        }).join("")}</ul></details>`;
      }
    }
    const res = compare(g, table, vals);
    const fit = res.filter((r) => r.fits);
    const excluded = Object.values(st.excl).some(Boolean) || (g.id === "st" && vals.mod > 14);
    let verdict;
    if (excluded) verdict = `<p class="pg-verdict is-none">Bestem ikke ud fra tallene: kaldet hører til en type, kilden fraråder at måle på (se trin 2${vals.mod > 14 ? " – én modulation over 14 ms" : ""}).</p>`;
    else if (!fit.length) verdict = `<p class="pg-verdict is-none">Passer ikke på nogen af arterne i kilden. Tjek målingerne – ellers skal kaldet ikke bestemmes ud fra tallene.</p>`;
    else if (fit.length === 1) verdict = `<p class="pg-verdict is-one">Passer på <b>${esc(d.species[fit[0].sp].da)}</b> <i>${esc(d.species[fit[0].sp].sci)}</i> og ikke på ${esc(res.filter((r) => !r.fits).map((r) => d.species[r.sp].da).join(" eller "))}.</p>`;
    else {
      const best = fit.filter((r) => Number.isFinite(r.z)).sort((a, b) => a.z - b.z)[0];
      verdict = `<p class="pg-verdict is-many">Passer på ${esc(fit.map((r) => d.species[r.sp].da).join(" og "))} – tallene skiller dem ikke her.${best ? ` Nærmest gennemsnittet for ${esc(d.species[best.sp].da)}, men det er ikke nok til en bestemmelse.` : ""}</p>`;
    }
    if (g.id === "st" && basis === "ét kald" && fit.length === 1 && !excluded) verdict += `<p class="small muted">Enkeltkald kan ligge i den anden arts område. Mål gerne to kald mere fra samme fugl.</p>`;
    if (g.id === "st" && /^gennemsnit af 2/.test(basis)) verdict += `<p class="small muted">Kilden anbefaler gennemsnit af mindst tre kald.</p>`;
    const rows = g.values.filter((x) => Number.isFinite(vals[x.id]) || !x.optional).map((x) => bars(d, g, table, x, vals[x.id])).join("");
    const use = api.onUse && fit.length === 1 && !excluded ? `<div class="btn-line"><button type="button" class="btn btn-sm btn-teal" data-pg-use="${esc(d.species[fit[0].sp].da)}">Brug ${esc(d.species[fit[0].sp].da)} i indtastningen</button></div>` : "";
    return `<h3>Resultat <span class="small muted">(${esc(basis)}, ${esc(table.label.toLowerCase())})</span></h3>
      ${verdict}${use}
      <div class="pg-bars">${rows}</div>
      <p class="small muted">Søjlen er artens interval (min–maks) i kilden, stregen dens middelværdi, prikken din måling. ${table.note ? esc(table.note) : ""} ${src(g.source)}</p>
      ${perCall}
      <details class="pg-more" open><summary>Forbehold</summary><ul>${g.caveats.map((c) => `<li>${esc(c)}</li>`).join("")}</ul></details>
      <div class="pg-next"><button type="button" class="btn btn-sm" data-pg-go="2">Tilbage til målingerne</button> <button type="button" class="btn btn-sm btn-ghost" data-pg-reset>Start forfra</button></div>`;
  }

  function derivedHtml(g, v) {
    const vals = g.id === "st" ? calcSt(v) : calcEsb(v);
    const rows = g.values.filter((x) => !(g.id === "st" && (x.id === "msf" || x.id === "high"))).map((x) => `<div><dt title="${esc(x.formula)}">${esc(x.label)}</dt><dd>${nf(vals[x.id], x.id === "mod" || x.id === "grad" ? 2 : 1)}${x.unit ? " " + esc(x.unit) : ""}</dd></div>`).join("");
    const slow = g.id === "st" && vals.mod > 14;
    return `<dl class="an-dl pg-derived">${rows}</dl>${slow ? `<p class="pg-warn">Én modulation varer over 14 ms. Ifølge kilden er det en anden kaldtype, som tallene ikke gælder for.</p>` : ""}`;
  }

  /** One value: a bar per species with its min–max, its mean and the measured value. */
  function bars(d, g, table, x, v) {
    const r = table.rows[x.id]; if (!r) return "";
    let lo = Infinity, hi = -Infinity;
    for (const sp of g.species) if (r[sp]) { lo = Math.min(lo, r[sp][0]); hi = Math.max(hi, r[sp][2]); }
    if (Number.isFinite(v)) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
    const pad = (hi - lo) * 0.04 || 1; lo -= pad; hi += pad;
    const pos = (y) => ((y - lo) / (hi - lo)) * 100;
    const dg = x.id === "mod" || x.id === "grad" || x.unit === "kHz" ? 2 : x.id === "p1" || x.id === "p2" ? 0 : 2;
    return `<div class="pg-bar"><div class="pg-bar-h"><b title="${esc(x.formula)}">${esc(x.label)}</b><span class="mono">${Number.isFinite(v) ? nf(v, dg) : "ikke målt"}${x.unit ? " " + esc(x.unit) : ""}</span></div>
      ${g.species.filter((sp) => r[sp]).map((sp) => {
        const [a, m, b] = r[sp], inside = Number.isFinite(v) && v >= a && v <= b;
        return `<div class="pg-bar-row"><span class="pg-bar-sp">${esc(d.species[sp].da)}</span><span class="pg-track" role="img" aria-label="${esc(d.species[sp].da)}: ${nf(a, dg)} til ${nf(b, dg)}, middel ${nf(m, dg)}${Number.isFinite(v) ? `; din måling ${inside ? "ligger inden for" : "ligger uden for"}` : ""}">
          <i class="pg-range${inside ? " is-in" : ""}" style="left:${pos(a)}%;width:${pos(b) - pos(a)}%"></i><i class="pg-mean" style="left:${pos(m)}%"></i>${Number.isFinite(v) ? `<i class="pg-val" style="left:${pos(v)}%"></i>` : ""}</span>
          <span class="pg-bar-r mono small">${nf(a, dg)}–${nf(b, dg)}</span></div>`;
      }).join("")}</div>`;
  }

  /** The current call's points on the spectrogram. */
  function marks() {
    const g = st.group && st.step === 2 ? group() : null;
    if (!g) { api.setMarks([]); return; }
    const v = st.calls[st.cur], out = [], kHz = (k) => num(v[k]) * 1000, t = (k) => num(v[k]);
    const ok = (x) => Number.isFinite(x);
    if (g.id === "st") {
      if (ok(t("t2")) && ok(kHz("msf"))) out.push({ t: t("t2"), f: kHz("msf"), label: "Punkt 2 (startfrekvens)", short: "2" });
      if (ok(t("t3")) && ok(kHz("endf"))) out.push({ t: t("t3"), f: kHz("endf"), label: "Punkt 3 (slutfrekvens)", short: "3" });
      if (ok(t("tfirst"))) out.push({ t: t("tfirst"), label: "Top af første modulation", short: "▲1" });
      if (ok(t("tlast"))) out.push({ t: t("tlast"), label: "Top af sidste modulation", short: "▲n" });
      if (ok(kHz("high"))) out.push({ f: kHz("high"), label: "Højeste frekvens", short: "maks" });
    } else {
      if (ok(kHz("start"))) out.push({ f: kHz("start"), label: "Startfrekvens", short: "start" });
      if (ok(kHz("high"))) out.push({ f: kHz("high"), label: "Højeste frekvens", short: "maks" });
      if (ok(kHz("end"))) out.push({ f: kHz("end"), label: "Slutfrekvens", short: "slut" });
    }
    api.setMarks(out);
  }

  const setVal = (id, x, unit) => { st.calls[st.cur][id] = Number.isFinite(x) ? plain(x, DIGITS[unit] ?? 2) : ""; };

  // ---- events
  host.addEventListener("click", async (e) => {
    const b = e.target.closest("button, a"); if (!b || !st.data) return;
    if (b.matches("a.pg-src")) { if (isNative()) { e.preventDefault(); openUrl(b.href).catch(() => {}); } return; }
    const g = st.group ? group() : null;
    if (b.dataset.pgGroup) { if (st.group !== b.dataset.pgGroup) { st.group = b.dataset.pgGroup; st.calls = [{}]; st.cur = 0; st.excl = {}; } render(); return; }
    if (b.dataset.pgStep != null) { st.step = +b.dataset.pgStep; render(); return; }
    if (b.dataset.pgGo != null) { st.step = +b.dataset.pgGo; render(); host.querySelector(".pg-body")?.scrollIntoView({ block: "nearest" }); return; }
    if (b.hasAttribute("data-pg-band")) { api.setBand(3000, 11000); return; }
    if (b.dataset.pgCall != null) { st.cur = +b.dataset.pgCall; render(); return; }
    if (b.hasAttribute("data-pg-addcall")) { st.calls.push({}); st.cur = st.calls.length - 1; render(); return; }
    if (b.hasAttribute("data-pg-delcall")) { st.calls.splice(st.cur, 1); st.cur = Math.max(0, st.cur - 1); render(); return; }
    if (b.hasAttribute("data-pg-reset")) { st.calls = [{}]; st.cur = 0; st.checks = {}; st.excl = {}; st.step = 0; render(); return; }
    if (b.dataset.pgUse) { api.onUse && api.onUse(b.dataset.pgUse); return; }
    if (b.hasAttribute("data-pg-frame") && g) {
      const m = api.measure();
      if (!m) { b.insertAdjacentHTML("afterend", `<p class="pg-warn small">Ingen måleramme endnu: træk en ramme om kaldet i spektrogrammet.</p>`); return; }
      const map = FROM_FRAME[g.id];
      for (const x of g.inputs) if (map[x.id]) { const val = map[x.id](m, api.rel); if (Number.isFinite(val)) setVal(x.id, val, x.unit); }
      render(); return;
    }
    if (b.dataset.pgPick && g) {
      const x = g.inputs.find((i) => i.id === b.dataset.pgPick);
      b.classList.add("is-on");
      const p = await api.pick(x.label.toLowerCase());
      if (p) setVal(x.id, x.pick === "f" ? p.f / 1000 : api.rel(p.t), x.unit);
      render();
      // the field just set keeps the focus, so the next one is a Tab away
      host.querySelector(`[data-pg-in="${x.id}"]`)?.focus();
    }
  });
  host.addEventListener("change", (e) => {
    const c = e.target;
    if (c.dataset.pgCheck) { st.checks[c.dataset.pgCheck] = c.checked; return; }
    if (c.dataset.pgExcl) { st.excl[c.dataset.pgExcl] = c.checked; render(); host.querySelector(`[data-pg-excl="${c.dataset.pgExcl}"]`)?.focus(); return; }
  });
  // typing updates the calculation and the points on the spectrogram without redrawing the fields (focus stays put)
  host.addEventListener("input", (e) => {
    const c = e.target;
    if (!c.dataset.pgIn || !st.group) return;
    st.calls[st.cur][c.dataset.pgIn] = c.value;
    const g = group(), box = host.querySelector("[data-pg-derived]");
    if (box) box.innerHTML = derivedHtml(g, st.calls[st.cur]);
    const tab = host.querySelector(`[data-pg-call="${st.cur}"]`);
    if (tab) tab.textContent = `Kald ${st.cur + 1}${isComplete(g, calcSt(st.calls[st.cur])) ? " ✓" : ""}`;
    marks();
  });
  return { render };
}
