// Judges GO detectors on the same audio, fed as the app feeds them.
//   node tools/listen-bench/eval.mjs demo/bench/fixtures demo/bench/beds public/listen.js [other.js ...] [--misses] [--bed=clang+0]
// Fixtures come from gen_tts.mjs, beds from beds.mjs; keep both out of git (demo/ is ignored).
// With two or more detectors, the first is the baseline the others are compared with.
// 1. Real GOs: every GO/START clip in every bed at several levels over it. The detector
//    starts 3 s before the word, as when the app opens the mic and you then shout.
//    hit = fires during the word or within 1 s after; early = fires before it; miss = neither.
// 2. False starts: each whole bed through one detector, fires per minute (none should).
import { readdirSync, readFileSync } from 'node:fs';
import { join, basename, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { SR, FFT, rng, decode, readRaw, rms, activeRms, span, frames } from './audio.mjs';

const require = createRequire(import.meta.url);
const [fixtures, bedsDir, ...detPaths] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const dets = detPaths.map((p) => ({ name: basename(p).replace(/\.js$/, ''), mod: require(resolve(p)) }));
const BEDS = ['room', 'hvac', 'babble', 'music', 'clang'];
const SNRS = [20, 10, 5, 0];
const LEAD = 3;
const beds = Object.fromEntries([...BEDS, 'decoys'].map((b) => [b, readRaw(join(bedsDir, b + '.f32'))]));
const gos = readdirSync(join(fixtures, 'go')).filter((f) => f.endsWith('.wav')).sort()
  .map((f) => { const x = decode(join(fixtures, 'go', f)); return { name: f.replace(/\.wav$/, ''), x, span: span(x), level: activeRms(x) }; });

// Fire events from a run of frames. The first detector keeps "fire" true while the shout lasts,
// so an event is a rising edge, and anything within 1 s of the last event is the same one.
// Detectors either read AnalyserNode-style frames (frame) or take raw samples (push).
function run(mod, fr, x) {
  const d = mod.create(SR, FFT);
  const events = [];
  const words = [];
  let was = false;
  const feed = d.push
    ? (function* () {
        const CH = Math.round(SR * 0.03);
        for (let i = 0; i + CH <= x.length; i += CH) yield { out: d.push(x.subarray(i, i + CH)), t: (i + CH) / SR * 1000 };
      })()
    : (function* () { for (const f of fr) yield { out: d.frame(f.spec, f.wave, f.t), t: f.t }; })();
  for (const { out, t } of feed) {
    const f = { t };
    if (out.word) words.push({ t: f.t, ...out.word });
    if (out.fire && !was && !(events.length && f.t - events[events.length - 1].t < 1000)) events.push({ t: f.t, word: out.word });
    was = !!out.fire;
  }
  events.words = words;
  return events;
}

const r = rng(11);
const pos = {};
for (const det of dets) pos[det.name] = {};
const missed = Object.fromEntries(dets.map((d) => [d.name, []]));
const trials = [];   // per trial: did each detector hit

for (const bed of BEDS) {
  const noise = beds[bed];
  const bedLevel = rms(noise);
  for (const snr of SNRS) {
    for (const det of dets) pos[det.name][bed + snr] = { hit: 0, early: 0, miss: 0 };
    for (const go of gos) {
      const len = Math.round((LEAD + 3) * SR);
      const off = Math.floor(r() * (noise.length - len));
      const x = noise.slice(off, off + len);
      const g = bedLevel * Math.pow(10, snr / 20) / go.level;
      const at = Math.round(LEAD * SR);
      for (let i = 0; i < go.x.length && at + i < len; i++) x[at + i] += go.x[i] * g;
      const on = (LEAD + go.span[0]) * 1000, off2 = (LEAD + go.span[1]) * 1000;
      const fr = frames(x);
      const row = { id: `${bed}${snr >= 0 ? '+' : ''}${snr} ${go.name}` };
      trials.push(row);
      for (const det of dets) {
        const ev = run(det.mod, fr, x);
        const cell = pos[det.name][bed + snr];
        const first = ev[0];
        if (first && first.t < on - 50) cell.early++;
        else if (first && first.t <= off2 + 1000) { cell.hit++; row[det.name] = true; }
        else {
          cell.miss++;
          const near = ev.words.filter((w) => w.t > on - 1500 && w.t < off2 + 1500)
            .map((w) => `${w.ok ? "OK" : "no"} t=${Math.round(w.t)} syl=${w.syllables} v=${Math.round(w.voicedMs)} pk=${Math.round(w.peak)}${w.stand != null ? " st=" + Math.round(w.stand) + " tr=" + w.trough.toFixed(2) + " rise=" + Math.round(w.rise) : ""}`).join(',');
          missed[det.name].push(`${bed}${snr >= 0 ? '+' : ''}${snr} ${go.name} [${near || 'no word'}]`);
        }
      }
    }
  }
}

const pad = (s, n) => String(s).padEnd(n);
console.log(`REAL GOs: ${gos.length} GO/START clips per cell, as hit / early / miss\n`);
console.log(pad('bed', 8) + pad('level', 7) + dets.map((d) => pad(d.name, 16)).join(''));
for (const bed of BEDS) for (const snr of SNRS) {
  console.log(pad(bed, 8) + pad((snr >= 0 ? '+' : '') + snr + ' dB', 7) + dets.map((d) => {
    const c = pos[d.name][bed + snr];
    return pad(`${c.hit} / ${c.early} / ${c.miss}`, 16);
  }).join(''));
}
for (const det of dets) {
  const t = Object.values(pos[det.name]).reduce((a, c) => ({ hit: a.hit + c.hit, early: a.early + c.early, miss: a.miss + c.miss }), { hit: 0, early: 0, miss: 0 });
  console.log(`${det.name}: ${t.hit} hit, ${t.early} early, ${t.miss} missed of ${t.hit + t.early + t.miss}`);
}

for (const det of dets.slice(1)) {
  const lost = trials.filter((t) => t[dets[0].name] && !t[det.name]).map((t) => t.id);
  const won = trials.filter((t) => !t[dets[0].name] && t[det.name]).length;
  console.log(`${det.name} vs ${dets[0].name}: hears ${won} GOs it missed; misses ${lost.length} it heard${lost.length ? ': ' + lost.join(', ') : ''}`);
}

console.log('\nFALSE STARTS with no GO, per minute\n');
console.log(pad('bed', 8) + dets.map((d) => pad(d.name, 16)).join(''));
const decoyLog = JSON.parse(readFileSync(join(bedsDir, 'decoys.json'), 'utf8'));
const decoyHits = {};
for (const bed of [...BEDS, 'decoys']) {
  const x = beds[bed];
  const fr = frames(x);
  const mins = x.length / SR / 60;
  console.log(pad(bed, 8) + dets.map((det) => {
    const ev = run(det.mod, fr, x);
    if (bed === 'decoys') decoyHits[det.name] = ev.map((e) => {
      const d = decoyLog.find((l) => e.t / 1000 >= l.t - 0.1 && e.t / 1000 <= l.end + 1.2);
      return d ? d.name : `?${(e.t / 1000).toFixed(1)}s`;
    });
    return pad(`${(ev.length / mins).toFixed(1)}  (${ev.length})`, 16);
  }).join(''));
}
console.log(`\ndecoy shouts that fired (${decoyLog.length} shouts in the bed):`);
for (const det of dets) console.log(`  ${det.name}: ${decoyHits[det.name].join(', ') || 'none'}`);
if (process.argv.includes('--misses')) for (const det of dets) {
  const only = process.argv.find((a) => a.startsWith('--bed='));
  const list = missed[det.name].filter((m) => !only || m.startsWith(only.slice(6)));
  console.log(`\n${det.name} missed:\n  ${list.join('\n  ') || 'none'}`);
}
