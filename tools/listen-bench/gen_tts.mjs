// Records the detector's test speech with ElevenLabs via fal into <out>/<set>/<voice>-<slug>.wav
// (48 kHz mono, silence trimmed so the word starts at about 30 ms). Skips files that exist.
//   FAL_KEY=... node tools/listen-bench/gen_tts.mjs demo/bench/fixtures [--dry]   (about $0.10)
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

const ENDPOINT = 'https://fal.run/elevenlabs/tts/eleven-v4';
const out = process.argv[2];
const dry = process.argv.includes('--dry');
const ALL = ['Alice', 'Jessica', 'Aria', 'Charlotte', 'Brian', 'Daniel', 'Charlie', 'Liam', 'Bill'];
const FIVE = ['Alice', 'Aria', 'Brian', 'Charlie', 'Jessica'];
const THREE = ['Daniel', 'Charlotte', 'Bill'];

const jobs = [];
const add = (set, voices, text, slug, stability) => {
  for (const v of voices) jobs.push({ set, voice: v, text, slug, stability, file: join(out, set, `${v.toLowerCase()}-${slug}.wav`) });
};
// The real thing.
add('go', ALL, 'Go!', 'go', 0.45);
add('go', ALL, 'GO!', 'go-loud', 0.25);
add('go', ALL, 'Start!', 'start', 0.35);
// Single words and short phrases a gym is full of. "No!", "Yo!" and "Up!" are hard: one syllable, back vowel.
for (const [text, slug] of [['Yeah!', 'yeah'], ["Let's go!", 'lets-go'], ['Come on!', 'come-on'], ['Nice!', 'nice'],
  ['One more!', 'one-more'], ['Hey!', 'hey'], ['Okay.', 'okay'], ['Up!', 'up'], ['No!', 'no'], ['Yo!', 'yo']]) {
  add('decoy', FIVE, text, slug, 0.35);
}
// Chatter, for crowd noise and for vocals over the test music.
for (const [text, slug] of [
  ['Are you still using this bench, or can I jump in?', 'bench'],
  ['How many sets do you have left on the rack?', 'sets'],
  ['I hit a new personal record on deadlifts this morning.', 'record'],
  ['Keep your chest up and drive through your heels.', 'cue'],
  ["We're going out for tacos after this, you coming?", 'tacos'],
  ['Turn the music up, this is my favorite song.', 'music'],
]) add('chatter', THREE, text, slug, 0.5);

const todo = jobs.filter((j) => !existsSync(j.file));
const chars = todo.reduce((n, j) => n + j.text.length, 0);
console.log(`${todo.length} clips to record, ${chars} characters (~$${((chars / 1000) * 0.08).toFixed(2)})`);
if (dry || !todo.length) process.exit(0);
if (chars > 2500) { console.error('over the 2,500-character guard'); process.exit(1); }
const key = process.env.FAL_KEY;
if (!key) { console.error('FAL_KEY is not set'); process.exit(1); }

let ok = 0, failed = 0;
for (const j of todo) {
  try {
    const r = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { Authorization: `Key ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: j.text, voice: j.voice, stability: j.stability, similarity_boost: 0.8 }),
    });
    if (!r.ok) throw new Error(`${r.status} ${(await r.text()).slice(0, 160)}`);
    const url = (await r.json()).audio?.url;
    if (!url) throw new Error('no audio url');
    const a = await fetch(url);
    if (!a.ok) throw new Error(`download ${a.status}`);
    mkdirSync(join(out, j.set), { recursive: true });
    const raw = j.file.replace(/\.wav$/, '.raw');
    writeFileSync(raw, Buffer.from(await a.arrayBuffer()));
    execFileSync('ffmpeg', ['-hide_banner', '-nostdin', '-y', '-i', raw, '-af',
      'silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.03,areverse,' +
      'silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.06,areverse',
      '-ac', '1', '-ar', '48000', j.file], { stdio: ['ignore', 'ignore', 'pipe'] });
    ok++;
  } catch (e) {
    failed++;
    console.log(`FAIL ${j.set}/${j.voice}/${j.slug} ${String(e.message).replace(/[A-Za-z0-9_:-]{40,}/g, '[masked]')}`);
  }
}
console.log(`recorded ${ok}, failed ${failed}`);
