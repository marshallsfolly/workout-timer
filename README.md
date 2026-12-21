# Timer

An interval timer for the gym, built for a phone propped on the floor: Tabata, HIIT, circuits, boxing rounds. It is a plain web app you add to your home screen. No build step, no framework, no account, and nothing leaves the device.

## What it does

- **Build workouts** from rounds of work and rest intervals, with repeats, cycles, a prepare countdown, rest between cycles and a cooldown. Drag intervals by their handle to reorder them; type a repeat count or step it.
- **Run them from across the room.** The clock fills the screen, each interval is a flat field of color (work, rest, prepare, cooldown), and round and cycle counts sit underneath. Previous, pause and next live in one big bar at thumb height. Landscape gets its own layout.
- **A voice coach.** Nine recorded voices call the round and the interval, with a bell, a beep, a 3-2-1 countdown and a halfway cue.
- **Start a set by voice.** For timed sets under a bar (squats, presses), a workout can hold each work interval until you shout GO, then start the clock with a beep. It listens on the phone and never records. The mic signal is cleaned first: FFT frames, a noise estimate per frequency (the quietest the last 1.5 s has been) subtracted, only the voice band kept, then back to a signal. A GO is then a voiced, single-syllable burst that stands out from the moment before it, so music, chatter and clanging plates don't start the clock. Tapping the screen works too.
- **The screen stays awake** for the whole workout, paused or not.
- **Share by link or QR code.** A workout packs into a short link (Tabata is 28 characters) shown as a QR code. Import by scanning it with the camera, from a photo or screenshot, or by pasting the link.
- **Swipe a workout** left to delete it (with undo) or right to edit it.
- **Works offline**, and keeps workouts and a journal of finished sessions in the browser's storage.

## Run it

Everything the app needs is in `public/`. Any static file server will do; this repo serves it as a Cloudflare Worker with static assets.

```sh
nix develop      # node, wrangler, ffmpeg, and the font and QR tools
wrangler dev     # http://localhost:8787
wrangler deploy  # to your own Cloudflare account
```

## Layout

| Path | What |
|---|---|
| `public/engine.js` | Workout model, expansion into timed phases, formatting, the share-link codec. No DOM, so it also runs in Node. |
| `public/listen.js` | Hears a shouted GO: spectral subtraction to clean the mic signal, then a voiced one-syllable burst in what's left. No word recognition, no DOM, so it also runs in Node. |
| `public/listen-worklet.js` | Hands the mic's samples to `listen.js` without gaps. |
| `public/app.js` | Views, routing, the run loop, audio cues, screen wake lock, swipe and drag gestures, QR scanning. |
| `public/app.css` | The design system: Geist Mono, a 4px grid, 1px rules, square corners. |
| `public/voices/`, `public/sfx/` | Recorded cues. |
| `tools/voice_gen.mjs` | Records missing voice lines with ElevenLabs through fal (needs `FAL_KEY`). |
| `tools/vendor.sh` | Copies the pinned QR libraries from the flake into `public/vendor/`. |
| `tools/listen-bench/` | Tests GO detectors: synthetic gym audio (nine voices saying GO and START, decoy shouts, fans, chatter, music, clanging plates), real GOs heard vs false starts per minute. |
| `tools/demo/` | Records the vertical demo video: Playwright drives the app on a fake clock, Pillow lays out the frames, ffmpeg adds the app's own cues as the soundtrack. |

## Share links

A link is `#w=` followed by the workout packed into bytes and base64url encoded. One version byte comes first. The color is a palette index, a flags byte holds the special-phase sounds and the voice-start switch, and times and counts are varints. Common interval names ("Work", "Rest", "Burpees", …) become one-byte codes. The palette, sound and name lists are append-only, since links store positions in them. Older JSON links still import.

## Credits

- [Geist Mono](https://github.com/vercel/geist-font): The Geist Project Authors, SIL Open Font License 1.1.
- [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator): Kazuhiko Arase, MIT.
- [jsQR](https://github.com/cozmo/jsQR): Cosmo Wolfe, Apache-2.0.
- Coach voices recorded with ElevenLabs.

"QR Code" is a registered trademark of DENSO WAVE INCORPORATED.
