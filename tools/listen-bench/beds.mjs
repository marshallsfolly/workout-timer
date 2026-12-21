// Builds the noise beds the detector is judged against, 60 s each at 48 kHz, as raw f32:
//   room    a quiet room                      hvac    fans and treadmills
//   babble  four people chatting               music   a loud track with sung and rapped vocals
//   clang   plates, bars and dumbbells         decoys  gym shouts that aren't GO, over hvac
//   node tools/listen-bench/beds.mjs demo/bench/fixtures demo/bench/beds
import { readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SR, rng, decode, rms, activeRms, db, writeRaw } from './audio.mjs';

const [fixtures, outDir] = process.argv.slice(2);
mkdirSync(outDir, { recursive: true });
const LEN = 60 * SR;
const r = rng(7);
const clips = (set) => readdirSync(join(fixtures, set)).filter((f) => f.endsWith('.wav')).sort()
  .map((f) => ({ name: f.replace(/\.wav$/, ''), x: decode(join(fixtures, set, f)) }));

function pink(n, level) {
  const x = new Float32Array(n);
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  for (let i = 0; i < n; i++) {
    const w = r() * 2 - 1;
    b0 = 0.99886 * b0 + w * 0.0555179; b1 = 0.99332 * b1 + w * 0.0750759;
    b2 = 0.96900 * b2 + w * 0.1538520; b3 = 0.86650 * b3 + w * 0.3104856;
    b4 = 0.55000 * b4 + w * 0.5329522; b5 = -0.7616 * b5 - w * 0.0168980;
    x[i] = b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362; b6 = w * 0.115926;
  }
  return setLevel(x, level);
}

function setLevel(x, dbfs) {
  const g = Math.pow(10, dbfs / 20) / (rms(x) || 1);
  for (let i = 0; i < x.length; i++) x[i] *= g;
  return x;
}

function mixIn(bed, clip, at, gain) {
  for (let i = 0; i < clip.length && at + i < bed.length; i++) if (at + i >= 0) bed[at + i] += clip[i] * gain;
}

// Gain that puts a clip's active RMS at dbfs.
const gainFor = (clip, dbfs) => Math.pow(10, dbfs / 20) / activeRms(clip);

function save(name, x, note) {
  writeRaw(join(outDir, name + '.f32'), x);
  console.log(`${name.padEnd(7)} ${db(rms(x)).toFixed(1)} dBFS  ${note}`);
}

// Two-pole resonator, for vowel formants.
function resonate(x, f, bw) {
  const rr = Math.exp(-Math.PI * bw / SR);
  const a1 = 2 * rr * Math.cos(2 * Math.PI * f / SR), a2 = -rr * rr, b0 = 1 - rr;
  const y = new Float32Array(x.length);
  let y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) { const v = b0 * x[i] + a1 * y1 + a2 * y2; y2 = y1; y1 = v; y[i] = v; }
  return y;
}

function lowpass(x, f) {
  const a = 1 - Math.exp(-2 * Math.PI * f / SR);
  let y = 0;
  for (let i = 0; i < x.length; i++) { y += a * (x[i] - y); x[i] = y; }
  return x;
}

// A sung note: a glottal-ish saw with vibrato through three formants.
const VOWELS = { a: [730, 1090, 2440], o: [570, 840, 2410], i: [270, 2290, 3010], e: [530, 1840, 2480], u: [300, 870, 2240] };
function sing(f0, dur, vowel, female) {
  const n = Math.round(dur * SR);
  const src = new Float32Array(n);
  let ph = 0;
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const f = f0 * (1 + 0.02 * Math.sin(2 * Math.PI * 5.5 * t));
    ph = (ph + f / SR) % 1;
    const env = Math.min(1, t / 0.04) * Math.min(1, (dur - t) / 0.08);
    src[i] = (2 * ph - 1) * env;
  }
  lowpass(src, 1800);
  const k = female ? 1.15 : 1;
  const out = new Float32Array(n);
  VOWELS[vowel].forEach((fr, j) => {
    const y = resonate(src, fr * k, 80 + 40 * j);
    const g = [1, 0.6, 0.25][j];
    for (let i = 0; i < n; i++) out[i] += y[i] * g;
  });
  return out;
}

// --- room and hvac ---
save('room', pink(LEN, -65), 'pink noise');
{
  const x = pink(LEN, -35);
  for (let i = 0; i < LEN; i++) x[i] *= 1 + 0.25 * Math.sin(2 * Math.PI * 0.13 * i / SR);
  save('hvac', x, 'pink noise, slowly swelling');
}

// --- babble: four streams of chatter with gaps ---
const chatter = clips('chatter');
{
  const x = pink(LEN, -48);
  for (let s = 0; s < 4; s++) {
    let at = Math.floor(r() * SR);
    const level = -30 - s * 3;
    while (at < LEN) {
      const c = chatter[Math.floor(r() * chatter.length)].x;
      mixIn(x, c, at, gainFor(c, level));
      at += c.length + Math.floor((0.2 + r() * 1.3) * SR);
    }
  }
  save('babble', x, 'four voices chatting over room noise');
}

// --- music: 124 bpm, drums, bass, pad, a sung line, rapped sections ---
{
  const x = new Float32Array(LEN);
  const beat = 60 / 124;
  const roots = [55, 43.65, 65.41, 49];
  const chords = [[220, 261.6, 329.6], [174.6, 220, 261.6], [261.6, 329.6, 392], [196, 246.9, 293.7]];
  const drums = new Float32Array(LEN), bass = new Float32Array(LEN), pad = new Float32Array(LEN);
  for (let b = 0; b * beat * SR < LEN; b++) {
    const t0 = Math.round(b * beat * SR);
    for (let i = 0; i < 0.3 * SR && t0 + i < LEN; i++) {   // kick on every beat
      const t = i / SR;
      drums[t0 + i] += Math.sin(2 * Math.PI * (50 * t + 70 * (1 - Math.exp(-t * 30)) / 30)) * Math.exp(-t * 12) * 0.9;
    }
    if (b % 2 === 1) for (let i = 0; i < 0.2 * SR && t0 + i < LEN; i++) {   // snare on 2 and 4
      const t = i / SR;
      drums[t0 + i] += ((r() * 2 - 1) * 0.5 + Math.sin(2 * Math.PI * 185 * t) * 0.4) * Math.exp(-t * 22);
    }
    for (const half of [0, 0.5]) {   // hats on eighths
      const h0 = t0 + Math.round(half * beat * SR);
      let prev = 0;
      for (let i = 0; i < 0.05 * SR && h0 + i < LEN; i++) {
        const w = r() * 2 - 1; drums[h0 + i] += (w - prev) * Math.exp(-i / SR * 70) * 0.25; prev = w;
      }
    }
  }
  const bar = 4 * beat;
  for (let i = 0; i < LEN; i++) {
    const t = i / SR;
    const c = Math.floor(t / bar) % 4;
    bass[i] = ((t * roots[c]) % 1) * 2 - 1;
    let p = 0;
    for (const f of chords[c]) p += ((t * f * 1.003) % 1) + ((t * f * 0.997) % 1) - 1;
    pad[i] = p / 6;
  }
  lowpass(lowpass(bass, 280), 280);
  lowpass(pad, 1500);
  const add = (src, g) => { for (let i = 0; i < LEN; i++) x[i] += src[i] * g; };
  add(drums, 1); add(bass, 0.5); add(pad, 0.35);
  const bedLevel = rms(x);
  // Sung phrases (every other 8 bars), then rapped chatter in between.
  const scale = [196, 220, 246.9, 261.6, 293.7, 329.6, 392];
  const vowels = ['o', 'a', 'o', 'e', 'i', 'u', 'o', 'a'];
  for (let p = 0; p * 8 * bar < 60; p++) {
    const start = p * 8 * bar;
    const female = p % 2 === 0;
    if (p % 3 !== 2) {
      let t = start;
      while (t < start + 8 * bar - 0.5 && t < 59) {
        const dur = [0.5, 1, 1, 2][Math.floor(r() * 4)] * beat;
        const f0 = scale[Math.floor(r() * scale.length)] * (female ? 1 : 0.5);
        const note = sing(f0, dur * 0.92, vowels[Math.floor(r() * vowels.length)], female);
        mixIn(x, note, Math.round(t * SR), bedLevel * 0.9 / (rms(note) || 1));
        t += dur + (r() < 0.25 ? beat : 0);
      }
    } else {
      let t = start;
      while (t < start + 8 * bar - 1 && t < 58) {
        const c = chatter[Math.floor(r() * chatter.length)].x;
        mixIn(x, c, Math.round(t * SR), bedLevel * 0.8 / activeRms(c));
        t += c.length / SR + beat * 0.5;
      }
    }
  }
  save('music', setLevel(x, -22), 'drums, bass, chords, sung vowels incl. "o", rapped chatter');
}

// --- clang: metal impacts over room noise ---
{
  const x = pink(LEN, -45);
  let t = 1 + r() * 2;
  let hits = 0;
  while (t < 59) {
    const f0 = 150 + r() * 1050;
    const peak = 0.05 + r() * 0.55;
    const bounce = r() < 0.4;
    for (const [dt, g] of bounce ? [[0, 1], [0.08 + r() * 0.12, 0.45]] : [[0, 1]]) {
      const n = Math.round(1.5 * SR), hit = new Float32Array(n);
      [1, 2.32, 4.25, 6.63, 9.38].forEach((m, j) => {
        const f = f0 * m * (1 + (r() - 0.5) * 0.04), tau = (0.2 + r() * 1.0) / (1 + j * 0.6), a = 1 / (1 + j * 0.7);
        for (let i = 0; i < n; i++) hit[i] += Math.sin(2 * Math.PI * f * i / SR) * Math.exp(-i / SR / tau) * a;
      });
      for (let i = 0; i < 0.012 * SR; i++) hit[i] += (r() * 2 - 1) * Math.exp(-i / SR * 300) * 2;
      let top = 0; for (const v of hit) top = Math.max(top, Math.abs(v));
      mixIn(x, hit, Math.round((t + dt) * SR), peak * g / top);
    }
    hits++;
    t += 1 + r() * 3;
  }
  save('clang', x, `${hits} metal impacts over room noise`);
}

// --- decoys: shouted non-GO words over hvac, logged so hits can be named ---
{
  const x = pink(LEN * 2.5, -40);
  const decoys = clips('decoy');
  const log = [];
  let t = 1.5;
  let k = 0;
  while (k < decoys.length && t < 148) {
    const d = decoys[k++ % decoys.length];
    mixIn(x, d.x, Math.round(t * SR), gainFor(d.x, -40 + 15));
    log.push({ t, end: t + d.x.length / SR, name: d.name });
    t += d.x.length / SR + 1.2 + r() * 1.3;
  }
  save('decoys', x, `${log.length} non-GO shouts, 15 dB over fan noise`);
  writeFileSync(join(outDir, 'decoys.json'), JSON.stringify(log));
}
