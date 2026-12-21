// Shared audio helpers for the detector bench: decoding, levels, a seeded RNG, and an
// AnalyserNode stand-in (Blackman window, 1/N-scaled FFT magnitude in dB, no smoothing).
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

export const SR = 48000;
export const FFT = 2048;

export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function decode(file) {
  const buf = execFileSync('ffmpeg', ['-hide_banner', '-nostdin', '-i', file, '-f', 'f32le', '-ac', '1', '-ar', String(SR), '-'],
    { stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 30 });
  return new Float32Array(buf.buffer, buf.byteOffset, buf.length / 4).slice();
}

export function writeRaw(file, x) {
  writeFileSync(file, Buffer.from(x.buffer, x.byteOffset, x.byteLength));
}

export function readRaw(file) {
  const buf = readFileSync(file);
  return new Float32Array(buf.buffer, buf.byteOffset, buf.length / 4).slice();
}

export const db = (x) => 20 * Math.log10(x + 1e-12);

export function rms(x, from = 0, to = x.length) {
  let s = 0;
  for (let i = from; i < to; i++) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, to - from));
}

// RMS over the parts of a clip that are within 25 dB of its loudest 20 ms: the word, not its edges.
export function activeRms(x) {
  const w = Math.round(SR * 0.02);
  const blocks = [];
  for (let i = 0; i + w <= x.length; i += w) blocks.push(rms(x, i, i + w));
  const top = Math.max(...blocks);
  const live = blocks.filter((b) => b > top * 0.056);
  return Math.sqrt(live.reduce((n, b) => n + b * b, 0) / live.length);
}

// Where a clip's sound starts and ends (s), by 10 ms blocks within 30 dB of its peak.
export function span(x) {
  const w = Math.round(SR * 0.01);
  let top = 0;
  const blocks = [];
  for (let i = 0; i + w <= x.length; i += w) { const r = rms(x, i, i + w); blocks.push(r); top = Math.max(top, r); }
  const on = blocks.findIndex((b) => b > top * 0.0316);
  let off = blocks.length - 1;
  while (off > 0 && blocks[off] <= top * 0.0316) off--;
  return [on * 0.01, (off + 1) * 0.01];
}

// Radix-2 FFT, in place.
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci;
        const ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti;
        re[a] += tr; im[a] += ti;
        const nr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr; cr = nr;
      }
    }
  }
}

const WIN = Float64Array.from({ length: FFT }, (_, n) => 0.42 - 0.5 * Math.cos(2 * Math.PI * n / FFT) + 0.08 * Math.cos(4 * Math.PI * n / FFT));

// Frames every hop ms, as the app's 30 ms timer reads its AnalyserNode: the latest FFT
// samples, their spectrum in dB, and the time in ms.
export function frames(x, hopMs = 30) {
  const hop = Math.round(SR * hopMs / 1000);
  const out = [];
  const re = new Float64Array(FFT), im = new Float64Array(FFT);
  for (let end = FFT; end <= x.length; end += hop) {
    const wave = x.subarray(end - FFT, end);
    for (let i = 0; i < FFT; i++) { re[i] = wave[i] * WIN[i]; im[i] = 0; }
    fft(re, im);
    const spec = new Float32Array(FFT / 2);
    for (let k = 0; k < FFT / 2; k++) spec[k] = 20 * Math.log10(Math.hypot(re[k], im[k]) / FFT);
    out.push({ t: end / SR * 1000, spec, wave: Float32Array.from(wave) });
  }
  return out;
}
