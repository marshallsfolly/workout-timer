(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.GoListener = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  /* Hears a shouted "GO" (or "START", "UP", any loud word) from under the bar. It does not
     recognise words: it listens for a short, loud, voiced sound that stands out from the room.

     Each analysis frame (an FFT spectrum plus the raw samples):
     1. Twelve log-spaced bands from 200 Hz to 4 kHz, where a voice's formants sit.
     2. A noise floor per band, in dB, that falls fast and rises slowly. Steady gym noise
        (music, fans, treadmills, chatter) is learned and subtracted per band, like a
        spectral noise gate, so only what rises above the room counts.
     3. Loudness: how far the six loudest bands stand above their floors. A voice lifts
        many bands at once; a ringing plate or a beep lifts one or two.
     4. Voicing: the strongest normalized autocorrelation peak at a pitch between 70 and
        700 Hz. Voices are periodic; plate drops, claps and bar rattles are not.
     A frame is hot when it is both loud and voiced. A run of hot frames as long as a short
     word fires; a bang is over before that. */

  const BANDS = 12;
  const LOW_HZ = 200;
  const HIGH_HZ = 4000;
  const TOP = 6;          // bands that count toward loudness
  const LOUD_DB = 12;     // the top bands must stand this far above the room
  const VOICED = 0.5;     // autocorrelation peak that counts as a voice
  const HOLD_MS = 140;    // hot this long: a word, not a bang
  const GAP_MS = 80;      // one weak frame inside a word is forgiven
  const WARM_MS = 400;    // learn the room before listening
  const FALL_MS = 100;    // the floor follows quieter sound this fast
  const RISE_MS = 1500;   // and louder sound this slowly
  const PITCH_LO = 70;
  const PITCH_HI = 700;

  function create(sampleRate, fftSize) {
    const binHz = sampleRate / fftSize;
    const ranges = [];
    for (let b = 0; b < BANDS; b++) {
      const lo = LOW_HZ * Math.pow(HIGH_HZ / LOW_HZ, b / BANDS);
      const hi = LOW_HZ * Math.pow(HIGH_HZ / LOW_HZ, (b + 1) / BANDS);
      const from = Math.max(1, Math.round(lo / binHz));
      ranges.push([from, Math.max(from + 1, Math.round(hi / binHz))]);
    }
    // Pitch is found on a copy brought down to about 12 kHz: plenty for 70-700 Hz.
    const step = Math.max(1, Math.round(sampleRate / 12000));
    const rate = sampleRate / step;
    const maxLag = Math.ceil(rate / PITCH_LO);
    const minLag = Math.floor(rate / PITCH_HI);
    const level = new Float64Array(BANDS);
    const excess = new Float64Array(BANDS);
    let floor = null;
    let down = null;
    let start = -1;
    let last = -1;
    let hotSince = -1;
    let lastHot = -1;

    function voicing(wave) {
      const n = Math.floor(wave.length / step);
      if (!down || down.length !== n) down = new Float64Array(n);
      // Average each step of samples, then a DC blocker that also drops rumble under ~100 Hz.
      let prevIn = 0;
      let prevOut = 0;
      for (let i = 0; i < n; i++) {
        let s = 0;
        for (let j = 0; j < step; j++) s += wave[i * step + j];
        s /= step;
        prevOut = s - prevIn + 0.95 * prevOut;
        prevIn = s;
        down[i] = prevOut;
      }
      // Normalized autocorrelation. A real pitch peak comes after the curve first dips
      // below zero; low rumble stays positive and never gets a peak.
      let dipped = false;
      let best = 0;
      const limit = Math.min(maxLag, Math.floor(n / 2));
      for (let lag = 1; lag <= limit; lag++) {
        let xy = 0;
        let xx = 0;
        let yy = 0;
        for (let i = 0; i + lag < n; i++) {
          const a = down[i];
          const b = down[i + lag];
          xy += a * b;
          xx += a * a;
          yy += b * b;
        }
        const r = xy / Math.sqrt(xx * yy + 1e-20);
        if (!dipped) {
          if (r < 0) dipped = true;
          continue;
        }
        if (lag >= minLag && r > best) best = r;
      }
      return best;
    }

    // spec: dB per FFT bin (AnalyserNode.getFloatFrequencyData); wave: time samples; now: ms.
    function frame(spec, wave, now) {
      if (start < 0) start = now;
      const dt = last < 0 ? 0 : Math.min(200, Math.max(0, now - last));
      last = now;
      for (let b = 0; b < BANDS; b++) {
        const [from, to] = ranges[b];
        let p = 0;
        for (let k = from; k < to && k < spec.length; k++) {
          const db = spec[k];
          if (db > -200) p += Math.pow(10, db / 10);
        }
        level[b] = 10 * Math.log10(p / (to - from) + 1e-20);
      }
      const warm = now - start < WARM_MS;
      if (!floor) floor = Float64Array.from(level);
      for (let b = 0; b < BANDS; b++) excess[b] = Math.max(0, level[b] - floor[b]);
      const top = Array.from(excess).sort((x, y) => y - x).slice(0, TOP);
      const loud = top.reduce((n, x) => n + x, 0) / TOP;
      const voiced = !warm && loud >= LOUD_DB ? voicing(wave) : 0;
      const hot = !warm && loud >= LOUD_DB && voiced >= VOICED;
      // Learn the room, but never from the shout itself.
      if (!hot) {
        for (let b = 0; b < BANDS; b++) {
          const d = level[b] - floor[b];
          const ms = warm ? 80 : d < 0 ? FALL_MS : RISE_MS;
          floor[b] += d * (1 - Math.exp(-dt / ms));
        }
      }
      let fire = false;
      if (hot) {
        if (hotSince < 0) hotSince = now;
        lastHot = now;
        fire = now - hotSince >= HOLD_MS;
      } else if (hotSince >= 0 && now - lastHot > GAP_MS) {
        hotSince = -1;
      }
      return { loud, voiced, hot, fire, warm, meter: Math.min(1, loud / LOUD_DB) };
    }

    return { frame };
  }

  return { create, LOUD_DB, VOICED, HOLD_MS };
});
