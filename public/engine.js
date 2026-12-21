(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.TimerEngine = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const WORK = "#98FF45";
  const REST = "#F13729";
  const PREPARE = "#FAFF39";
  const COOL = "#64D2FF";
  const BETWEEN = "#FF9F0A";
  const BLUE = "#2F7BFF";

  const KIND_COLOR = { work: WORK, rest: REST, prepare: PREPARE, cooldown: COOL, between: BETWEEN };

  // Workout colors, in picker order. Share links store positions in these three lists, so
  // they are append-only: reordering or removing an entry would change what old links mean.
  const PALETTE = ["#98FF45", "#F13729", "#FAFF39", "#2F7BFF", "#FF9F0A", "#C77DFF", "#64D2FF", "#FF6EB4"];
  const SOUNDS = ["off", "beep", "bell", "voice"];
  // Interval names a link stores as one code instead of spelling out (31 fit in 5 bits).
  const NAME_CODES = [
    "Work", "Rest", "Round", "Burpees", "Swings", "Climbers", "Squats", "Push-ups", "Lunges", "Plank",
    "Sit-ups", "Jumping jacks", "High knees", "Mountain climbers", "Sprint", "Jog", "Run", "Row", "Bike",
    "Pull-ups", "Dips", "Crunches", "Box jumps", "Deadlifts", "Kettlebell", "Shadow boxing", "Bag work",
    "Warm-up", "Stretch", "Hold", "Recover",
  ];

  function uid() {
    return Math.random().toString(36).slice(2, 10);
  }

  function interval(kind, name, seconds) {
    return { id: uid(), kind, name, seconds, sound: kind === "prepare" ? "bell" : "beep" };
  }

  function round(repeats, intervals) {
    return { id: uid(), repeats, intervals };
  }

  function workout(partial) {
    return {
      id: uid(),
      name: "My workout",
      color: BETWEEN,
      prepare: 5,
      cooldown: 0,
      cycles: 1,
      restBetween: 0,
      skipFinalRest: true,
      rounds: [round(4, [interval("work", "Work", 30), interval("rest", "Rest", 10)])],
      created: Date.now(),
      updated: Date.now(),
      ...partial,
    };
  }

  function presets() {
    const tabata = workout({
      name: "Tabata",
      color: WORK,
      prepare: 5,
      cycles: 1,
      restBetween: 0,
      skipFinalRest: true,
      rounds: [round(8, [interval("work", "Work", 20), interval("rest", "Rest", 10)])],
    });
    const boxing = workout({
      name: "Boxing",
      color: REST,
      prepare: 10,
      cycles: 1,
      restBetween: 0,
      skipFinalRest: true,
      rounds: [round(12, [interval("work", "Round", 180), interval("rest", "Rest", 60)])],
    });
    const circuit = workout({
      name: "Circuit",
      color: BLUE,
      prepare: 10,
      cycles: 3,
      restBetween: 60,
      skipFinalRest: true,
      rounds: [round(1, [
        interval("work", "Burpees", 40),
        interval("rest", "Rest", 20),
        interval("work", "Swings", 40),
        interval("rest", "Rest", 20),
        interval("work", "Climbers", 40),
        interval("rest", "Rest", 20),
      ])],
    });
    return [tabata, boxing, circuit];
  }

  function colorFor(kind) {
    return KIND_COLOR[kind] || WORK;
  }

  function expand(w) {
    const phases = [];
    const cycles = clampCount(w.cycles);
    const rounds = w.rounds || [];
    const firstReps = rounds.length ? clampCount(rounds[0].repeats) : 1;
    const push = (p) => {
      const seconds = Math.max(0, Math.round(Number(p.seconds) || 0));
      if (seconds <= 0) return;
      phases.push({ ...p, seconds });
    };
    push({
      kind: "prepare",
      name: "Prepare",
      seconds: w.prepare,
      sound: w.prepareSound || "bell",
      rep: 1,
      reps: firstReps,
      cycle: 1,
      cycles,
    });
    for (let c = 0; c < cycles; c++) {
      rounds.forEach((rd, ri) => {
        const reps = clampCount(rd.repeats);
        const intervals = rd.intervals || [];
        for (let rep = 0; rep < reps; rep++) {
          intervals.forEach((iv, ii) => {
            const lastRep = rep === reps - 1;
            const lastIv = ii === intervals.length - 1;
            if (w.skipFinalRest && lastRep && lastIv && iv.kind === "rest") return;
            push({
              kind: iv.kind,
              name: iv.name || (iv.kind === "rest" ? "Rest" : "Work"),
              // With voice start on, every work interval waits for the lifter to say GO.
              ...(w.voiceStart && iv.kind !== "rest" ? { go: true } : {}),
              seconds: iv.seconds,
              sound: iv.sound || "beep",
              roundIndex: ri,
              roundCount: rounds.length,
              rep: rep + 1,
              reps,
              cycle: c + 1,
              cycles,
            });
          });
        }
      });
      if (c < cycles - 1) {
        push({
          kind: "between",
          name: "Rest",
          seconds: w.restBetween,
          sound: w.betweenSound || "beep",
          cycle: c + 1,
          cycles,
          rep: 1,
          reps: firstReps,
          roundIndex: 0,
          roundCount: rounds.length,
        });
      }
    }
    push({
      kind: "cooldown",
      name: "Cooldown",
      seconds: w.cooldown,
      sound: w.cooldownSound || "bell",
      rep: 1,
      reps: firstReps,
      cycle: cycles,
      cycles,
    });
    return stamp(phases);
  }

  function stamp(phases) {
    phases.forEach((p, i) => {
      p.index = i;
      p.color = colorFor(p.kind);
      const next = phases[i + 1];
      p.nextName = next ? next.name : "Done";
      p.nextKind = next ? next.kind : "done";
      p.nextColor = next ? colorFor(next.kind) : "#1c1c1e";
    });
    return phases;
  }

  function totalSeconds(w) {
    return expand(w).reduce((n, p) => n + p.seconds, 0);
  }

  function clampCount(n) {
    n = Math.round(Number(n) || 1);
    if (n < 1) return 1;
    if (n > 99) return 99;
    return n;
  }

  function fmtClock(seconds) {
    seconds = Math.max(0, Math.ceil(seconds - 1e-6));
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    // No leading zero on minutes: four characters instead of five lets the run clock grow ~25%.
    return m + ":" + String(s).padStart(2, "0");
  }

  function fmtElapsed(seconds) {
    seconds = Math.max(0, Math.floor(seconds));
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = seconds % 60;
    if (h) return h + ":" + String(m).padStart(2, "0") + ":" + String(s).padStart(2, "0");
    return String(m).padStart(2, "0") + ":" + String(s).padStart(2, "0");
  }

  function fmtTotal(seconds) {
    seconds = Math.max(0, Math.round(seconds));
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = seconds % 60;
    if (h) return h + ":" + String(m).padStart(2, "0") + ":" + String(s).padStart(2, "0");
    return m + ":" + String(s).padStart(2, "0");
  }

  function fmtRow(seconds) {
    seconds = Math.max(0, Math.round(Number(seconds) || 0));
    const m = Math.floor(seconds / 60);
    const s = String(seconds % 60).padStart(2, "0");
    return m + ":" + s;
  }

  function fmtShort(seconds) {
    seconds = Math.max(0, Math.round(Number(seconds) || 0));
    if (seconds >= 60 && seconds % 60 === 0) return seconds / 60 + " min";
    if (seconds >= 60) return fmtRow(seconds);
    return seconds + "s";
  }

  function summary(w) {
    if (!w.rounds.length) return "Empty";
    if (w.rounds.length === 1) {
      const rd = w.rounds[0];
      const work = rd.intervals.filter((i) => i.kind === "work");
      const rest = rd.intervals.filter((i) => i.kind === "rest");
      if (work.length === 1 && rest.length === 1 && rd.intervals.length === 2) {
        const cycles = clampCount(w.cycles);
        const cycleBit = cycles > 1 ? " · " + cycles + " cycles" : "";
        return rd.repeats + " × " + fmtShort(work[0].seconds) + " / " + fmtShort(rest[0].seconds) + cycleBit;
      }
      const names = rd.intervals.filter((i) => i.kind === "work").map((i) => i.name);
      if (names.length > 1) return names.join(" · ");
      return rd.repeats + " rounds";
    }
    return w.rounds.length + " rounds · " + clampCount(w.cycles) + " cycles";
  }

  function ink(hex) {
    const r = parseInt(hex.slice(1, 3), 16);
    const g = parseInt(hex.slice(3, 5), 16);
    const b = parseInt(hex.slice(5, 7), 16);
    return (r * 299 + g * 587 + b * 114) / 1000 > 160 ? "#111111" : "#ffffff";
  }

  function pale(hex) {
    const mix = (i) => {
      const v = parseInt(hex.slice(i, i + 2), 16);
      return Math.round(v + (230 - v) * 0.42);
    };
    return "#" + [1, 3, 5].map((i) => mix(i).toString(16).padStart(2, "0")).join("");
  }

  /* Share links: a workout packed into bytes, then base64url. Laid out like a compact
     receipt: one version byte, then small fields in single bytes, numbers as varints, and
     common values as positions in fixed lists. Tabata packs to 22 bytes (30 characters).

       u8      version (2)
       u8      color: position in PALETTE, or 255 followed by three RGB bytes
       u8      flags: bit 0 skip final rest; bits 1-2, 3-4, 5-6 prepare, cooldown and
               between-cycles sounds (positions in SOUNDS); bit 7 start sets by voice
       text    workout name
       varint  prepare, cooldown, rest between cycles (seconds); cycles
       varint  round count, then per round: repeats, interval count, then per interval:
         u8      bit 7 rest; bits 5-6 sound; bits 0-4 name (position in NAME_CODES + 1,
                 or 0 when the name is spelled out after the seconds)
         varint  seconds
         text    name, only when bits 0-4 are 0
       text = varint byte length + UTF-8.

     PALETTE, SOUNDS and NAME_CODES are append-only: links store positions in them. */
  const SHARE_V2 = 2;
  const NOT_A_WORKOUT = "This code is not a workout.";

  function packShare(w) {
    const out = [];
    const varint = (n) => {
      n = Math.max(0, Math.floor(Number(n) || 0));
      while (n > 127) { out.push((n & 127) | 128); n = Math.floor(n / 128); }
      out.push(n);
    };
    const text = (str) => {
      const bytes = new TextEncoder().encode(String(str || ""));
      varint(bytes.length);
      bytes.forEach((b) => out.push(b));
    };
    const sound = (name, fallback) => Math.max(0, SOUNDS.indexOf(name || fallback));
    out.push(SHARE_V2);
    const ci = PALETTE.findIndex((c) => c.toLowerCase() === String(w.color).toLowerCase());
    if (ci >= 0) out.push(ci);
    else {
      const hex = /^#[0-9a-f]{6}$/i.test(w.color) ? w.color : BETWEEN;
      out.push(255, parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16));
    }
    out.push((w.skipFinalRest ? 1 : 0)
      | (sound(w.prepareSound, "bell") << 1)
      | (sound(w.cooldownSound, "bell") << 3)
      | (sound(w.betweenSound, "beep") << 5)
      | (w.voiceStart ? 128 : 0));
    text(String(w.name).slice(0, 40));
    varint(clampSeconds(w.prepare));
    varint(clampSeconds(w.cooldown));
    varint(clampSeconds(w.restBetween));
    varint(clampCount(w.cycles));
    const rounds = (w.rounds || []).slice(0, 30);
    varint(rounds.length);
    for (const rd of rounds) {
      const ivs = (rd.intervals || []).slice(0, 40);
      varint(clampCount(rd.repeats));
      varint(ivs.length);
      for (const iv of ivs) {
        const code = NAME_CODES.indexOf(iv.name) + 1;
        out.push((iv.kind === "rest" ? 128 : 0) | (sound(iv.sound, "beep") << 5) | code);
        varint(clampSeconds(iv.seconds));
        if (!code) text(String(iv.name).slice(0, 40));
      }
    }
    return Uint8Array.from(out);
  }

  // Bytes -> the same plain shape fromShare validates for old JSON links.
  function unpackShare(b) {
    let i = 0;
    const byte = () => {
      if (i >= b.length) throw new Error(NOT_A_WORKOUT);
      return b[i++];
    };
    const varint = () => {
      let n = 0;
      for (let shift = 1, k = 0; k < 4; k++, shift *= 128) {
        const x = byte();
        n += (x & 127) * shift;
        if (x < 128) return n;
      }
      throw new Error(NOT_A_WORKOUT);
    };
    const text = () => {
      const n = varint();
      if (i + n > b.length) throw new Error(NOT_A_WORKOUT);
      const str = new TextDecoder().decode(b.subarray(i, i + n));
      i += n;
      return str;
    };
    if (byte() !== SHARE_V2) throw new Error(NOT_A_WORKOUT);
    const ci = byte();
    const hex = (x) => x.toString(16).padStart(2, "0");
    const color = ci === 255 ? "#" + (hex(byte()) + hex(byte()) + hex(byte())).toUpperCase() : PALETTE[ci] || BETWEEN;
    const f = byte();
    const data = {
      v: 1, c: color, s: f & 1,
      ps: SOUNDS[(f >> 1) & 3], cs: SOUNDS[(f >> 3) & 3], bs: SOUNDS[(f >> 5) & 3],
      vs: (f >> 7) & 1,
    };
    data.n = text();
    data.p = varint();
    data.d = varint();
    data.b = varint();
    data.y = varint();
    const roundCount = varint();
    if (roundCount > 30) throw new Error(NOT_A_WORKOUT);
    data.r = [];
    for (let r = 0; r < roundCount; r++) {
      const x = varint();
      const count = varint();
      if (count > 40) throw new Error(NOT_A_WORKOUT);
      const rows = [];
      for (let k = 0; k < count; k++) {
        const h = byte();
        const seconds = varint();
        const code = h & 31;
        rows.push([h & 128 ? "rest" : "work", code ? NAME_CODES[code - 1] : text(), seconds, SOUNDS[(h >> 5) & 3]]);
      }
      data.r.push({ x, i: rows });
    }
    return data;
  }

  function fromShare(data) {
    if (!data || data.v !== 1 || typeof data.n !== "string" || !Array.isArray(data.r)) {
      throw new Error(NOT_A_WORKOUT);
    }
    const rounds = data.r.slice(0, 30).map((rd) => round(
      clampCount(rd.x),
      (rd.i || []).slice(0, 40).map((row) => {
        const kind = row[0] === "rest" ? "rest" : "work";
        const iv = interval(kind, String(row[1] || (kind === "rest" ? "Rest" : "Work")).slice(0, 40), clampSeconds(row[2]));
        iv.sound = SOUNDS.includes(row[3]) ? row[3] : "beep";
        return iv;
      })
    )).filter((rd) => rd.intervals.length);
    if (!rounds.length) throw new Error("This workout has no intervals.");
    const w = workout({
      name: data.n.slice(0, 40) || "Workout",
      color: typeof data.c === "string" && /^#[0-9a-fA-F]{6}$/.test(data.c) ? data.c : BETWEEN,
      prepare: clampSeconds(data.p),
      cooldown: clampSeconds(data.d),
      cycles: clampCount(data.y),
      restBetween: clampSeconds(data.b),
      skipFinalRest: data.s !== 0,
      rounds,
    });
    if (SOUNDS.includes(data.ps)) w.prepareSound = data.ps;
    if (SOUNDS.includes(data.cs)) w.cooldownSound = data.cs;
    if (SOUNDS.includes(data.bs)) w.betweenSound = data.bs;
    if (data.vs === 1) w.voiceStart = true;
    return w;
  }

  function clampSeconds(n) {
    n = Math.round(Number(n) || 0);
    if (n < 0) return 0;
    if (n > 24 * 3600) return 24 * 3600;
    return n;
  }

  function encodeShare(w) {
    const bytes = packShare(w);
    let bin = "";
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  // Whether a scanned or pasted string decodes to a workout.
  function isShareCode(code) {
    try { decodeShare(code); return true; } catch (err) { return false; }
  }

  function decodeShare(code) {
    let s = String(code || "").trim();
    const hash = s.indexOf("#w=");
    if (hash >= 0) s = s.slice(hash + 3);
    const q = s.indexOf("?");
    if (q >= 0) s = s.slice(0, q);
    s = s.replace(/-/g, "+").replace(/_/g, "/");
    while (s.length % 4) s += "=";
    let bytes;
    try {
      const bin = atob(s);
      bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    } catch (err) {
      throw new Error(NOT_A_WORKOUT);
    }
    if (!bytes.length) throw new Error(NOT_A_WORKOUT);
    // Links made before the packed format are base64url JSON, so they start with "{".
    if (bytes[0] === 0x7b) {
      let data;
      try { data = JSON.parse(new TextDecoder().decode(bytes)); } catch (err) { throw new Error(NOT_A_WORKOUT); }
      return fromShare(data);
    }
    return fromShare(unpackShare(bytes));
  }

  return {
    WORK, REST, PREPARE, COOL, BETWEEN, BLUE, KIND_COLOR, PALETTE, SOUNDS,
    uid, interval, round, workout, presets, expand, totalSeconds,
    fmtClock, fmtElapsed, fmtTotal, fmtRow, fmtShort, summary, ink, pale, colorFor,
    encodeShare, decodeShare, isShareCode, clampCount, clampSeconds,
  };
});
