(() => {
const E = window.TimerEngine;
const WORK_KEY = "timer.workouts.v1";
const SET_KEY = "timer.settings.v1";
const LOG_KEY = "timer.journal.v1";
const RUN_KEY = "timer.run.v1";
const PALETTE = E.PALETTE;
const CHIPS = [0, 5, 10, 15, 20, 30, 45, 60, 90, 120, 180, 300];
const COUNT_CHIPS = [1, 2, 3, 4, 5, 8, 10, 12, 20];

const state = {
  workouts: [],
  settings: {},
  journal: [],
  route: { name: "list" },
  roundMenu: null,
  scanning: false,
  swiped: null, // { id, side: "del" | "edit" } while a workout row is swiped open
  confirm: null,
  toast: null,
  run: null,
  freshId: null,
  paletteFor: null,
};

const defaultSettings = {
  voice: true,
  voiceId: "alice",
  sound: true,
  countdown: true,
  halfway: true,
  tick: false,
  flash: true,
  wake: true,
  vibrate: true,
  pale: false,
  notify: false,
};

let audioCtx = null;
let wakeLock = null;
let stayVideo = null;
let htmlAudio = null;
let voiceAudio = null;
let htmlUnlocked = false;
let cachedVoice = null;
let awakeState = "off";
let lastLockAttempt = 0;
let lastSpeechPump = 0;
let lastKeep = 0;
const clips = {};
let tickTimer = 0;
let lastSpoken = null;
let lastSave = 0;
let landMode = false;

// One mic stream lives for the whole workout: in a home-screen app iOS asks for permission
// again whenever the address changes or the mic has sat closed for a while. So it opens once,
// on the run screen, and its track is switched on only while a set waits for GO.
const mic = {
  stream: null, track: null, source: null, tap: null, sink: null, detector: null,
  opening: false, denied: false, listening: false, token: 0, fedMs: 0,
  quietSince: 0, busySince: 0, retryAt: 0,
};
let tapContext = null; // the audio context the mic tap's worklet module is loaded into

function load() {
  state.workouts = readJSON(WORK_KEY, null);
  if (state.workouts == null) {
    state.workouts = E.presets();
    saveWorkouts();
  }
  state.settings = { ...defaultSettings, ...readJSON(SET_KEY, {}) };
  state.journal = readJSON(LOG_KEY, []);
  const saved = readJSON(RUN_KEY, null);
  if (saved && saved.phases && saved.phases.length && saved.index < saved.phases.length) state.run = saved;
}

function readJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (raw == null) return fallback;
    return JSON.parse(raw);
  } catch (err) {
    return fallback;
  }
}

function saveWorkouts() {
  localStorage.setItem(WORK_KEY, JSON.stringify(state.workouts));
}

function saveSettings() {
  localStorage.setItem(SET_KEY, JSON.stringify(state.settings));
}

function saveJournal() {
  state.journal = state.journal.slice(0, 200);
  localStorage.setItem(LOG_KEY, JSON.stringify(state.journal));
}

function saveRun() {
  if (!state.run) localStorage.removeItem(RUN_KEY);
  else localStorage.setItem(RUN_KEY, JSON.stringify(state.run));
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function tone(hex) {
  return state.settings.pale ? E.pale(hex) : hex;
}

// Fill color plus the ink that reads on it, as CSS custom properties.
function paint(hex) {
  return `--c:${hex};--k:${E.ink(hex)}`;
}

function findWorkout(id) {
  return state.workouts.find((w) => w.id === id) || null;
}

function touch(w) {
  w.updated = Date.now();
  state.workouts.sort((a, b) => b.updated - a.updated);
  saveWorkouts();
}

function parseHash() {
  const h = location.hash || "";
  if (h.startsWith("#w=")) return { name: "import-hash", code: decodeURIComponent(h.slice(3)) };
  const parts = h.replace(/^#\/?/, "").split("/").filter(Boolean);
  if (!parts.length) return { name: "list" };
  if (parts[0] === "settings") return { name: "settings" };
  if (parts[0] === "journal") return { name: "journal" };
  if (parts[0] === "import") return { name: "import" };
  if (parts[0] === "done") return { name: "done" };
  if (parts[0] === "share" && parts[1]) return { name: "share", id: parts[1] };
  if (parts[0] === "run" && parts[1]) return { name: "run", id: parts[1] };
  if (parts[0] === "w" && parts[1]) {
    const id = parts[1];
    if (parts[2] === "phase" && parts[3] && parts[4] != null) return { name: "phase", id, round: +parts[3], index: +parts[4] };
    if (parts[2] === "phase" && parts[3]) return { name: "special", id, which: parts[3] };
    if (parts[2] === "repeats" && parts[3] != null) return { name: "count", id, which: "repeats", round: +parts[3] };
    if (parts[2] === "cycles") return { name: "count", id, which: "cycles" };
    return { name: "edit", id };
  }
  return { name: "list" };
}

function hrefFor(route) {
  switch (route.name) {
    case "list": return "#/";
    case "settings": return "#/settings";
    case "journal": return "#/journal";
    case "import": return "#/import";
    case "done": return "#/done";
    case "share": return "#/share/" + route.id;
    case "run": return "#/run/" + route.id;
    case "edit": return "#/w/" + route.id;
    case "special": return "#/w/" + route.id + "/phase/" + route.which;
    case "phase": return "#/w/" + route.id + "/phase/" + route.round + "/" + route.index;
    case "count":
      return route.which === "cycles"
        ? "#/w/" + route.id + "/cycles"
        : "#/w/" + route.id + "/repeats/" + route.round;
    default: return "#/";
  }
}

function parentOf(route) {
  if (route.name === "phase" || route.name === "special" || route.name === "count") return { name: "edit", id: route.id };
  if (route.name === "share") return { name: "edit", id: route.id };
  if (route.name === "journal") return { name: "settings" };
  if (route.name === "import") return { name: state.importFrom === "settings" ? "settings" : "list" };
  return { name: "list" };
}

function push(route) {
  const depth = (history.state && history.state.depth ? history.state.depth : 0) + 1;
  history.pushState({ depth }, "", hrefFor(route));
  state.route = route;
  render();
}

function replace(route) {
  const depth = history.state && history.state.depth ? history.state.depth : 0;
  history.replaceState({ depth }, "", hrefFor(route));
  state.route = route;
  render();
}

function close() {
  const depth = history.state && history.state.depth ? history.state.depth : 0;
  if (depth > 0) history.back();
  else replace(parentOf(state.route));
}

function render() {
  state.route = parseHash();
  const app = document.getElementById("app");
  const running = state.route.name === "run" && state.run;
  document.body.classList.toggle("running", !!running);
  document.body.classList.toggle("desk", window.innerWidth >= 800 && !running);
  let html = "";
  if (state.route.name === "import-hash") html = "";
  else if (state.route.name === "list") html = viewList();
  else if (state.route.name === "edit") html = viewEdit();
  else if (state.route.name === "phase" || state.route.name === "special") html = viewPhase();
  else if (state.route.name === "count") html = viewCount();
  else if (state.route.name === "run") html = viewRun();
  else if (state.route.name === "settings") html = viewSettings();
  else if (state.route.name === "journal") html = viewJournal();
  else if (state.route.name === "share") html = viewShare();
  else if (state.route.name === "import") html = viewImport();
  else if (state.route.name === "done") html = viewDone();
  else html = viewList();
  if (state.toast) {
    html += `<div class="toast" role="status"><span>${esc(state.toast.text)}</span>${state.toast.undo ? '<button data-act="undo">Undo</button>' : ""}</div>`;
  }
  if (state.confirm) {
    html += `<div class="confirm" role="dialog" aria-modal="true"><div class="box"><p>${esc(state.confirm.text)}</p>
      <button class="btn solid-danger" data-act="confirm-ok">${esc(state.confirm.ok || "Delete")}</button>
      <button class="btn" data-act="confirm-no">Cancel</button></div></div>`;
  }
  if (state.scanning && state.route.name !== "import") stopScan();
  app.innerHTML = html;
  if (running) paintClock();
  else document.title = "Timer";
  if (state.route.name === "share") paintQR();
  if (state.scanning) attachScan();
}

/* ---------- Icons: one 24px set, 2px square-cap strokes, solid transport shapes ---------- */

const ICON = {
  back: '<path d="M20 12H5M11 5l-7 7 7 7"/>',
  arrow: '<path d="M4 12h15M13 5l7 7-7 7"/>',
  chev: '<path d="M9 5l7 7-7 7"/>',
  plus: '<path d="M12 4v16M4 12h16"/>',
  check: '<path d="M4 12.5l5 5L20 6.5"/>',
  grip: '<path d="M4 8h16M4 12h16M4 16h16"/>',
  pencil: '<path d="M4 20h4L19 9l-4-4L4 16zM13.5 6.5l4 4"/>',
  qr: '<path d="M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4z"/><path class="f" d="M14 14h3v3h-3zM17 17h3v3h-3zM6 6h2v2H6zM16 6h2v2h-2zM6 16h2v2H6z"/>',
  photo: '<path d="M3 6h18v14H3z"/><path d="M3 17l5-5 4 4 3-3 6 6"/><path class="f" d="M15 8h3v3h-3z"/>',
  more: '<path class="f" d="M3 10h4v4H3zM10 10h4v4h-4zM17 10h4v4h-4z"/>',
  play: '<path class="f" d="M6 3.5v17L20.5 12z"/>',
  pause: '<path class="f" d="M5 4h5v16H5zM14 4h5v16h-5z"/>',
  prev: '<path class="f" d="M4 4h3v16H4zM20 4v16L8.5 12z"/>',
  next: '<path class="f" d="M17 4h3v16h-3zM4 4v16l11.5-8z"/>',
  sound: '<path class="f" d="M3 9h4l6-5v16l-6-5H3z"/><path d="M16.5 9.5a3.5 3.5 0 0 1 0 5M19 7a7 7 0 0 1 0 10"/>',
  mute: '<path class="f" d="M3 9h4l6-5v16l-6-5H3z"/><path d="M16 9l6 6M22 9l-6 6"/>',
};

function icon(name, cls) {
  return `<svg class="i${cls ? " " + cls : ""}" viewBox="0 0 24 24" aria-hidden="true">${ICON[name]}</svg>`;
}

/* ---------- Shared pieces ---------- */

function bar(label) {
  return `<nav class="bar"><button class="back" data-act="close">${icon("back")}<span>${esc(label)}</span></button></nav>`;
}

function head(title, extra) {
  return `<header class="head"><h1>${esc(title)}</h1>${extra || ""}</header>`;
}

function stateCell(on) {
  return `<span class="state ${on ? "on" : ""}">${on ? "ON" : "OFF"}</span>`;
}

function toggleRow(act, key, on, label, sub) {
  return `<button class="row" data-act="${act}"${key ? ` data-key="${key}"` : ""} aria-pressed="${!!on}">
    <span class="tx"><span class="nm">${esc(label)}</span>${sub ? `<span class="sub">${esc(sub)}</span>` : ""}</span>
    ${stateCell(on)}
  </button>`;
}

function timeVal(seconds) {
  return seconds > 0
    ? `<span class="val">${esc(E.fmtRow(seconds))}</span>`
    : '<span class="val off">OFF</span>';
}

/* ---------- Home ---------- */

function viewList() {
  const run = state.run;
  const live = run && run.phases[run.index];
  const resume = live ? `<button class="resume" data-act="resume-run" style="${paint(tone(live.color))}">
      <span class="tx"><span class="lab">${run.paused ? "Paused" : "In progress"}</span><span class="nm">${esc(run.name)}</span></span>
      <span class="go-t">RESUME${icon("arrow")}</span>
    </button>` : "";
  // Swipe a row left to uncover DELETE, right to uncover EDIT (see the swipe handlers further down).
  const rows = state.workouts.map((w) => {
    const side = state.swiped && state.swiped.id === w.id ? state.swiped.side : "";
    const open = side ? ` open-${side} to-${side}` : "";
    const tab = (s) => (side === s ? "" : ' tabindex="-1"');
    return `<li class="wk${open}" data-swipe="${w.id}">
      <div class="wk-under">
        <button class="u-edit" data-act="edit" data-id="${w.id}"${tab("edit")}>Edit</button>
        <button class="u-del" data-act="swipe-delete" data-id="${w.id}"${tab("del")}>Delete</button>
      </div>
      <div class="wk-row">
        <button class="wk-main" data-act="edit" data-id="${w.id}">
          <span class="tx"><span class="nm">${esc(w.name)}</span><span class="sub">${esc(E.summary(w))}</span></span>
          <span class="val">${esc(E.fmtTotal(E.totalSeconds(w)))}</span>
        </button>
        <button class="go" style="${paint(tone(w.color || E.BETWEEN))}" data-act="play" data-id="${w.id}" aria-label="Start ${esc(w.name)}">${icon("play")}</button>
      </div>
    </li>`;
  }).join("");
  return `<div class="screen home">
    ${head("Workouts", '<button class="link" data-act="settings">Settings</button>')}
    ${resume}
    ${rows ? `<ul class="list">${rows}</ul>` : '<p class="empty">No workouts yet.</p>'}
    <div class="cells home-acts" style="--cols:2">
      <button data-act="add">${icon("plus")}<span>New workout</span></button>
      <button data-act="import">${icon("qr")}<span>Import workout</span></button>
    </div>
  </div>`;
}

/* ---------- Workout editor ---------- */

function viewEdit() {
  const w = findWorkout(state.route.id);
  if (!w) return missing();
  const fresh = state.freshId === w.id;
  const color = tone(w.color || E.BETWEEN);
  const rounds = w.rounds.map((rd, ri) => {
    const open = state.roundMenu === rd.id;
    const rows = rd.intervals.map((iv, ii) => intervalRow(ri, ii, iv)).join("");
    return `<div class="round-head">
        <span class="lab">Round ${ri + 1}</span>
        <button class="reps" data-act="repeats" data-r="${ri}" aria-label="Round ${ri + 1} repeats: ${rd.repeats}"><small>REPEATS</small>×${rd.repeats}</button>
        <button class="more" data-act="round-menu" data-id="${rd.id}" aria-label="Round ${ri + 1} actions" aria-expanded="${open}">${icon("more")}</button>
      </div>
      ${open ? `<div class="cells round-tools">
        <button data-act="round-up" data-r="${ri}"${ri === 0 ? " disabled" : ""}>Up</button>
        <button data-act="round-down" data-r="${ri}"${ri === w.rounds.length - 1 ? " disabled" : ""}>Down</button>
        <button data-act="round-dup" data-r="${ri}">Copy</button>
        <button class="danger" data-act="round-del" data-r="${ri}">Delete</button>
      </div>` : ""}
      ${rows}
      <button class="add quiet" data-act="add-interval" data-r="${ri}">${icon("plus")}Interval</button>`;
  }).join("");
  const templates = fresh ? `<div class="field"><span class="lab">Start from</span><div class="cells" style="--cols:3">
      <button data-act="template" data-key="tabata">Tabata</button>
      <button data-act="template" data-key="boxing">Boxing</button>
      <button data-act="template" data-key="circuit">Circuit</button>
    </div></div>` : "";
  return `<div class="screen docked">
    ${bar("Workouts")}
    <div class="title">
      <input data-bind="workout-name" value="${esc(w.name)}" maxlength="40" autocomplete="off" autocapitalize="words" enterkeyhint="done" placeholder="Name" aria-label="Workout name">
      <button class="rename" data-act="focus-name" aria-label="Rename workout">${icon("pencil")}</button>
      <button class="swatch" style="${paint(color)}" data-act="palette" data-target="workout" aria-label="Workout color" aria-expanded="${state.paletteFor === "workout"}"></button>
    </div>
    ${state.paletteFor === "workout" ? paletteHTML(w.color, "workout-color") : ""}
    ${templates}
    ${specialRow("prepare", "Prepare", "prepare", w.prepare)}
    ${rounds}
    <button class="add" data-act="add-round">${icon("plus")}Round</button>
    <div class="sec"><span class="lab">Whole workout</span></div>
    <button class="row" data-act="cycles">
      <span class="kind none"></span>
      <span class="tx"><span class="nm">Cycles</span><span class="sub">Play every round again</span></span>
      <span class="val">×${w.cycles}</span>${icon("chev", "chev")}
    </button>
    ${specialRow("between", "Rest between cycles", "between", w.restBetween)}
    ${specialRow("cooldown", "Cooldown", "cooldown", w.cooldown)}
    <button class="row" data-act="skip" aria-pressed="${!!w.skipFinalRest}">
      <span class="kind none"></span>
      <span class="tx"><span class="nm">No rest after last</span><span class="sub">Skip the rest at the end of each round</span></span>
      ${stateCell(w.skipFinalRest)}
    </button>
    <button class="row" data-act="voice-start" aria-pressed="${!!w.voiceStart}">
      <span class="kind none"></span>
      <span class="tx"><span class="nm">Start sets by voice</span><span class="sub">Work waits until you shout GO</span></span>
      ${stateCell(w.voiceStart)}
    </button>
    <div class="btns">
      <button class="btn" data-act="duplicate" data-id="${w.id}">Duplicate</button>
      <button class="btn" data-act="share" data-id="${w.id}">Share</button>
      <button class="btn danger" data-act="delete" data-id="${w.id}">Delete</button>
    </div>
    <div class="dock-gap"></div>
    <div class="dock">
      <div class="tot"><span class="lab">Total</span><b>${esc(E.fmtTotal(E.totalSeconds(w)))}</b><span class="sub">${esc(ending(w))}</span></div>
      <button class="btn primary" data-act="play" data-id="${w.id}">${icon("play")}Start</button>
    </div>
  </div>`;
}

function intervalRow(ri, ii, iv) {
  // Tap the row to edit the interval; drag the handle to reorder it within its round.
  return `<div class="iv" data-r="${ri}" data-i="${ii}">
    <button class="row" data-act="interval" data-r="${ri}" data-i="${ii}">
      <span class="kind" style="--c:${tone(E.colorFor(iv.kind))}"></span>
      <span class="tx"><span class="nm">${esc(iv.name)}</span></span>
      ${timeVal(iv.seconds)}
    </button>
    <span class="grip" data-grip aria-label="Drag to reorder ${esc(iv.name)}">${icon("grip")}</span>
  </div>`;
}

function specialRow(which, label, kind, seconds) {
  return `<button class="row" data-act="special" data-which="${which}">
    <span class="kind" style="--c:${tone(E.colorFor(kind))}"></span>
    <span class="tx"><span class="nm">${esc(label)}</span></span>
    ${timeVal(seconds)}${icon("chev", "chev")}
  </button>`;
}

function paletteHTML(current, act) {
  return `<div class="palette">${PALETTE.map((c) => {
    const on = c.toLowerCase() === String(current).toLowerCase();
    return `<button class="${on ? "on" : ""}" style="${paint(tone(c))}" data-act="${act}" data-color="${c}" aria-label="Color ${c}" aria-pressed="${on}">${on ? icon("check") : ""}</button>`;
  }).join("")}</div>`;
}

function ending(w) {
  const phases = E.expand(w);
  if (!phases.length) return "Add some time to run this";
  return "Ends on " + phases[phases.length - 1].name;
}

/* ---------- Time editor (an interval, prepare, cooldown, rest between cycles) ---------- */

function viewPhase() {
  const w = findWorkout(state.route.id);
  if (!w) return missing();
  const spec = phaseTarget(w, state.route);
  if (!spec) return missing();
  const iv = spec.interval;
  const kind = iv ? iv.kind : state.route.which;
  const chips = CHIPS.map((n) => `<button data-act="set-sec" data-n="${n}" class="${spec.seconds === n ? "on" : ""}">${esc(E.fmtRow(n))}</button>`).join("");
  const sounds = ["off", "beep", "bell", "voice"].map((s) =>
    `<button data-act="sound" data-sound="${s}" class="${spec.sound === s ? "on" : ""}">${s}</button>`
  ).join("");
  const title = iv
    ? `<div class="title"><input data-bind="interval-name" value="${esc(iv.name)}" maxlength="40" autocomplete="off" autocapitalize="words" enterkeyhint="done" placeholder="Name" aria-label="Interval name"><button class="rename" data-act="focus-name" aria-label="Rename interval">${icon("pencil")}</button></div>`
    : head(spec.name);
  const type = iv ? `<div class="field"><span class="lab">Type</span><div class="cells" style="--cols:2">
      <button data-act="kind" data-kind="work" class="${iv.kind === "work" ? "on" : ""}" style="--c:${tone(E.WORK)}">Work</button>
      <button data-act="kind" data-kind="rest" class="${iv.kind === "rest" ? "on" : ""}" style="--c:${tone(E.REST)}">Rest</button>
    </div></div>` : "";
  return `<div class="screen docked">
    ${bar(w.name)}
    ${title}
    <div class="big" style="--c:${tone(E.colorFor(kind))}">${esc(E.fmtClock(spec.seconds))}</div>
    <div class="cells big nocase" style="--cols:3">
      <button data-act="bump" data-d="-60">−1m</button>
      <button data-act="bump" data-d="-10">−10s</button>
      <button data-act="bump" data-d="-1">−1s</button>
      <button data-act="bump" data-d="60">+1m</button>
      <button data-act="bump" data-d="10">+10s</button>
      <button data-act="bump" data-d="1">+1s</button>
    </div>
    <div class="field"><span class="lab">Presets</span><div class="cells" style="--cols:4">${chips}</div></div>
    ${type}
    <div class="field"><span class="lab">Sound</span><div class="cells" style="--cols:4">${sounds}</div></div>
    ${iv ? '<button class="btn danger wide gap" data-act="delete-interval">Delete interval</button>' : ""}
    ${doneDock()}
  </div>`;
}

function phaseTarget(w, route) {
  if (route.name === "special" || route.which) {
    const which = route.which;
    if (which === "prepare") return { name: "Prepare", seconds: w.prepare, sound: w.prepareSound || "bell", set: (n) => { w.prepare = n; }, setSound: (s) => { w.prepareSound = s; } };
    if (which === "cooldown") return { name: "Cooldown", seconds: w.cooldown, sound: w.cooldownSound || "bell", set: (n) => { w.cooldown = n; }, setSound: (s) => { w.cooldownSound = s; } };
    if (which === "between") return { name: "Rest between cycles", seconds: w.restBetween, sound: w.betweenSound || "beep", set: (n) => { w.restBetween = n; }, setSound: (s) => { w.betweenSound = s; } };
  }
  const rd = w.rounds[route.round];
  const iv = rd && rd.intervals[route.index];
  if (!iv) return null;
  return {
    name: iv.name,
    seconds: iv.seconds,
    sound: iv.sound || "beep",
    interval: iv,
    set: (n) => { iv.seconds = n; },
    round: rd,
    index: route.index,
  };
}

/* ---------- Count editor (round repeats, cycles) ---------- */

function viewCount() {
  const w = findWorkout(state.route.id);
  if (!w) return missing();
  const repeats = state.route.which === "repeats";
  const rd = repeats ? w.rounds[state.route.round] : null;
  if (repeats && !rd) return missing();
  const value = repeats ? rd.repeats : w.cycles;
  const title = repeats ? "Round " + (state.route.round + 1) + " repeats" : "Cycles";
  const chips = COUNT_CHIPS.map((n) => `<button data-act="set-count" data-n="${n}" class="${value === n ? "on" : ""}">${n}</button>`).join("");
  return `<div class="screen docked">
    ${bar(w.name)}
    ${head(title)}
    <label class="big count-in"><span aria-hidden="true">×</span><input data-bind="count" type="text" inputmode="numeric" pattern="[0-9]*" maxlength="2" value="${value}" autocomplete="off" enterkeyhint="done" aria-label="${esc(title)}, 1 to 99"></label>
    <div class="cells big" style="--cols:2">
      <button data-act="bump-count" data-d="-1" aria-label="One less">−1</button>
      <button data-act="bump-count" data-d="1" aria-label="One more">+1</button>
    </div>
    <div class="field"><span class="lab">Presets</span><div class="cells" style="--cols:3">${chips}</div></div>
    <p class="note">${repeats ? "How many times this round's intervals play." : "How many times the whole set of rounds plays."} Tap the number to type one.</p>
    ${doneDock()}
  </div>`;
}

// Sub-editors save as you go; this bar says so and takes you back to the workout.
function doneDock() {
  return `<div class="dock-gap"></div>
    <div class="dock">
      <span class="saved">${icon("check")}Saved as you go</span>
      <button class="btn primary" data-act="close">Done</button>
    </div>`;
}

/* ---------- Run ---------- */

function viewRun() {
  const run = state.run;
  if (!run) return `<div class="screen">${bar("Workouts")}<p class="empty">Nothing is running.</p></div>`;
  const phase = run.phases[run.index];
  if (!phase) return viewDone();
  const after = run.phases[run.index + 1];
  const land = window.innerWidth > window.innerHeight;
  const ready = !!run.ready;
  const clock = ready ? readyClock(phase) : E.fmtClock(phase.seconds);
  const counts = [];
  if ((phase.kind === "work" || phase.kind === "rest") && phase.reps > 1) counts.push(["Round", phase.rep + "/" + phase.reps]);
  if (phase.cycles > 1) counts.push(["Cycle", phase.cycle + "/" + phase.cycles]);
  const headHTML = `<header class="run-head">
      <button class="ib awake ${awakeState === "on" ? "on" : ""}" data-act="awake" aria-label="${awakeState === "on" ? "Screen staying on" : "Tap to keep the screen on"}"><i></i></button>
      <span class="nm">${esc(run.name)}</span>
      <span class="el" id="elapsed"></span>
      <button class="ib" data-act="mute" aria-label="${run.muted ? "Unmute" : "Mute"}" aria-pressed="${!!run.muted}">${icon(run.muted ? "mute" : "sound")}</button>
    </header>`;
  // A set waiting for GO: the whole field is a start button too, and the bar shows the mic level.
  const tag = ready
    ? `<span class="tag">${mic.denied ? "TAP TO START" : esc(E.fmtClock(phase.seconds))}</span>`
    : run.paused ? '<span class="tag">PAUSED</span>' : "";
  const stage = `<section class="stage${ready ? " ready" : ""}" style="${paint(tone(phase.color))}"${ready ? ` data-act="go" aria-label="Start ${esc(phase.name)}"` : ""}>
      <div class="stage-top"><h2 class="stage-name">${esc(phase.name)}</h2>${tag}</div>
      <div class="clock-box"><span id="clock" style="--n:${clock.length}">${esc(clock)}</span></div>
      <div class="counts">${counts.map(([label, value]) => `<div><span class="lab">${label}</span><b>${value}</b></div>`).join("")}</div>
      <div class="prog"><i id="prog"></i></div>
    </section>`;
  const next = `<div class="next" style="${paint(after ? tone(after.color) : "#ffffff")}">
      <span class="tx"><span class="lab">Next</span><span class="nm">${after ? esc(after.name) : "Finish"}</span></span>
      ${after ? `<span class="val">${esc(E.fmtRow(after.seconds))}</span>` : ""}
    </div>`;
  const controls = `${run.paused ? '<button class="end" data-act="stop">End workout</button>' : ""}
    <div class="ctrl">
      <button data-act="prev" aria-label="Previous interval">${icon("prev")}</button>
      ${ready
        ? `<button class="pp" id="pause" data-act="go" aria-label="Start ${esc(phase.name)}">${icon("play")}</button>`
        : `<button class="pp" id="pause" data-act="pause" aria-label="${run.paused ? "Resume" : "Pause"}">${icon(run.paused ? "play" : "pause")}</button>`}
      <button data-act="next" aria-label="Next interval">${icon("next")}</button>
    </div>`;
  const paused = run.paused ? " paused" : "";
  if (land) return `<div class="run land${paused}">${stage}<aside class="side">${headHTML}${next}${controls}</aside></div>`;
  return `<div class="run port${paused}">${headHTML}${stage}${next}${controls}</div>`;
}

/* ---------- Settings ---------- */

function viewSettings() {
  const s = state.settings;
  const row = (key, label, sub) => toggleRow("setting", key, s[key], label, sub);
  return `<div class="screen">
    ${bar("Workouts")}
    ${head("Settings")}
    <div class="sec"><span class="lab">Sound</span></div>
    ${row("sound", "Sounds", "Bell, beep, countdown, and tick")}
    ${row("countdown", "3-2-1 countdown", "A beep on each of the last three seconds")}
    ${row("halfway", "Halfway mark", "A cue mid-way through intervals of 20 seconds or more")}
    ${row("tick", "Ticking", "A quiet click each second")}
    <div class="sec"><span class="lab">Voice</span></div>
    ${row("voice", "Voice guidance", "Calls out the round and the interval")}
    ${voicePicker()}
    <button class="btn wide" data-act="test-sound">Test sound and voice</button>
    <div class="sec"><span class="lab">Screen</span></div>
    ${row("wake", "Keep screen awake", "Stays on for the whole workout, even while paused")}
    ${row("flash", "Screen flash", "A white flash on each interval change")}
    ${row("vibrate", "Vibration", "A pulse on each interval change")}
    ${row("pale", "Pale colors", "Softer versions of the interval colors")}
    <div class="sec"><span class="lab">Alerts</span></div>
    ${toggleRow("notify", "", notifyOn(), "Background alerts", notifyNote())}
    <div class="sec"><span class="lab">Data</span></div>
    <button class="row" data-act="journal"><span class="tx"><span class="nm">Journal</span><span class="sub">Finished and stopped workouts</span></span>${icon("chev", "chev")}</button>
    <button class="row" data-act="import"><span class="tx"><span class="nm">Import a workout</span><span class="sub">Scan a QR code, or paste a link</span></span>${icon("chev", "chev")}</button>
    <p class="note">Leave this page open while you train. If a test is silent, flip the phone's side switch off silent and raise the volume. Workouts stay on this device.</p>
  </div>`;
}

function notifyPermission() {
  return typeof Notification === "undefined" ? "unsupported" : Notification.permission;
}

function notifyOn() {
  return !!state.settings.notify && notifyPermission() === "granted";
}

function notifyNote() {
  const p = notifyPermission();
  if (p === "unsupported") return "This browser can't show notifications";
  if (p === "denied") return "Blocked. Allow notifications for this site in the browser's settings";
  return "A notification at each interval while the timer is in the background";
}

function voicePicker() {
  const voices = voiceRoster();
  if (!voices.length) return "";
  const id = currentVoiceId();
  const picked = voices.find((voice) => voice.id === id);
  const cells = voices.map((voice) => `<button class="${voice.id === id ? "on" : ""}" data-act="voice" data-id="${esc(voice.id)}" aria-pressed="${voice.id === id}">${esc(voice.name)}</button>`).join("");
  return `<div class="field tight"><span class="lab">Coach</span><div class="cells" style="--cols:3">${cells}</div>
    ${picked ? `<p class="note">${esc(picked.name)} · ${esc(picked.note)}</p>` : ""}</div>`;
}

/* ---------- Journal, share, import ---------- */

function viewJournal() {
  const rows = state.journal.map((j) => {
    const status = j.status === "done" ? "Finished" : "Stopped";
    const planned = j.status !== "done" && j.planned ? " of " + E.fmtTotal(j.planned) : "";
    return `<div class="row">
      <span class="tx"><span class="nm">${esc(j.name)}</span><span class="sub">${esc(when(j.at))} · ${status}${esc(planned)}</span></span>
      <span class="val">${esc(E.fmtTotal(j.elapsed))}</span>
    </div>`;
  }).join("");
  return `<div class="screen">
    ${bar("Settings")}
    ${head("Journal")}
    ${rows || '<p class="empty">Finished and stopped workouts show up here.</p>'}
    ${state.journal.length ? '<button class="btn danger wide" data-act="clear-journal">Clear journal</button>' : ""}
  </div>`;
}

function when(ts) {
  try {
    return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(ts);
  } catch (err) {
    return "";
  }
}

function viewShare() {
  const w = findWorkout(state.route.id);
  if (!w) return missing();
  const url = location.origin + "/#w=" + E.encodeShare(w);
  return `<div class="screen">
    ${bar(w.name)}
    ${head("Share")}
    <p class="note">Scan this with the timer's Import on the other phone, or send the link. Either adds ${esc(w.name)} there.</p>
    <div class="qr" data-qr="${esc(url)}" role="img" aria-label="QR code for ${esc(w.name)}"></div>
    <textarea class="code short" rows="2" readonly data-share-url aria-label="Share link">${esc(url)}</textarea>
    <div class="stack-btns"><button class="btn primary tall" data-act="copy">Copy link</button></div>
  </div>`;
}

function viewImport() {
  const scan = state.scanning ? `<div class="scan"><video id="scan-video" playsinline muted autoplay></video><i class="scan-frame"></i></div>
    <button class="btn wide" data-act="scan-stop">Stop scanning</button>` : `<div class="stack-btns">
      <button class="btn primary tall" data-act="scan">${icon("qr")}Scan QR code</button>
      <label class="btn tall">${icon("photo")}From a photo<input class="vh" type="file" accept="image/*" data-qr-photo></label>
    </div>`;
  return `<div class="screen">
    ${bar(state.importFrom === "settings" ? "Settings" : "Workouts")}
    ${head("Import")}
    <p class="note">Scan the QR code on the other phone's Share screen, pick a photo or screenshot of one, or paste a link.</p>
    ${scan}
    <div class="sec"><span class="lab">Or paste a link</span></div>
    <textarea class="code" id="import-box" placeholder="Paste a workout link or code" aria-label="Workout link or code"></textarea>
    <div class="stack-btns"><button class="btn tall" data-act="do-import">Add workout</button></div>
  </div>`;
}

/* ---------- Finish ---------- */

function viewDone() {
  const last = state.lastResult;
  if (!last) {
    return `<div class="screen docked">
      <h1 class="done-h">Done</h1>
      <div class="dock"><button class="btn" data-act="list">Close</button></div>
    </div>`;
  }
  const finished = last.status === "done";
  return `<div class="screen docked">
    <h1 class="done-h" style="--c:${finished ? tone(E.WORK) : "var(--fg)"}">${finished ? "Complete" : "Stopped"}</h1>
    <div class="row kv"><span class="lab">Workout</span><span class="nm">${esc(last.name)}</span></div>
    <div class="row kv"><span class="lab">Time</span><span class="val">${esc(E.fmtTotal(last.elapsed))}</span></div>
    ${!finished && last.planned ? `<div class="row kv"><span class="lab">Planned</span><span class="val">${esc(E.fmtTotal(last.planned))}</span></div>` : ""}
    <p class="note">Saved to the journal.</p>
    <div class="dock-gap"></div>
    <div class="dock">
      <button class="btn" data-act="list">Close</button>
      ${last.workoutId && findWorkout(last.workoutId) ? `<button class="btn primary" data-act="again" data-id="${last.workoutId}">${icon("play")}Again</button>` : ""}
    </div>
  </div>`;
}

function missing() {
  return `<div class="screen">
    ${bar("Workouts")}
    <p class="empty">That workout is gone.</p>
  </div>`;
}

/* ---------- Swipe a workout row: left uncovers DELETE, right uncovers EDIT ---------- */

const SWIPE_OPEN = 112; // button width; matches --act in the CSS

// How far an open row sits aside: the button plus the table margin on that side, as the CSS does.
function swipeOffset(row, side) {
  const cs = getComputedStyle(row);
  return SWIPE_OPEN + parseFloat(side === "del" ? cs.paddingRight : cs.paddingLeft);
}
let swipe = null;
let swipeEndedAt = 0;

function swipeStart(event) {
  if (event.pointerType === "mouse" && event.button !== 0) return;
  const li = event.target.closest(".wk[data-swipe]");
  if (!li || event.target.closest(".wk-under")) return;
  const open = state.swiped && state.swiped.id === li.dataset.swipe ? state.swiped.side : "";
  const row = li.querySelector(".wk-row");
  swipe = {
    id: li.dataset.swipe,
    li,
    row,
    del: swipeOffset(row, "del"),
    edit: swipeOffset(row, "edit"),
    pointerId: event.pointerId,
    x0: event.clientX,
    y0: event.clientY,
    t0: Date.now(),
    base: 0,
    x: 0,
    axis: null,
  };
  swipe.base = open === "del" ? -swipe.del : open === "edit" ? swipe.edit : 0;
}

function swipeMove(event) {
  const s = swipe;
  if (!s || event.pointerId !== s.pointerId) return;
  if (!s.li.isConnected) { swipe = null; return; }
  const dx = event.clientX - s.x0;
  const dy = event.clientY - s.y0;
  if (!s.axis) {
    if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
    s.axis = Math.abs(dx) > Math.abs(dy) ? "x" : "y";
    if (s.axis === "y") return;
    // One row open at a time.
    document.querySelectorAll(".wk[class*='open-']").forEach((el) => { if (el !== s.li) setSwipeSide(el, ""); });
    s.li.classList.add("dragging");
    s.li.classList.remove("open-del", "open-edit");
    try { s.li.setPointerCapture(event.pointerId); } catch (err) { /* capture is a nicety */ }
  }
  if (s.axis !== "x") return;
  const width = s.li.clientWidth;
  s.x = Math.max(-width, Math.min(width, s.base + dx));
  s.row.style.transform = "translateX(" + s.x + "px)";
  s.li.classList.toggle("to-del", s.x < 0);
  s.li.classList.toggle("to-edit", s.x > 0);
}

function swipeEnd(event) {
  const s = swipe;
  if (!s || event.pointerId !== s.pointerId) return;
  swipe = null;
  if (s.axis !== "x") return;
  swipeEndedAt = Date.now();
  s.li.classList.remove("dragging");
  s.row.style.transform = "";
  let side = "";
  if (event.type !== "pointercancel") {
    const moved = s.x - s.base;
    if (Date.now() - s.t0 < 250 && Math.abs(moved) > 24) {
      // A quick flick: toward a side opens it, back toward the middle closes.
      if (moved < 0) side = s.base > 0 ? "" : "del";
      else side = s.base < 0 ? "" : "edit";
    } else if (s.x <= -s.del / 2) side = "del";
    else if (s.x >= s.edit / 2) side = "edit";
  }
  state.swiped = side ? { id: s.id, side } : null;
  setSwipeSide(s.li, side);
  if (side && state.settings.vibrate && navigator.vibrate) navigator.vibrate(10);
}

function setSwipeSide(li, side) {
  li.classList.toggle("open-del", side === "del");
  li.classList.toggle("open-edit", side === "edit");
  li.classList.toggle("to-del", side === "del");
  li.classList.toggle("to-edit", side === "edit");
  li.querySelectorAll(".wk-under button").forEach((b) => {
    b.tabIndex = (side === "edit" && b.classList.contains("u-edit")) || (side === "del" && b.classList.contains("u-del")) ? 0 : -1;
  });
}

function closeSwipe() {
  state.swiped = null;
  document.querySelectorAll(".wk[class*='open-']").forEach((el) => setSwipeSide(el, ""));
}

// The click that ends a drag must not also open or start the workout under the finger.
function swallowSwipeClick(event) {
  if (Date.now() - swipeEndedAt < 400) {
    event.preventDefault();
    event.stopPropagation();
  }
}

/* ---------- Drag an interval by its handle to reorder it within its round ---------- */

let reorder = null;

function reorderStart(event) {
  const grip = event.target.closest("[data-grip]");
  if (!grip || (event.pointerType === "mouse" && event.button !== 0)) return;
  const item = grip.closest(".iv");
  const ri = +item.dataset.r;
  const items = [...document.querySelectorAll(`.iv[data-r="${ri}"]`)];
  if (items.length < 2) return;
  event.preventDefault();
  reorder = {
    ri,
    items,
    item,
    from: items.indexOf(item),
    to: items.indexOf(item),
    // Document positions, so scrolling mid-drag doesn't throw the math off.
    rects: items.map((el) => {
      const r = el.getBoundingClientRect();
      return { top: r.top + window.scrollY, h: r.height };
    }),
    pointerId: event.pointerId,
    y0: event.clientY + window.scrollY,
    clientY: event.clientY,
    raf: 0,
  };
  item.classList.add("lifting");
  document.body.classList.add("reordering");
  try { grip.setPointerCapture(event.pointerId); } catch (err) { /* capture is a nicety */ }
  if (state.settings.vibrate && navigator.vibrate) navigator.vibrate(10);
  reorder.raf = requestAnimationFrame(reorderScroll);
}

function reorderMove(event) {
  if (!reorder || event.pointerId !== reorder.pointerId) return;
  reorder.clientY = event.clientY;
  reorderLayout();
}

function reorderLayout() {
  const r = reorder;
  if (!r.item.isConnected) { reorderStop(); return; }
  const me = r.rects[r.from];
  const first = r.rects[0];
  const last = r.rects[r.rects.length - 1];
  const dy = Math.max(first.top - me.top, Math.min(last.top + last.h - me.top - me.h, r.clientY + window.scrollY - r.y0));
  r.item.style.transform = "translateY(" + dy + "px)";
  const center = me.top + me.h / 2 + dy;
  let to = 0;
  r.rects.forEach((rc, i) => { if (i !== r.from && rc.top + rc.h / 2 < center) to++; });
  r.to = to;
  r.items.forEach((el, i) => {
    if (i === r.from) return;
    let shift = 0;
    if (r.from < to && i > r.from && i <= to) shift = -me.h;
    if (r.from > to && i >= to && i < r.from) shift = me.h;
    el.style.transform = shift ? "translateY(" + shift + "px)" : "";
  });
}

// Near the top edge or the bottom bar, scroll so long rounds can be reordered too.
function reorderScroll() {
  const r = reorder;
  if (!r) return;
  const dock = document.querySelector(".dock");
  const bottom = window.innerHeight - (dock ? dock.offsetHeight : 0) - 64;
  let v = 0;
  if (r.clientY < 64) v = -Math.min(16, Math.ceil((64 - r.clientY) / 4));
  else if (r.clientY > bottom) v = Math.min(16, Math.ceil((r.clientY - bottom) / 4));
  if (v) {
    window.scrollBy(0, v);
    reorderLayout();
  }
  if (reorder) reorder.raf = requestAnimationFrame(reorderScroll);
}

function reorderStop() {
  const r = reorder;
  reorder = null;
  if (r) cancelAnimationFrame(r.raf);
  document.body.classList.remove("reordering");
  return r;
}

function reorderEnd(event) {
  if (!reorder || event.pointerId !== reorder.pointerId) return;
  const r = reorderStop();
  swipeEndedAt = Date.now();
  const w = findWorkout(state.route.id);
  const rd = w && w.rounds[r.ri];
  if (event.type !== "pointercancel" && rd && r.to !== r.from) {
    const [iv] = rd.intervals.splice(r.from, 1);
    rd.intervals.splice(r.to, 0, iv);
    touch(w);
  }
  render();
}

function onClick(event) {
  const t = event.target.closest("[data-act]");
  // With a row swiped open, a tap anywhere but its uncovered button just closes it.
  if (state.swiped && !(t && t.closest(".wk-under"))) return closeSwipe();
  state.swiped = null;
  if (!t) {
    if (state.roundMenu || state.paletteFor) {
      state.roundMenu = null;
      state.paletteFor = null;
      render();
    }
    return;
  }
  const act = t.dataset.act;
  if (act !== "round-menu") state.roundMenu = null;
  if (act === "close") return close();
  if (act === "list") return replace({ name: "list" });
  if (act === "settings") return push({ name: "settings" });
  if (act === "journal") return push({ name: "journal" });
  if (act === "import") {
    state.importFrom = state.route.name === "settings" ? "settings" : "list";
    return push({ name: "import" });
  }
  if (act === "add") return addWorkout();
  if (act === "edit") return push({ name: "edit", id: t.dataset.id });
  if (act === "play") return startWorkout(t.dataset.id);
  if (act === "awake") { holdAwake(true); render(); return; }
  if (act === "test-sound") return testSound();
  if (act === "resume-run") return resumeRun();
  if (act === "duplicate") return duplicate(t.dataset.id);
  if (act === "share") return push({ name: "share", id: t.dataset.id });
  if (act === "delete") return askDelete(t.dataset.id);
  if (act === "swipe-delete") return removeWorkout(t.dataset.id);
  if (act === "confirm-ok") return confirmOk();
  if (act === "confirm-no") { state.confirm = null; return render(); }
  if (act === "undo") return undo();
  if (act === "palette") {
    state.paletteFor = state.paletteFor === t.dataset.target ? null : t.dataset.target;
    return render();
  }
  if (act === "workout-color") return setWorkoutColor(t.dataset.color);
  if (act === "template") return applyTemplate(t.dataset.key);
  if (act === "special") return push({ name: "special", id: state.route.id, which: t.dataset.which });
  if (act === "interval") return push({ name: "phase", id: state.route.id, round: +t.dataset.r, index: +t.dataset.i });
  if (act === "repeats") return push({ name: "count", id: state.route.id, which: "repeats", round: +t.dataset.r });
  if (act === "cycles") return push({ name: "count", id: state.route.id, which: "cycles" });
  if (act === "add-interval") return addInterval(+t.dataset.r);
  if (act === "add-round") return addRound();
  if (act === "round-menu") {
    state.roundMenu = state.roundMenu === t.dataset.id ? null : t.dataset.id;
    return render();
  }
  if (act === "round-up") return moveRound(+t.dataset.r, -1);
  if (act === "round-down") return moveRound(+t.dataset.r, 1);
  if (act === "round-dup") return dupRound(+t.dataset.r);
  if (act === "round-del") return delRound(+t.dataset.r);
  if (act === "skip") return toggleSkip();
  if (act === "voice-start") return toggleVoiceStart();
  if (act === "bump") return bumpSeconds(+t.dataset.d);
  if (act === "set-sec") return bumpSeconds(0, +t.dataset.n);
  if (act === "kind") return setKind(t.dataset.kind);
  if (act === "sound") return setSound(t.dataset.sound);
  if (act === "delete-interval") return deleteInterval();
  if (act === "bump-count") return bumpCount(+t.dataset.d);
  if (act === "set-count") return bumpCount(0, +t.dataset.n);
  if (act === "setting") return toggleSetting(t.dataset.key);
  if (act === "voice") return pickCoach(t.dataset.id);
  if (act === "notify") return toggleNotify();
  if (act === "clear-journal") return clearJournal();
  if (act === "copy") return copyShare();
  if (act === "do-import") return doImport();
  if (act === "scan") return startScan();
  if (act === "scan-stop") { stopScan(); return render(); }
  if (act === "focus-name") {
    const input = document.querySelector(".title input");
    if (input) { input.focus(); input.select(); }
    return;
  }
  if (act === "pause") return togglePause();
  if (act === "go") return goSet();
  if (act === "mute") return toggleMute();
  if (act === "prev") return skip(-1);
  if (act === "next") return skip(1);
  if (act === "stop") return stopRun();
  if (act === "again") return startWorkout(t.dataset.id);
}

function onInput(event) {
  const t = event.target;
  const w = findWorkout(state.route.id);
  if (!w) return;
  if (t.dataset.bind === "workout-name") {
    w.name = t.value.slice(0, 40);
    touch(w);
  }
  if (t.dataset.bind === "count") {
    const digits = t.value.replace(/\D/g, "").slice(0, 2);
    if (digits !== t.value) t.value = digits;
    if (!digits || +digits < 1) return;
    const n = E.clampCount(+digits);
    if (state.route.which === "repeats") {
      const rd = w.rounds[state.route.round];
      if (!rd) return;
      rd.repeats = n;
    } else {
      w.cycles = n;
    }
    touch(w);
    document.querySelectorAll('[data-act="set-count"]').forEach((b) => b.classList.toggle("on", +b.dataset.n === n));
  }
  if (t.dataset.bind === "interval-name") {
    const spec = phaseTarget(w, state.route);
    if (spec && spec.interval) {
      spec.interval.name = t.value.slice(0, 40) || (spec.interval.kind === "rest" ? "Rest" : "Work");
      touch(w);
    }
  }
}

function addWorkout() {
  const w = E.workout({ name: "My workout" });
  state.workouts.unshift(w);
  state.freshId = w.id;
  saveWorkouts();
  push({ name: "edit", id: w.id });
}

function duplicate(id) {
  const w = findWorkout(id);
  if (!w) return;
  const copy = JSON.parse(JSON.stringify(w));
  copy.id = E.uid();
  copy.name = (w.name + " copy").slice(0, 40);
  copy.created = Date.now();
  copy.rounds.forEach((rd) => {
    rd.id = E.uid();
    rd.intervals.forEach((iv) => { iv.id = E.uid(); });
  });
  state.workouts.unshift(copy);
  touch(copy);
  toast("Duplicated " + w.name);
  if (state.route.name === "edit") replace({ name: "edit", id: copy.id });
  else render();
}

function askDelete(id) {
  const w = findWorkout(id);
  if (!w) return;
  state.confirm = {
    text: "Delete " + w.name + "?",
    ok: "Delete",
    run: () => removeWorkout(id),
  };
  render();
}

function confirmOk() {
  const fn = state.confirm && state.confirm.run;
  state.confirm = null;
  if (fn) fn();
}

function removeWorkout(id) {
  const i = state.workouts.findIndex((w) => w.id === id);
  if (i < 0) return;
  const [w] = state.workouts.splice(i, 1);
  saveWorkouts();
  toast("Deleted " + w.name, () => {
    state.workouts.splice(i, 0, w);
    saveWorkouts();
    render();
  });
  if (state.route.name === "edit" && state.route.id === id) replace({ name: "list" });
  else render();
}

function toast(text, undo) {
  state.toast = { text, undo: undo || null };
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    state.toast = null;
    render();
  }, 5000);
}

function undo() {
  const fn = state.toast && state.toast.undo;
  state.toast = null;
  if (fn) fn();
  else render();
}

function setWorkoutColor(color) {
  const w = findWorkout(state.route.id);
  if (!w) return;
  w.color = color;
  state.paletteFor = null;
  touch(w);
  render();
}

function applyTemplate(key) {
  const w = findWorkout(state.route.id);
  const src = E.presets().find((p) => p.name.toLowerCase() === key);
  if (!w || !src) return;
  w.name = src.name;
  w.color = src.color;
  w.prepare = src.prepare;
  w.cooldown = src.cooldown;
  w.cycles = src.cycles;
  w.restBetween = src.restBetween;
  w.skipFinalRest = src.skipFinalRest;
  w.rounds = src.rounds;
  touch(w);
  render();
}

function addInterval(ri) {
  const w = findWorkout(state.route.id);
  if (!w) return;
  if (!w.rounds.length) w.rounds.push(E.round(1, []));
  const rd = w.rounds[Math.max(0, Math.min(ri, w.rounds.length - 1))];
  const last = rd.intervals[rd.intervals.length - 1];
  if (!last || last.kind === "rest") {
    const prev = [...rd.intervals].reverse().find((iv) => iv.kind === "work");
    rd.intervals.push(E.interval("work", "Work", prev ? prev.seconds : 30));
  } else {
    rd.intervals.push(E.interval("rest", "Rest", Math.min(last.seconds, Math.max(5, Math.round(last.seconds / 2)))));
  }
  touch(w);
  render();
}

function addRound() {
  const w = findWorkout(state.route.id);
  if (!w) return;
  const last = w.rounds[w.rounds.length - 1];
  w.rounds.push(last ? cloneRound(last) : E.round(1, [E.interval("work", "Work", 30)]));
  touch(w);
  render();
}

function cloneRound(rd) {
  return E.round(rd.repeats, rd.intervals.map((iv) => {
    const n = E.interval(iv.kind, iv.name, iv.seconds);
    n.sound = iv.sound;
    return n;
  }));
}

function moveRound(i, dir) {
  const w = findWorkout(state.route.id);
  if (!w) return;
  const j = i + dir;
  if (j < 0 || j >= w.rounds.length) return;
  const [rd] = w.rounds.splice(i, 1);
  w.rounds.splice(j, 0, rd);
  state.roundMenu = null;
  touch(w);
  render();
}

function dupRound(i) {
  const w = findWorkout(state.route.id);
  if (!w || !w.rounds[i]) return;
  w.rounds.splice(i + 1, 0, cloneRound(w.rounds[i]));
  state.roundMenu = null;
  touch(w);
  render();
}

function delRound(i) {
  const w = findWorkout(state.route.id);
  if (!w) return;
  if (w.rounds.length === 1) {
    toast("A workout needs a round");
    state.roundMenu = null;
    return render();
  }
  w.rounds.splice(i, 1);
  state.roundMenu = null;
  touch(w);
  render();
}

function toggleSkip() {
  const w = findWorkout(state.route.id);
  if (!w) return;
  w.skipFinalRest = !w.skipFinalRest;
  touch(w);
  render();
}

function toggleVoiceStart() {
  const w = findWorkout(state.route.id);
  if (!w) return;
  w.voiceStart = !w.voiceStart;
  touch(w);
  render();
}

function bumpSeconds(delta, absolute) {
  const w = findWorkout(state.route.id);
  if (!w) return;
  const spec = phaseTarget(w, state.route);
  if (!spec) return;
  const next = absolute == null ? E.clampSeconds(spec.seconds + delta) : E.clampSeconds(absolute);
  spec.set(next);
  touch(w);
  render();
}

function setKind(kind) {
  const w = findWorkout(state.route.id);
  const spec = w && phaseTarget(w, state.route);
  if (!spec || !spec.interval) return;
  spec.interval.kind = kind === "rest" ? "rest" : "work";
  if (spec.interval.name === "Work" || spec.interval.name === "Rest") {
    spec.interval.name = spec.interval.kind === "rest" ? "Rest" : "Work";
  }
  touch(w);
  render();
}

function setSound(sound) {
  const w = findWorkout(state.route.id);
  const spec = w && phaseTarget(w, state.route);
  if (!spec) return;
  if (spec.setSound) spec.setSound(sound);
  else if (spec.interval) spec.interval.sound = sound;
  touch(w);
  render();
}

function deleteInterval() {
  const w = findWorkout(state.route.id);
  const spec = w && phaseTarget(w, state.route);
  if (!spec || !spec.round) return;
  if (spec.round.intervals.length === 1 && w.rounds.length === 1) {
    toast("Keep at least one interval");
    return render();
  }
  spec.round.intervals.splice(spec.index, 1);
  if (!spec.round.intervals.length) w.rounds.splice(state.route.round, 1);
  touch(w);
  replace({ name: "edit", id: w.id });
}

function bumpCount(delta, absolute) {
  const w = findWorkout(state.route.id);
  if (!w) return;
  if (state.route.which === "repeats") {
    const rd = w.rounds[state.route.round];
    if (!rd) return;
    rd.repeats = E.clampCount(absolute == null ? rd.repeats + delta : absolute);
  } else {
    w.cycles = E.clampCount(absolute == null ? w.cycles + delta : absolute);
  }
  touch(w);
  render();
}

function toggleSetting(key) {
  if (!(key in defaultSettings) || key === "voiceId") return;
  state.settings[key] = !state.settings[key];
  saveSettings();
  render();
}

function voiceRoster() {
  const pack = window.TIMER_VOICES;
  return pack && Array.isArray(pack.voices) ? pack.voices : [];
}

function currentVoiceId() {
  const voices = voiceRoster();
  if (voices.some((voice) => voice.id === state.settings.voiceId)) return state.settings.voiceId;
  return voices.length ? voices[0].id : "";
}

function phraseSlug(text) {
  return String(text || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

function voiceUrl(text) {
  const pack = window.TIMER_VOICES;
  const id = currentVoiceId();
  const slug = phraseSlug(text);
  if (!pack || !id || !pack.lines || !pack.lines.includes(slug)) return "";
  return `/voices/${id}/${slug}.${pack.ext || "mp3"}`;
}

function pickCoach(id) {
  if (!voiceRoster().some((voice) => voice.id === id)) return;
  state.settings.voiceId = id;
  saveSettings();
  prefetchVoice();
  render();
}

function prefetchVoice() {
  const pack = window.TIMER_VOICES;
  const id = currentVoiceId();
  if (!pack || !id || !pack.lines) return;
  const ext = pack.ext || "mp3";
  for (const slug of pack.lines) fetch(`/voices/${id}/${slug}.${ext}`).catch(() => {});
  for (const kind of SFX) fetch("/sfx/" + kind + ".mp3").catch(() => {});
}

// Background alerts: the setting only counts as on while the browser also grants permission.
function toggleNotify() {
  if (notifyOn()) {
    state.settings.notify = false;
    saveSettings();
    return render();
  }
  const permission = notifyPermission();
  if (permission === "unsupported" || permission === "denied") {
    toast(notifyNote());
    return render();
  }
  let settled = false;
  const answer = (result) => {
    if (settled) return;
    settled = true;
    state.settings.notify = result === "granted";
    saveSettings();
    if (result !== "granted") toast("Notifications were not allowed");
    render();
  };
  try {
    // Older Safari takes a callback; everything else returns a promise.
    const pending = Notification.requestPermission(answer);
    if (pending && pending.then) pending.then(answer, () => answer("denied"));
  } catch (err) {
    answer("denied");
  }
}

function notifyPhase(phase) {
  if (notifyPermission() !== "granted") return;
  const title = phase.name;
  const options = {
    body: phase.nextName && phase.nextName !== "Done" ? "Up next: " + phase.nextName : "Last interval",
    tag: "timer",
    renotify: true,
    silent: true,
    icon: "/icon-192.png",
  };
  const direct = () => {
    try { new Notification(title, options); } catch (err) { /* Android needs the service worker */ }
  };
  // Android Chrome refuses `new Notification`; the service worker can always show one.
  if (navigator.serviceWorker && navigator.serviceWorker.getRegistration) {
    navigator.serviceWorker.getRegistration()
      .then((reg) => (reg ? reg.showNotification(title, options) : direct()))
      .catch(direct);
  } else {
    direct();
  }
}

function clearJournal() {
  state.confirm = {
    text: "Clear the journal?",
    ok: "Clear",
    run: () => {
      state.journal = [];
      saveJournal();
      render();
    },
  };
  render();
}

function copyShare() {
  const box = document.querySelector("[data-share-url]");
  const text = box ? box.value : "";
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(() => toast("Copied"), () => box && box.select());
  } else if (box) box.select();
  render();
}

function doImport() {
  const box = document.getElementById("import-box");
  importCode(box ? box.value : "");
}

// A link or code from any source (paste, camera, photo) -> a new workout, opened in the editor.
function importCode(code) {
  try {
    const w = E.decodeShare(code);
    stopScan();
    state.workouts.unshift(w);
    touch(w);
    toast("Added " + w.name);
    replace({ name: "edit", id: w.id });
    return true;
  } catch (err) {
    toast(err.message || "Could not read that code");
    render();
    return false;
  }
}

/* ---------- QR codes: drawn on Share, read on Import (camera or photo) ---------- */

const vendorScripts = {};
function loadVendor(name) {
  if (!vendorScripts[name]) {
    vendorScripts[name] = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = "/vendor/" + name + ".js";
      s.onload = resolve;
      s.onerror = () => { delete vendorScripts[name]; reject(new Error("Could not load " + name)); };
      document.head.appendChild(s);
    });
  }
  return vendorScripts[name];
}

// Dark modules on white with a 4-module quiet zone, as square SVG cells: scanners want dark on light.
function paintQR() {
  const box = document.querySelector("[data-qr]");
  if (!box || box.firstChild) return;
  loadVendor("qrcode").then(() => {
    if (!box.isConnected) return;
    const q = window.qrcode(0, "M");
    q.addData(box.dataset.qr);
    q.make();
    const n = q.getModuleCount();
    const size = n + 8;
    let d = "";
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (q.isDark(r, c)) d += "M" + (c + 4) + " " + (r + 4) + "h1v1h-1z";
    box.innerHTML = `<svg viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges" aria-hidden="true"><rect width="${size}" height="${size}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
  }).catch(() => { box.textContent = "The QR code could not be drawn. Copy the link instead."; });
}

let scanStream = null;
let scanTimer = 0;
let scanDetector = null;

function startScan() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    toast("This browser can't use the camera. Try a photo instead.");
    return render();
  }
  state.scanning = true;
  render();
  navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false })
    .then((stream) => {
      if (!state.scanning) { stream.getTracks().forEach((tr) => tr.stop()); return; }
      scanStream = stream;
      attachScan();
      if ("BarcodeDetector" in window) {
        try { scanDetector = new window.BarcodeDetector({ formats: ["qr_code"] }); } catch (err) { scanDetector = null; }
      }
      return scanDetector ? null : loadVendor("jsQR");
    })
    .then(() => { if (state.scanning) scanTick(); })
    .catch(() => {
      stopScan();
      toast("The camera isn't available. Allow it in settings, or try a photo.");
      render();
    });
}

// Renders replace the page, so a running scan re-attaches its stream to the new video element.
function attachScan() {
  const video = document.getElementById("scan-video");
  if (!video || !scanStream || video.srcObject === scanStream) return;
  video.srcObject = scanStream;
  const pending = video.play();
  if (pending && pending.catch) pending.catch(() => {});
}

function scanTick() {
  clearTimeout(scanTimer);
  if (!state.scanning || !scanStream) return;
  const video = document.getElementById("scan-video");
  const next = () => { scanTimer = setTimeout(scanTick, 150); };
  if (!video || video.readyState < 2) return next();
  if (scanDetector) {
    scanDetector.detect(video).then((found) => {
      const hit = found.find((f) => E.isShareCode(f.rawValue));
      if (hit) importCode(hit.rawValue);
      else next();
    }, next);
    return;
  }
  const data = frameData(video, video.videoWidth, video.videoHeight, 640);
  const hit = data && window.jsQR(data.pixels, data.width, data.height, { inversionAttempts: "dontInvert" });
  if (hit && E.isShareCode(hit.data)) importCode(hit.data);
  else next();
}

function frameData(source, w, h, max) {
  if (!w || !h) return null;
  const scale = Math.min(1, max / Math.max(w, h));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(w * scale);
  canvas.height = Math.round(h * scale);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  return { pixels: ctx.getImageData(0, 0, canvas.width, canvas.height).data, width: canvas.width, height: canvas.height };
}

function stopScan() {
  clearTimeout(scanTimer);
  if (scanStream) scanStream.getTracks().forEach((tr) => tr.stop());
  scanStream = null;
  state.scanning = false;
}

function scanPhoto(file) {
  if (!file) return;
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.onload = () => {
    loadVendor("jsQR").then(() => {
      const data = frameData(img, img.naturalWidth, img.naturalHeight, 1600);
      URL.revokeObjectURL(url);
      const hit = data && window.jsQR(data.pixels, data.width, data.height, { inversionAttempts: "attemptBoth" });
      if (hit && E.isShareCode(hit.data)) importCode(hit.data);
      else { toast(hit ? "That QR code isn't a workout." : "No QR code found in that photo."); render(); }
    }).catch(() => { toast("Could not read that photo."); render(); });
  };
  img.onerror = () => { URL.revokeObjectURL(url); toast("Could not open that photo."); render(); };
  img.src = url;
}

function consumeHashImport() {
  if (state.route.name !== "import-hash") return;
  try {
    const w = E.decodeShare(state.route.code);
    state.workouts.unshift(w);
    touch(w);
    toast("Added " + w.name);
    replace({ name: "edit", id: w.id });
  } catch (err) {
    toast("Could not read that code");
    replace({ name: "list" });
  }
}

function startWorkout(id) {
  const w = findWorkout(id);
  if (!w) return;
  const phases = E.expand(w);
  if (!phases.length) {
    toast("This workout has no time");
    push({ name: "edit", id });
    return;
  }
  holdAwake(true);
  state.run = {
    workoutId: w.id,
    name: w.name,
    phases,
    index: 0,
    paused: false,
    ready: !!phases[0].go,
    voice: phases.some((p) => p.go),
    muted: false,
    endsAt: Date.now() + phases[0].seconds * 1000,
    remaining: phases[0].seconds,
    startedAt: Date.now(),
    lastSec: null,
    halfwaySaid: false,
  };
  mic.denied = false;
  mic.retryAt = 0;
  saveRun();
  cuePhase();
  push({ name: "run", id });
  // Ask for the mic now, on the run screen, while the phone is still in hand.
  syncMic();
}

function currentPhase() {
  return state.run && state.run.phases[state.run.index];
}

function remainingSec() {
  const run = state.run;
  const phase = currentPhase();
  if (!run || !phase) return 0;
  if (run.paused || run.ready) return run.remaining;
  return Math.max(0, (run.endsAt - Date.now()) / 1000);
}

function elapsedSec() {
  const run = state.run;
  if (!run) return 0;
  let n = 0;
  for (let i = 0; i < run.index; i++) n += run.phases[i].seconds;
  const phase = currentPhase();
  if (!phase) return n;
  return n + Math.min(phase.seconds, phase.seconds - remainingSec());
}

function catchUp() {
  const run = state.run;
  if (!run || run.paused || run.ready) return false;
  let flipped = false;
  let guard = 0;
  while (run.index < run.phases.length && run.endsAt <= Date.now() && guard < 500) {
    guard++;
    run.index++;
    flipped = true;
    const phase = run.phases[run.index];
    if (!phase) break;
    run.halfwaySaid = false;
    run.lastSec = null;
    if (phase.go) {
      // A set that starts by voice holds here until it hears GO.
      run.ready = true;
      run.remaining = phase.seconds;
      break;
    }
    run.endsAt += phase.seconds * 1000;
  }
  if (run.index >= run.phases.length) {
    finishRun("done");
    return true;
  }
  if (flipped) cuePhase(false);
  return flipped;
}

function finishRun(status) {
  const run = state.run;
  if (!run) return;
  const elapsed = Math.round(status === "done" ? run.phases.reduce((n, p) => n + p.seconds, 0) : elapsedSec());
  const entry = {
    id: E.uid(),
    workoutId: run.workoutId,
    name: run.name,
    at: Date.now(),
    status,
    elapsed,
    planned: run.phases.reduce((n, p) => n + p.seconds, 0),
  };
  state.journal.unshift(entry);
  saveJournal();
  state.lastResult = entry;
  state.run = null;
  saveRun();
  closeMic();
  releaseHold();
  if (status === "done" && !run.muted) {
    if (state.settings.sound) toneSound("bell");
    if (state.settings.voice) speak("Workout complete");
  }
  if (state.route.name === "run") replace({ name: "done" });
  else {
    toast(run.name + (status === "done" ? " finished" : " stopped"));
    render();
  }
}

function flashScreen() {
  document.body.classList.add("flash");
  setTimeout(() => document.body.classList.remove("flash"), 140);
}

function cuePhase() {
  const phase = currentPhase();
  const run = state.run;
  deafen(); // the mic never listens while the coach talks
  if (!phase || !run || run.muted) return;
  const s = state.settings;
  if (s.flash) flashScreen();
  if (s.vibrate && navigator.vibrate) navigator.vibrate(60);
  // A set waiting for GO keeps its beep for the moment it starts, unless no voice names it.
  const beep = s.sound && phase.sound !== "off" && phase.sound !== "voice" && !(run.ready && s.voice);
  if (beep) toneSound(phase.sound || "beep");
  if (s.voice) speakParts(announcementParts(run, phase));
  if (s.notify && document.hidden) notifyPhase(phase);
}

function secondCues() {
  const run = state.run;
  const phase = currentPhase();
  if (!run || !phase || run.paused || run.ready || run.muted) return;
  const rem = Math.ceil(remainingSec() - 1e-6);
  if (rem === run.lastSec) return;
  const prev = run.lastSec;
  run.lastSec = rem;
  const s = state.settings;
  if (s.countdown && s.sound && rem <= 3 && rem >= 1) toneSound(rem === 1 ? "count1" : rem === 2 ? "count2" : "count3");
  if (s.halfway && !run.halfwaySaid && phase.seconds >= 20 && prev != null) {
    const half = Math.ceil(phase.seconds / 2);
    if (prev > half && rem <= half && rem > 3) {
      run.halfwaySaid = true;
      if (s.voice) speak("Halfway");
      else if (s.sound) toneSound("beep");
    }
  }
  if (s.tick && s.sound && rem > 3) toneSound("tick");
}

function togglePause() {
  const run = state.run;
  if (!run) return;
  if (run.ready) return goSet();
  if (run.paused) {
    run.paused = false;
    run.endsAt = Date.now() + run.remaining * 1000;
    run.lastSec = null;
    holdAwake(true);
  } else {
    run.remaining = remainingSec();
    run.paused = true;
  }
  saveRun();
  render();
}

function toggleMute() {
  if (!state.run) return;
  state.run.muted = !state.run.muted;
  if (state.run.muted && window.speechSynthesis) speechSynthesis.cancel();
  saveRun();
  render();
}

function skip(dir) {
  const run = state.run;
  if (!run) return;
  const next = run.index + dir;
  if (next < 0) {
    run.index = 0;
  } else if (next >= run.phases.length) {
    finishRun("done");
    return;
  } else {
    run.index = next;
  }
  const phase = currentPhase();
  run.paused = false;
  run.ready = !!phase.go;
  run.remaining = phase.seconds;
  run.endsAt = Date.now() + phase.seconds * 1000;
  run.lastSec = null;
  run.halfwaySaid = false;
  saveRun();
  cuePhase();
  render();
}

function stopRun() {
  finishRun("stopped");
}

function paintClock() {
  const clock = document.getElementById("clock");
  const elapsed = document.getElementById("elapsed");
  if (!clock || !state.run) return;
  const rem = remainingSec();
  const ready = state.run.ready && currentPhase();
  const text = ready ? readyClock(currentPhase()) : E.fmtClock(rem);
  if (clock.textContent !== text) {
    clock.textContent = text;
    // The CSS sizes the clock to fill its box by character count.
    clock.style.setProperty("--n", text.length);
  }
  if (elapsed) elapsed.textContent = E.fmtElapsed(elapsedSec());
  const phase = currentPhase();
  const prog = document.getElementById("prog");
  if (prog && phase && phase.seconds > 0 && !ready) {
    const done = Math.min(1, Math.max(0, 1 - rem / phase.seconds));
    prog.style.transform = "scaleX(" + done.toFixed(4) + ")";
  }
  if (phase) document.title = text + " · " + phase.name;
}

function resumeRun() {
  if (!state.run) return;
  if (state.run.paused) {
    state.run.paused = false;
    state.run.endsAt = Date.now() + state.run.remaining * 1000;
    state.run.lastSec = null;
    saveRun();
    holdAwake(true);
  }
  push({ name: "run", id: state.run.workoutId || "live" });
}

function loop() {
  syncMic();
  maybeUpdate();
  if (!state.run) return;
  const onRun = state.route.name === "run";
  const flipped = catchUp();
  if (!state.run || !onRun) return;
  if (flipped) render();
  else {
    secondCues();
    paintClock();
  }
  if (state.run) keepAliveOutputs();
  if (state.run && Date.now() - lastSave > 1000) {
    saveRun();
    lastSave = Date.now();
  }
}

/* ---------- Voice start: a set that waits for GO ---------- */

function readyClock(phase) {
  return mic.denied ? E.fmtClock(phase.seconds) : "SAY GO";
}

// startedAt: when a heard GO began. The detector fires just after the word ends, so the
// set is counted from the word itself (never more than 2 s back).
function goSet(startedAt) {
  const run = state.run;
  const phase = currentPhase();
  if (!run || !run.ready || !phase) return;
  deafen();
  const now = Date.now();
  const t0 = startedAt ? Math.min(now, Math.max(now - 2000, startedAt)) : now;
  run.ready = false;
  run.paused = false;
  run.remaining = phase.seconds;
  run.endsAt = t0 + phase.seconds * 1000;
  run.lastSec = null;
  run.halfwaySaid = false;
  saveRun();
  if (!run.muted) {
    const s = state.settings;
    if (s.flash) flashScreen();
    if (s.vibrate && navigator.vibrate) navigator.vibrate(60);
    if (s.sound) toneSound(phase.sound === "bell" ? "bell" : "beep");
  }
  render();
}

function runHasVoice(run) {
  if (!run) return false;
  if (run.voice == null) run.voice = run.phases.some((p) => p.go);
  return run.voice;
}

function playing(el) {
  return !!(el && !el.paused && !el.ended);
}

// Whether the timer is making sound; the mic waits for quiet so it never hears the coach.
function appAudioBusy() {
  return voiceQueue.length > 0 || playing(voiceAudio) || playing(sfxAudio) || playing(htmlAudio)
    || !!(window.speechSynthesis && speechSynthesis.speaking);
}

// Like appAudioBusy, but a clip stuck "playing" for 8 s (a stalled load) stops holding the mic.
function coachTalking() {
  if (!appAudioBusy()) {
    mic.busySince = 0;
    return false;
  }
  const now = Date.now();
  if (!mic.busySince) mic.busySince = now;
  return now - mic.busySince < 8000;
}

// Runs every tick: keeps the stream open for a voice workout on the run screen, and listens
// only while a set waits for GO and the coach is quiet.
function syncMic() {
  const run = state.run;
  if (!runHasVoice(run) || state.route.name !== "run" || mic.denied) {
    if (mic.stream || mic.opening) closeMic();
    return;
  }
  if (!mic.stream) {
    if (!mic.opening && !document.hidden && Date.now() >= mic.retryAt) openMic();
    return;
  }
  if (!run.ready || run.paused || document.hidden) {
    if (mic.listening) deafen();
    return;
  }
  if (mic.listening) {
    if (audioCtx && audioCtx.state !== "running") ensureAudio();
    return;
  }
  const now = Date.now();
  if (coachTalking()) mic.quietSince = 0;
  else if (!mic.quietSince) mic.quietSince = now;
  if (mic.quietSince && now - mic.quietSince >= 300) listen();
}

async function openMic() {
  const media = navigator.mediaDevices;
  if (!media || !media.getUserMedia) return micFailed(null);
  const token = ++mic.token;
  mic.opening = true;
  setAudioSession("auto");
  let stream;
  try {
    stream = await media.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: false },
      video: false,
    });
  } catch (err) {
    if (token === mic.token) micFailed(null);
    return;
  }
  if (token !== mic.token) {
    stream.getTracks().forEach((t) => t.stop());
    return;
  }
  ensureAudio();
  const track = stream.getAudioTracks()[0];
  if (!audioCtx || !track || !audioCtx.audioWorklet || !window.AudioWorkletNode) return micFailed(stream);
  try {
    // The tap hands the mic's samples over as they arrive, with no gaps, for the detector.
    if (tapContext !== audioCtx) {
      await audioCtx.audioWorklet.addModule("/listen-worklet.js?v=1");
      tapContext = audioCtx;
    }
    if (token !== mic.token) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    mic.source = audioCtx.createMediaStreamSource(stream);
    mic.tap = new AudioWorkletNode(audioCtx, "mic-tap");
    // A silent path to the output keeps the browser running the tap.
    mic.sink = audioCtx.createGain();
    mic.sink.gain.value = 0;
    mic.source.connect(mic.tap);
    mic.tap.connect(mic.sink);
    mic.sink.connect(audioCtx.destination);
    mic.tap.port.onmessage = (event) => hear(event.data);
  } catch (err) {
    if (token === mic.token) micFailed(stream);
    else stream.getTracks().forEach((t) => t.stop());
    return;
  }
  mic.opening = false;
  mic.stream = stream;
  mic.track = track;
  track.enabled = false;
  // iOS can end the stream (a call, the app sent to the background); open it again later.
  track.addEventListener("ended", () => {
    if (mic.track !== track) return;
    closeMic();
    mic.retryAt = Date.now() + 3000;
  });
}

// No mic (refused, missing, busy, or no audio worklets): this workout starts its sets with a tap.
function micFailed(stream) {
  if (stream) stream.getTracks().forEach((t) => t.stop());
  closeMic();
  mic.denied = true;
  if (state.route.name === "run") render();
}

function listen() {
  if (!mic.track || !mic.tap || !window.GoListener) return;
  mic.track.enabled = true;
  mic.listening = true;
  mic.fedMs = 0;
  mic.detector = window.GoListener.create(audioCtx.sampleRate);
}

// Each chunk of mic samples from the tap.
function hear(samples) {
  if (!mic.listening || !mic.detector) return;
  // The timer started talking mid-listen (text-to-speech can start late): stop, and listen
  // again from scratch once it has been quiet a moment, so the timer never hears itself.
  if (coachTalking()) {
    deafen();
    return;
  }
  mic.fedMs += samples.length / audioCtx.sampleRate * 1000;
  const heard = mic.detector.push(samples);
  const bar = document.getElementById("prog");
  if (bar) bar.style.transform = "scaleX(" + heard.meter.toFixed(3) + ")";
  if (heard.fire) goSet(Date.now() - Math.max(0, mic.fedMs - heard.at));
}

function deafen() {
  mic.listening = false;
  mic.detector = null;
  mic.quietSince = 0;
  if (mic.track) mic.track.enabled = false;
  const bar = document.getElementById("prog");
  if (bar && state.run && state.run.ready) bar.style.transform = "scaleX(0)";
}

function closeMic() {
  const had = !!mic.stream || mic.opening;
  mic.token++;
  mic.opening = false;
  deafen();
  if (mic.tap) mic.tap.port.onmessage = null;
  for (const node of [mic.source, mic.tap, mic.sink]) {
    if (!node) continue;
    try { node.disconnect(); } catch (err) { /* already gone */ }
  }
  if (mic.stream) mic.stream.getTracks().forEach((t) => t.stop());
  mic.stream = mic.track = mic.source = mic.tap = mic.sink = null;
  if (had) setPlaybackSession();
}

function setAudioSession(type) {
  try {
    if (navigator.audioSession) navigator.audioSession.type = type;
  } catch (err) { /* older browsers have no audio session */ }
}

// Plays through the speaker even on silent. While the mic stream is open, iOS picks.
function setPlaybackSession() {
  setAudioSession(mic.stream || mic.opening ? "auto" : "playback");
}

function ensureAudio() {
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return;
  try {
    if (!audioCtx) audioCtx = new AC();
    if (audioCtx.state === "suspended") {
      const pending = audioCtx.resume();
      if (pending && pending.catch) pending.catch(() => {});
    }
  } catch (err) { /* this browser has no working audio context */ }
}

function wavUrl(freq, seconds, volume, freq2) {
  const rate = 22050;
  const n = Math.max(1, Math.floor(rate * seconds));
  const samples = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const attack = Math.min(1, i / (rate * 0.008));
    const release = Math.min(1, (n - i) / (rate * 0.05));
    let sample = Math.sin(2 * Math.PI * freq * (i / rate));
    if (freq2) sample = sample * 0.65 + Math.sin(2 * Math.PI * freq2 * (i / rate)) * 0.35;
    samples[i] = Math.max(-1, Math.min(1, sample * volume * attack * release)) * 32767;
  }
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buf);
  const str = (offset, value) => { for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i)); };
  str(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  str(8, "WAVE");
  str(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  str(36, "data");
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) view.setInt16(44 + i * 2, samples[i], true);
  return URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
}

function clipUrl(kind) {
  if (clips[kind]) return clips[kind];
  const table = {
    beep: [880, 0.18, 0.95],
    bell: [880, 0.5, 0.9, 1320],
    tick: [1400, 0.035, 0.45],
    count3: [659, 0.16, 0.95],
    count2: [784, 0.16, 0.95],
    count1: [988, 0.2, 0.95],
  };
  const spec = table[kind] || table.beep;
  clips[kind] = wavUrl(spec[0], spec[1], spec[2], spec[3]);
  return clips[kind];
}

function playHtml(kind, volume) {
  try {
    if (!htmlAudio) {
      htmlAudio = new Audio();
      htmlAudio.setAttribute("playsinline", "");
      htmlAudio.setAttribute("webkit-playsinline", "");
      htmlAudio.preload = "auto";
      document.body.appendChild(htmlAudio);
    }
    htmlAudio.src = clipUrl(kind);
    htmlAudio.volume = volume == null ? 1 : volume;
    try { htmlAudio.currentTime = 0; } catch (err) { /* not loaded yet */ }
    const pending = htmlAudio.play();
    if (pending && pending.then) {
      pending.then(() => { htmlUnlocked = true; }).catch(() => {});
    }
  } catch (err) { /* ignore a failed beep */ }
}

function playOsc(kind) {
  const c = audioCtx;
  const t = c.currentTime;
  const o = c.createOscillator();
  const g = c.createGain();
  o.connect(g);
  g.connect(c.destination);
  const table = {
    beep: [880, 0.55, 0.18],
    bell: [880, 0.42, 0.5],
    tick: [1400, 0.12, 0.04],
    count3: [659, 0.5, 0.16],
    count2: [784, 0.5, 0.16],
    count1: [988, 0.55, 0.2],
  };
  const spec = table[kind] || table.beep;
  o.type = "sine";
  o.frequency.setValueAtTime(spec[0], t);
  if (kind === "bell") o.frequency.exponentialRampToValueAtTime(440, t + 0.45);
  g.gain.setValueAtTime(spec[1], t);
  g.gain.exponentialRampToValueAtTime(0.001, t + spec[2]);
  o.start(t);
  o.stop(t + spec[2] + 0.02);
}

function toneSound(kind) {
  if (playSfx(kind)) return;
  try {
    ensureAudio();
    if (audioCtx && audioCtx.state === "running") playOsc(kind);
    else playHtml(kind, 1);
  } catch (err) {
    playHtml(kind, 1);
  }
}

const SFX = ["beep", "bell", "tick", "count1", "count2", "count3"];
let sfxAudio = null;
let voiceQueue = [];

function playSfx(kind) {
  if (!SFX.includes(kind)) return false;
  try {
    if (!sfxAudio) {
      sfxAudio = new Audio();
      sfxAudio.setAttribute("playsinline", "");
      sfxAudio.setAttribute("webkit-playsinline", "");
      sfxAudio.preload = "auto";
      document.body.appendChild(sfxAudio);
    }
    sfxAudio.src = "/sfx/" + kind + ".mp3";
    sfxAudio.volume = kind === "tick" ? 0.4 : 1;
    try { sfxAudio.currentTime = 0; } catch (err) { /* not loaded yet */ }
    const pending = sfxAudio.play();
    if (pending && pending.catch) pending.catch(() => {});
    return true;
  } catch (err) {
    return false;
  }
}

function leadsRepeat(run, phase) {
  if (!phase || phase.kind === "prepare" || phase.kind === "cooldown" || phase.kind === "between" || phase.kind === "rest") return false;
  const prev = run.phases[phase.index - 1];
  if (!prev) return true;
  return prev.cycle !== phase.cycle || prev.roundIndex !== phase.roundIndex || prev.rep !== phase.rep;
}

// Each interval says only its own name ("Work", "Rest"), led by the round or cycle when one starts.
function announcementParts(run, phase) {
  const parts = [];
  const lead = leadsRepeat(run, phase);
  if (lead && phase.cycles > 1 && phase.rep === 1) parts.push("Cycle " + phase.cycle);
  if (lead && phase.reps > 1) parts.push("Round " + phase.rep);
  const name = phase.name;
  if (!(parts.length && /^round$/i.test(name))) parts.push(name);
  // A set waiting for GO says so; the mic opens once the coach finishes.
  if (run.ready && phase.go) parts.push("Say go when ready");
  return parts;
}

function pickVoice() {
  if (!window.speechSynthesis) return null;
  const voices = speechSynthesis.getVoices();
  const english = voices.filter((voice) => /^en([-_]|$)/i.test(voice.lang));
  return english.find((voice) => /samantha|siri|google us english/i.test(voice.name))
    || english.find((voice) => voice.localService)
    || english[0]
    || null;
}

function playVoiceQueue(urls) {
  voiceQueue = urls.slice();
  playNextVoice();
}

function playNextVoice() {
  const url = voiceQueue.shift();
  if (!url) return;
  try {
    if (!voiceAudio) {
      voiceAudio = new Audio();
      voiceAudio.setAttribute("playsinline", "");
      voiceAudio.setAttribute("webkit-playsinline", "");
      voiceAudio.preload = "auto";
      document.body.appendChild(voiceAudio);
    }
    voiceAudio.onended = playNextVoice;
    voiceAudio.src = url;
    voiceAudio.volume = 1;
    try { voiceAudio.currentTime = 0; } catch (err) { /* not loaded yet */ }
    const pending = voiceAudio.play();
    if (pending && pending.catch) pending.catch(() => {});
  } catch (err) { /* ignore a missed line */ }
}

function speak(text) {
  speakParts([text]);
}

function speakParts(parts) {
  const said = parts.filter(Boolean);
  const text = said.join(". ");
  if (!text || text === lastSpoken) return;
  lastSpoken = text;
  setTimeout(() => { if (lastSpoken === text) lastSpoken = null; }, 700);
  const clips = said.filter((part) => voiceUrl(part));
  if (clips.length) {
    playVoiceQueue(clips.map((part) => voiceUrl(part)));
    return;
  }
  synthSpeak(text);
}

function synthSpeak(text) {
  if (!window.speechSynthesis || !text) return;
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.rate = 0.95;
  utterance.volume = 1;
  utterance.lang = "en-US";
  if (!cachedVoice) cachedVoice = pickVoice();
  if (cachedVoice) utterance.voice = cachedVoice;
  const synth = speechSynthesis;
  const now = !navigator.userActivation || navigator.userActivation.isActive;
  const say = () => {
    try { synth.resume(); } catch (err) { /* ignore */ }
    synth.speak(utterance);
  };
  if (now && !synth.speaking) say();
  else {
    synth.cancel();
    setTimeout(say, 60);
  }
}

function testSound() {
  holdAwake(true);
  toneSound("bell");
  speakParts(["Round 1", "Work"]);
}

function startStayVideo() {
  if (!state.settings.wake) return;
  if (!stayVideo) {
    stayVideo = document.createElement("video");
    stayVideo.src = "/stay.mp4";
    stayVideo.loop = true;
    stayVideo.muted = true;
    stayVideo.playsInline = true;
    stayVideo.setAttribute("playsinline", "");
    stayVideo.setAttribute("webkit-playsinline", "");
    stayVideo.preload = "auto";
    stayVideo.style.cssText = "position:fixed;width:1px;height:1px;opacity:0;pointer-events:none";
    document.body.appendChild(stayVideo);
  }
  const pending = stayVideo.play();
  if (pending && pending.catch) pending.catch(() => {});
}

function stopStayVideo() {
  if (stayVideo) stayVideo.pause();
}

function paintAwake() {
  document.querySelectorAll(".awake").forEach((el) => el.classList.toggle("on", awakeState === "on"));
}

async function lockWake(manual) {
  if (!state.settings.wake || !navigator.wakeLock) {
    awakeState = "off";
    paintAwake();
    return;
  }
  if (!manual && Date.now() - lastLockAttempt < 2000) return;
  lastLockAttempt = Date.now();
  try {
    const lock = await navigator.wakeLock.request("screen");
    wakeLock = lock;
    awakeState = "on";
    lock.addEventListener("release", () => {
      if (wakeLock !== lock) return;
      wakeLock = null;
      awakeState = "off";
      paintAwake();
      if (state.run && state.settings.wake && !document.hidden) lockWake(false);
    });
  } catch (err) {
    wakeLock = null;
    awakeState = "off";
  }
  paintAwake();
}

function releaseWake() {
  const lock = wakeLock;
  wakeLock = null;
  awakeState = "off";
  if (lock) lock.release().catch(() => {});
  paintAwake();
}

function holdAwake(manual) {
  try { setPlaybackSession(); } catch (err) { /* ignore */ }
  try { ensureAudio(); } catch (err) { /* ignore */ }
  if (!htmlUnlocked) playHtml("tick", 1);
  if (window.speechSynthesis) {
    speechSynthesis.getVoices();
    try { speechSynthesis.resume(); } catch (err) { /* ignore */ }
  }
  try { startStayVideo(); } catch (err) { /* ignore */ }
  lockWake(manual);
}

function releaseHold() {
  releaseWake();
  stopStayVideo();
}

function keepAliveOutputs() {
  const now = Date.now();
  const live = state.run && !state.run.paused;
  if (live && audioCtx && audioCtx.state === "suspended") {
    const pending = audioCtx.resume();
    if (pending && pending.catch) pending.catch(() => {});
  }
  if (now - lastKeep > 10000) {
    lastKeep = now;
    if (live && audioCtx && audioCtx.state === "running") {
      try {
        const buffer = audioCtx.createBuffer(1, 1, 22050);
        const source = audioCtx.createBufferSource();
        source.buffer = buffer;
        source.connect(audioCtx.destination);
        source.start();
      } catch (err) { /* ignore */ }
    }
    if (stayVideo && stayVideo.paused && state.settings.wake) {
      const pending = stayVideo.play();
      if (pending && pending.catch) pending.catch(() => {});
    }
    if (!wakeLock && state.settings.wake && !document.hidden) lockWake(false);
  }
  if (live && window.speechSynthesis && now - lastSpeechPump > 8000) {
    lastSpeechPump = now;
    try { speechSynthesis.resume(); } catch (err) { /* iOS pauses speech after a few seconds */ }
  }
}

/* ---------- Updates ----------
   A home-screen app mostly resumes from memory instead of reloading, so it would keep old
   code for days. It checks for a new version when it comes to the front and every half
   hour, and reloads itself at the next safe moment: just reopened and not yet touched, or
   idle on the workout list. Never during a workout, while typing, scanning, or with an undo
   still on offer. Every deploy that changes the page bumps a ?v= on its CSS or scripts, so
   comparing those URLs with the live index.html is the version check. */

const update = { ready: false, bootSig: "", checkedAt: 0, visibleAt: 0, touched: false, lastTouch: 0 };
const UPDATED_KEY = "timer.updated";

function assetSig(doc) {
  return [...doc.querySelectorAll('link[rel="stylesheet"][href], script[src]')]
    .map((el) => el.getAttribute("href") || el.getAttribute("src"))
    .filter((url) => /\?v=/.test(url))
    .join("|");
}

async function checkUpdate() {
  const now = Date.now();
  if (update.ready || now - update.checkedAt < 20000 || navigator.onLine === false) return;
  update.checkedAt = now;
  try {
    if (navigator.serviceWorker) {
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg) reg.update().catch(() => {});
    }
    const res = await fetch("/", { cache: "no-store" });
    if (!res.ok) return;
    const sig = assetSig(new DOMParser().parseFromString(await res.text(), "text/html"));
    if (sig && /app\.js/.test(sig) && sig !== update.bootSig) update.ready = true;
  } catch (err) { /* offline or a bad response: the next check tries again */ }
}

function safeToReload() {
  if (state.run || state.route.name === "run" || state.route.name === "done") return false;
  if (state.scanning || scanStream || swipe || reorder || state.confirm) return false;
  if (state.toast && state.toast.undo) return false;
  const el = document.activeElement;
  return !(el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA"));
}

function maybeUpdate() {
  if (!update.ready || !safeToReload()) return;
  const now = Date.now();
  const reopened = !update.touched && now - update.visibleAt < 4000;
  const idle = state.route.name === "list" && now - update.lastTouch > 2000;
  if (!reopened && !idle) return;
  try { sessionStorage.setItem(UPDATED_KEY, "1"); } catch (err) { /* private mode */ }
  location.reload();
}

function onKey(event) {
  if (event.target && (event.target.tagName === "INPUT" || event.target.tagName === "TEXTAREA")) return;
  if (state.route.name !== "run" || !state.run) return;
  if (event.code === "Space") { event.preventDefault(); togglePause(); }
  if (event.code === "ArrowRight") skip(1);
  if (event.code === "ArrowLeft") skip(-1);
}

function boot() {
  update.bootSig = assetSig(document);
  load();
  if (!history.state) history.replaceState({ depth: 0 }, "", location.href);
  document.getElementById("app").addEventListener("click", swallowSwipeClick, true);
  document.getElementById("app").addEventListener("click", onClick);
  document.getElementById("app").addEventListener("pointerdown", swipeStart);
  window.addEventListener("pointermove", swipeMove, { passive: true });
  window.addEventListener("pointerup", swipeEnd);
  window.addEventListener("pointercancel", swipeEnd);
  document.getElementById("app").addEventListener("pointerdown", reorderStart);
  window.addEventListener("pointermove", reorderMove, { passive: true });
  window.addEventListener("pointerup", reorderEnd);
  window.addEventListener("pointercancel", reorderEnd);
  document.getElementById("app").addEventListener("change", (event) => {
    if (event.target.matches("[data-qr-photo]")) scanPhoto(event.target.files && event.target.files[0]);
  });
  // Typed counts save as you type; an empty or zero field goes back to the saved value on leaving it.
  document.getElementById("app").addEventListener("change", (event) => {
    if (event.target.dataset.bind === "count" && !(+event.target.value >= 1)) render();
  });
  // Enter closes the keyboard in any text field.
  document.getElementById("app").addEventListener("keydown", (event) => {
    if (event.key === "Enter" && event.target.tagName === "INPUT") event.target.blur();
  });
  document.getElementById("app").addEventListener("input", onInput);
  window.addEventListener("popstate", () => {
    const next = parseHash();
    if (state.run && state.route.name === "run" && next.name !== "run" && !state.run.paused) {
      // A set waiting for GO has no clock running, so it just stays waiting.
      if (!state.run.ready) {
        state.run.remaining = remainingSec();
        state.run.paused = true;
      }
      saveRun();
      releaseHold();
    }
    render();
  });
  landMode = window.innerWidth > window.innerHeight;
  window.addEventListener("resize", () => {
    const next = window.innerWidth > window.innerHeight;
    if (next === landMode) return;
    landMode = next;
    if (state.route.name === "run") render();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) deafen();
    else {
      update.visibleAt = Date.now();
      update.touched = false;
      checkUpdate();
    }
    if (document.hidden || !state.run) return;
    holdAwake(false);
    if (window.speechSynthesis && speechSynthesis.paused) {
      try { speechSynthesis.resume(); } catch (err) { /* ignore */ }
    }
  });
  window.addEventListener("pointerdown", () => {
    update.touched = true;
    update.lastTouch = Date.now();
    setPlaybackSession();
    ensureAudio();
    if (window.speechSynthesis) speechSynthesis.getVoices();
    if (state.run && state.settings.wake && awakeState !== "on") holdAwake(true);
  }, { capture: true });
  if (window.speechSynthesis) {
    speechSynthesis.addEventListener("voiceschanged", () => { cachedVoice = pickVoice(); });
    cachedVoice = pickVoice();
  }
  window.addEventListener("keydown", onKey);
  state.route = parseHash();
  if (state.route.name === "import-hash") consumeHashImport();
  else if (state.run && state.route.name !== "done") {
    if (state.route.name !== "run") replace({ name: "run", id: state.run.workoutId || "live" });
    else render();
  } else {
    render();
  }
  prefetchVoice();
  tickTimer = setInterval(loop, 100);
  setInterval(checkUpdate, 30 * 60 * 1000);
  setTimeout(checkUpdate, 10000);
  let updated = false;
  try {
    updated = sessionStorage.getItem(UPDATED_KEY) === "1";
    sessionStorage.removeItem(UPDATED_KEY);
  } catch (err) { /* private mode */ }
  if (updated) {
    toast("Updated to the latest version");
    render();
  }
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  }
}

boot();
})();
