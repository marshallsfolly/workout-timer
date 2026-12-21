// Records coach voices with ElevenLabs v4 (via fal) into public/voices/<id>/<line>.mp3, one file per
// line in public/voices.js. Only missing files are recorded, so re-running costs just the gaps.
//
//   FAL_KEY=... node tools/voice_gen.mjs <work dir> Charlotte Bill [--dry] [--only N]
//
// The names are fal's ElevenLabs stock voices (Aria, Roger, Sarah, Laura, Charlie, George, Callum,
// River, Liam, Charlotte, Alice, Matilda, Will, Jessica, Eric, Chris, Brian, Daniel, Lily, Bill).
// Each take is trimmed and encoded like the existing clips: about 30 ms of lead-in, peaks at -3 dB,
// 22.05 kHz mono 64 kbps mp3, so cues land on the beat.
// Cost: about $0.08 per 1,000 characters; a whole voice is about 400 characters (~$0.03).
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ENDPOINT = 'https://fal.run/elevenlabs/tts/eleven-v4';
const MAX_CHARS = 5000; // per run, a cost guard (~$0.40)

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pack = JSON.parse(readFileSync(join(root, 'public/voices/manifest.json'), 'utf8'));
const args = process.argv.slice(2);
const dry = args.includes('--dry');
const oi = args.indexOf('--only');
const only = oi >= 0 ? +args[oi + 1] : Infinity;
const [work, ...voices] = args.filter((a, i) => a !== '--dry' && (oi < 0 || (i !== oi && i !== oi + 1)));
if (!work || !voices.length) {
  console.error('usage: node tools/voice_gen.mjs <work dir> <Voice> [<Voice> ...] [--dry]');
  process.exit(1);
}

// "round-3" -> "Round 3.", "workout-complete" -> "Workout complete."
const say = (slug) => {
  const words = slug.replace(/-/g, ' ');
  return words[0].toUpperCase() + words.slice(1) + '.';
};

const todo = [];
for (const name of voices) {
  const id = name.toLowerCase();
  for (const slug of pack.lines) {
    const out = join(root, 'public/voices', id, `${slug}.${pack.ext}`);
    if (!existsSync(out)) todo.push({ name, id, slug, out, text: say(slug) });
  }
}
const chars = todo.reduce((n, t) => n + t.text.length, 0);
console.log(`${todo.length} lines to record, ${chars} characters (~$${((chars / 1000) * 0.08).toFixed(2)})`);
if (dry || !todo.length) process.exit(0);
if (chars > MAX_CHARS) { console.error(`over the ${MAX_CHARS}-character guard; aborting`); process.exit(1); }
const key = process.env.FAL_KEY;
if (!key) { console.error('FAL_KEY is not set'); process.exit(1); }
mkdirSync(work, { recursive: true });

const ff = (...a) => execFileSync('ffmpeg', ['-hide_banner', '-nostdin', '-y', ...a], { stdio: ['ignore', 'ignore', 'pipe'] });
// Peak level in dB; ffmpeg's volumedetect reports on stderr.
const maxVolume = (file) => {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-nostdin', '-i', file, '-af', 'volumedetect', '-f', 'null', '-'], { encoding: 'utf8' });
  const m = /max_volume: (-?[\d.]+) dB/.exec(r.stderr || '');
  return m ? +m[1] : null;
};

let done = 0, failed = 0;
for (const t of todo.slice(0, only)) {
  try {
    const r = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { Authorization: `Key ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: t.text, voice: t.name, stability: 0.45, similarity_boost: 0.8 }),
    });
    if (!r.ok) throw new Error(`${r.status} ${(await r.text()).slice(0, 200)}`);
    const j = await r.json();
    const url = j.audio?.url;
    if (!url) throw new Error(`no audio url in ${JSON.stringify(j).slice(0, 200)}`);
    const a = await fetch(url);
    if (!a.ok) throw new Error(`download ${a.status}`);
    const raw = join(work, `${t.id}-${t.slug}.raw`);
    const trimmed = join(work, `${t.id}-${t.slug}.wav`);
    writeFileSync(raw, Buffer.from(await a.arrayBuffer()));
    // Trim silence at both ends, keeping a short lead-in and tail.
    ff('-i', raw, '-af',
      'silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.03,areverse,' +
      'silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.06,areverse',
      '-ac', '1', '-ar', '22050', trimmed);
    const top = maxVolume(trimmed);
    const gain = top == null ? '0' : (-3 - top).toFixed(1);
    mkdirSync(dirname(t.out), { recursive: true });
    ff('-i', trimmed, '-af', `volume=${gain}dB`, '-ac', '1', '-ar', '22050', '-c:a', 'libmp3lame', '-b:a', '64k', t.out);
    done++;
    console.log(`ok ${t.id}/${t.slug} (${gain} dB)`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${t.id}/${t.slug} ${String(e.message).replace(/[A-Za-z0-9_:-]{40,}/g, '[masked]')}`);
  }
}
console.log(`recorded ${done}, failed ${failed}`);
