(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.GoListener = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  /* Hears a shouted "GO" from under the bar, entirely on the phone, in two steps.

     1. Clean the sound (spectral subtraction).
        The mic signal is brought down to about 16 kHz, then cut into 32 ms frames every
        16 ms, each windowed and taken through an FFT. For every frequency, the gym's noise
        is estimated as the quietest that frequency has been over the last 1.5 seconds
        (minimum statistics): music, fans and chatter all set it. That noise is subtracted
        from each frequency, and everything outside the human voice band, 250 Hz to 3.5 kHz,
        is dropped. An inverse FFT and overlap-add turn the frames back into a clean signal.

     2. Read the clean signal.
        A shout is a burst of energy that is voiced (periodic, with a pitch of 70-700 Hz)
        and as long as one word. It must stand 8 dB above the 300 ms before it, so talking
        and music that run into it don't count, then fall away; and be one syllable, so
        "let's go" and sentences don't. A struck plate is set apart from a voice by being
        nearly a pure tone and loudest the instant it starts. A sound already going that
        suddenly jumps well above itself is a new word on top of it, judged on its own.
        It fires once the word has ended, and reports when the word began.

     Feed it the mic's raw samples, in any chunk size, as they arrive (listen-worklet.js
     does this in the app). Tuned against tools/listen-bench: nine voices saying GO and
     START over a quiet room, fans, chatter, music with vocals and clanging plates. */

  const TARGET_RATE = 16000;
  const N = 512;                 // FFT frame: 32 ms
  const H = N / 2;               // hop: 16 ms
  const VOICE_LO_HZ = 250;
  const VOICE_HI_HZ = 3500;
  const OVERSUB = 2;             // subtract this many times the noise estimate
  const GAIN_FLOOR = 0.1;        // never cut a frequency by more than 20 dB
  const NOISE_BIAS = 2.5;        // the minimum of a noisy spectrum sits below its mean
  const MIN_BLOCK = 16;          // hops per minimum-statistics block (256 ms)
  const MIN_BLOCKS = 6;          // blocks remembered (1.5 s)

  const SPEECH_DB = 10;          // clean-signal energy above its own floor that counts as speech
  const PEAK_DB = 12;            // a word must reach this far above the floor
  const STAND_DB = 8;            // and this far above the 300 ms before it
  const END_DB = 15;             // it has ended once it falls this far below its peak
  const BACK_TO_DB = 3;          // or back to within this of what came before it
  const VOICED = 0.5;            // autocorrelation peak that counts as a voice
  const PRE_MS = 300;
  const POST_MS = 128;
  const MIN_VOICED_MS = 60;
  const MAX_VOICED_MS = 1000;
  const MAX_WORD_MS = 1300;
  const RISE_MS = 200;
  const DIP_DB = 10;             // a fall this deep, then a rise, is a second syllable
  const SYL_GAP_MS = 64;         // if the fall lasts this long
  const RING_TROUGH = -0.85;     // autocorrelation this close to a sine's -1: a pure tone
  const RING_RISE_MS = 32;       // and loudest this soon after starting: a strike
  const FLOOR_HOPS = 125;        // the clean signal's floor: quiet end of the last 2 s
  const WARM_MS = 800;

  function fft(re, im, inverse) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const ang = (inverse ? 2 : -2) * Math.PI / len;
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

  // onHop, optional: called with each 16 ms hop's reading, for the test bench.
  function create(sampleRate, onHop) {
    // --- down to ~16 kHz: a windowed-sinc low-pass, computed only for the kept samples ---
    const D = Math.max(1, Math.round(sampleRate / TARGET_RATE));
    const rate = sampleRate / D;
    const TAPS = 63;
    const fc = Math.min(7000, 0.45 * rate) / sampleRate;
    const taps = new Float64Array(TAPS);
    let tapSum = 0;
    for (let j = 0; j < TAPS; j++) {
      const m = j - (TAPS - 1) / 2;
      const sinc = m === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * m) / (Math.PI * m);
      taps[j] = sinc * (0.54 - 0.46 * Math.cos(2 * Math.PI * j / (TAPS - 1)));
      tapSum += taps[j];
    }
    for (let j = 0; j < TAPS; j++) taps[j] /= tapSum;
    const ring = new Float64Array(TAPS);
    let ringPos = 0;
    let phase = 0;

    // --- STFT state ---
    const win = Float64Array.from({ length: N }, (_, n) => Math.sin(Math.PI * (n + 0.5) / N));   // sine window: analysis x synthesis sums to 1 at 50% overlap
    const frame = new Float64Array(N);
    const incoming = new Float64Array(H);           // new samples since the last hop
    let fresh = 0;
    const re = new Float64Array(N), im = new Float64Array(N);
    const ola = new Float64Array(N);
    const bins = N / 2 + 1;
    const lo = Math.ceil(VOICE_LO_HZ * N / rate), hi = Math.floor(VOICE_HI_HZ * N / rate);
    const smooth = new Float64Array(bins);
    const blockMin = new Float64Array(bins).fill(Infinity);
    const mins = [];                                // past blocks' minima
    let blockHops = 0;
    let hops = 0;

    // --- reading state ---
    const clean = new Float64Array(640);            // the last 40 ms of clean signal, for pitch
    const energies = [];                            // recent hops: { t, e }
    const floorHist = [];
    let floor = -120;
    let word = null;
    let lastMeter = 0;

    function voicing() {
      const n = clean.length;
      const minLag = Math.floor(rate / 700), maxLag = Math.min(Math.ceil(rate / 70), n - 160);
      let dipped = false, best = 0, trough = 0;
      for (let lag = 1; lag <= maxLag; lag++) {
        let xy = 0, xx = 0, yy = 0;
        for (let i = 0; i + lag < n; i++) {
          const a = clean[i], b = clean[i + lag];
          xy += a * b; xx += a * a; yy += b * b;
        }
        const r = xy / Math.sqrt(xx * yy + 1e-30);
        trough = Math.min(trough, r);
        if (!dipped) {
          if (r < 0) dipped = true;
          continue;
        }
        if (lag >= minLag && r > best) best = r;
      }
      return { best, trough };
    }

    // One hop: FFT, subtract the noise, keep the voice band, inverse FFT, read.
    function hop(out) {
      for (let n = 0; n < N; n++) { re[n] = frame[n] * win[n]; im[n] = 0; }
      fft(re, im, false);
      for (let k = 0; k < bins; k++) {
        const p = re[k] * re[k] + im[k] * im[k];
        smooth[k] = hops ? 0.7 * smooth[k] + 0.3 * p : p;
        if (smooth[k] < blockMin[k]) blockMin[k] = smooth[k];
        let m = blockMin[k];
        for (const b of mins) if (b[k] < m) m = b[k];
        const noise = NOISE_BIAS * m;
        const g = k < lo || k > hi ? 0 : Math.sqrt(Math.max(GAIN_FLOOR * GAIN_FLOOR, 1 - OVERSUB * noise / (p + 1e-30)));
        re[k] *= g; im[k] *= g;
        if (k > 0 && k < N / 2) { re[N - k] *= g; im[N - k] *= g; }
      }
      if (++blockHops >= MIN_BLOCK) {
        mins.push(Float64Array.from(blockMin));
        if (mins.length > MIN_BLOCKS) mins.shift();
        blockMin.fill(Infinity);
        blockHops = 0;
      }
      fft(re, im, true);
      for (let n = 0; n < N; n++) ola[n] += (re[n] / N) * win[n];
      // The first H samples are now complete: that's this hop's clean signal.
      clean.copyWithin(0, H);
      let energy = 0;
      for (let n = 0; n < H; n++) {
        clean[clean.length - H + n] = ola[n];
        energy += ola[n] * ola[n];
      }
      ola.copyWithin(0, H);
      ola.fill(0, N - H);
      hops++;
      read(10 * Math.log10(energy / H + 1e-14), hops * H / rate * 1000, out);
    }

    function read(e, t, out) {
      energies.push({ t, e });
      while (energies.length && energies[0].t < t - 600) energies.shift();
      const warm = t < WARM_MS;
      if (!word) {
        floorHist.push(e);
        if (floorHist.length > FLOOR_HOPS) floorHist.shift();
        const sorted = floorHist.slice().sort((a, b) => a - b);
        floor = sorted[Math.floor(0.25 * (sorted.length - 1))];
      }
      const above = e - floor;
      lastMeter = Math.max(0, Math.min(1, above / PEAK_DB));
      if (warm) return;
      const v = above >= SPEECH_DB - 4 ? voicing() : { best: 0, trough: 0 };
      const voiced = v.best >= VOICED;
      if (typeof onHop === "function") onHop({ t, e, floor, above, voiced: v.best, inWord: !!word, peak: word ? word.peak - floor : 0 });

      // A sound already going that suddenly jumps well above anything in it is a new word on top.
      if (word && t - word.start > RISE_MS && e >= word.peak + STAND_DB && voiced) word = null;

      if (!word) {
        if (!(above >= SPEECH_DB && voiced)) return;
        let start = t;
        for (let i = energies.length - 2; i >= 0 && t - energies[i].t <= RISE_MS && energies[i].e - floor >= SPEECH_DB / 2; i--) start = energies[i].t;
        let before = floor;
        for (const h of energies) if (h.t < start && h.t >= start - PRE_MS) before = Math.max(before, h.e);
        word = { start, before, peak: e, peakAt: t, voicedMs: 0, n: 0, trough: 0, lowSince: -1, dipFrom: -1, dipped: false, syllables: 1 };
      }
      const w = word;
      if (e > w.peak) { w.peak = e; w.peakAt = t; }
      const low = e < Math.max(w.peak - END_DB, w.before + BACK_TO_DB, floor + SPEECH_DB / 2);
      if (!low) {
        // A second syllable needs a real break first: a consonant's closure is shorter.
        if (w.lowSince >= 0) {
          if (t - w.lowSince >= SYL_GAP_MS) w.dipped = true;
          w.lowSince = -1;
        }
        if (w.dipped && e >= w.peak - DIP_DB / 2) { w.syllables++; w.dipped = false; w.dipFrom = -1; }
        else if (e < w.peak - DIP_DB) {
          if (w.dipFrom < 0) w.dipFrom = t;
          else if (t - w.dipFrom >= SYL_GAP_MS) w.dipped = true;
        } else w.dipFrom = -1;
        if (voiced) { w.voicedMs += H / rate * 1000; w.n++; w.trough += v.trough; }
      } else {
        if (w.lowSince < 0) w.lowSince = t;
        if (t - w.lowSince >= POST_MS) {
          const trough = w.n ? w.trough / w.n : 0;
          const rise = w.peakAt - w.start;
          const ringing = trough < RING_TROUGH && rise <= RING_RISE_MS;
          const ok = w.syllables === 1
            && w.voicedMs >= MIN_VOICED_MS && w.voicedMs <= MAX_VOICED_MS
            && w.peak - floor >= PEAK_DB
            && w.peak - w.before >= STAND_DB
            && !ringing;
          out.word = { ok, syllables: w.syllables, voicedMs: w.voicedMs, peak: w.peak - floor, stand: w.peak - w.before, trough, rise, ringing, t };
          if (ok) { out.fire = true; out.at = w.start; }
          word = null;
          return;
        }
      }
      if (t - w.start > MAX_WORD_MS) word = null;
    }

    // Feed mic samples as they arrive, in any chunk size. Times are ms of audio fed so far.
    function push(chunk) {
      const out = { fire: false, at: 0, word: null, meter: 0 };
      for (let i = 0; i < chunk.length; i++) {
        ring[ringPos] = chunk[i];
        ringPos = (ringPos + 1) % TAPS;
        if (++phase < D) continue;
        phase = 0;
        let s = 0;
        for (let j = 0; j < TAPS; j++) s += taps[j] * ring[(ringPos + j) % TAPS];
        incoming[fresh++] = s;
        if (fresh === H) {
          fresh = 0;
          frame.copyWithin(0, H);
          frame.set(incoming, N - H);
          hop(out);
        }
      }
      out.meter = lastMeter;
      return out;
    }

    return { push, rate };
  }

  return { create, PEAK_DB };
});
