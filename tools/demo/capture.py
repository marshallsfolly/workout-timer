"""Records the demo: drives the app in headless Chromium on a fake clock and saves one screenshot
per 1/30 s of app time, plus every sound the app plays and when.

    DEMO_ORIGIN=https://your.app.host python3 tools/demo/capture.py <work dir>

The app is served straight from public/ through Playwright's request routing, under DEMO_ORIGIN
(an https origin, so the page is a secure context; use the deployed address so the share link and
QR code in the video work), and nothing goes to the network. Media playback is replaced by a hook that
logs each clip and fires "ended" after the clip's length in app time, so the voice queue behaves
as on a phone. tools/demo/compose.py turns the result into the video.
"""
import json
import mimetypes
import os
import pathlib
import subprocess
import sys
import time
from datetime import datetime, timezone

from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parents[2] / "public"
WORK = pathlib.Path(sys.argv[1])
SHOTS = WORK / "shots"
ORIGIN = os.environ.get("DEMO_ORIGIN", "https://timer.marshall.nexus").rstrip("/")
FPS = 30
DT = 1000 / FPS
VIEW = {"width": 390, "height": 844}

mimetypes.add_type("font/woff2", ".woff2")
mimetypes.add_type("application/manifest+json", ".webmanifest")
mimetypes.add_type("text/javascript", ".js")


def clip_lengths():
    """Seconds per cue file, so the page can end each clip on time."""
    out = {}
    for f in list((ROOT / "voices").glob("*/*.mp3")) + list((ROOT / "sfx").glob("*.mp3")):
        r = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(f)],
                           capture_output=True, text=True, check=True)
        out["/" + str(f.relative_to(ROOT))] = float(r.stdout.strip())
    return out


HOOKS = """
(() => {
  const LEN = %s;
  window.__cues = [];
  // Log each cue clip and end it after its real length, in app time.
  HTMLMediaElement.prototype.play = function () {
    // src, not currentSrc: currentSrc still names the previous clip right after a change.
    const path = new URL(this.src || "", location.href).pathname;
    if (path.endsWith(".mp3")) {
      window.__cues.push({ path, t: Date.now(), volume: this.volume });
      const tok = (this.__tok = (this.__tok || 0) + 1);
      setTimeout(() => { if (this.__tok === tok) this.dispatchEvent(new Event("ended")); }, (LEN[path] || 0.5) * 1000);
    }
    return Promise.resolve();
  };
  // A phone keeps the screen awake; headless has no screen to keep.
  Object.defineProperty(navigator, "wakeLock", { value: { request: async () => ({ release: async () => {}, addEventListener() {} }) } });
  // No white flash between intervals in a video.
  if (!localStorage.getItem("timer.settings.v1")) localStorage.setItem("timer.settings.v1", JSON.stringify({ flash: false }));
  if (!localStorage.getItem("timer.workouts.v1")) localStorage.setItem("timer.workouts.v1", %s);
})();
"""

FINGER = """
(() => {
  const f = document.createElement("div");
  f.id = "demo-finger";
  f.style.cssText = "position:fixed;z-index:999;width:44px;height:44px;margin:-22px 0 0 -22px;border-radius:50%;" +
    "background:rgba(255,255,255,.35);border:2px solid rgba(255,255,255,.9);pointer-events:none;display:none";
  document.body.appendChild(f);
})();
"""


def workouts():
    now = 1797800000000
    n = iter(range(100))
    iv = lambda kind, name, s: {"id": f"i{next(n)}", "kind": kind, "name": name, "seconds": s, "sound": "beep"}
    w = lambda wid, name, color, prepare, repeats, intervals, age: {
        "id": wid, "name": name, "color": color, "prepare": prepare, "cooldown": 0, "cycles": 1, "restBetween": 0,
        "skipFinalRest": True, "rounds": [{"id": f"r{wid}", "repeats": repeats, "intervals": intervals}],
        "created": now - age, "updated": now - age}
    return [
        w("tabata", "Tabata", "#98FF45", 5, 8, [iv("work", "Work", 20), iv("rest", "Rest", 10)], 0),
        w("boxing", "Boxing", "#F13729", 10, 12, [iv("work", "Round", 180), iv("rest", "Rest", 60)], 1),
        w("circuit", "Circuit", "#2F7BFF", 10, 3, [iv("work", "Burpees", 40), iv("work", "Swings", 40),
                                                  iv("work", "Climbers", 40), iv("rest", "Rest", 30)], 2),
    ]


class Demo:
    def __init__(self, page):
        self.page = page
        self.frames = []   # (app time ms, caption)
        self.caption = ""
        self.t = page.evaluate("Date.now()")  # app time (ms since epoch) of the next frame

    # -- time --
    def frame(self):
        n = len(self.frames)
        self.page.screenshot(path=str(SHOTS / f"{n:05d}.jpg"), type="jpeg", quality=92)
        self.frames.append((self.t, self.caption))
        self.page.clock.run_for(DT)
        self.t += DT

    def hold(self, seconds):
        for _ in range(round(seconds * FPS)):
            self.frame()

    def skip_until(self, t):
        """A jump cut to app time t (ms)."""
        self.skip((t - self.t) / 1000)

    def skip(self, seconds):
        """A jump cut: app time passes, nothing is recorded."""
        self.page.clock.run_for(seconds * 1000)
        self.t += seconds * 1000

    # -- a visible finger --
    def finger(self, x=None, y=None):
        if x is None:
            self.page.evaluate("document.getElementById('demo-finger').style.display='none'")
        else:
            self.page.evaluate(f"(() => {{ const f = document.getElementById('demo-finger'); f.style.display='block'; f.style.left='{x}px'; f.style.top='{y}px'; }})()")

    def center(self, selector, nth=0):
        box = self.page.locator(selector).nth(nth).bounding_box()
        return box["x"] + box["width"] / 2, box["y"] + box["height"] / 2

    def tap(self, x, y, after=0.4):
        self.finger(x, y)
        self.page.mouse.move(x, y)
        self.frame()
        self.page.mouse.down()
        self.frame()
        self.frame()
        self.page.mouse.up()
        released = self.t
        self.frame()
        self.finger()
        self.hold(after)
        return released

    def tap_on(self, selector, nth=0, after=0.4):
        return self.tap(*self.center(selector, nth), after=after)

    def drag(self, x0, y0, x1, y1, seconds, after=0.3):
        """Press, move along an eased path one step per frame, release."""
        steps = max(2, round(seconds * FPS))
        self.finger(x0, y0)
        self.page.mouse.move(x0, y0)
        self.page.mouse.down()
        self.frame()
        for i in range(1, steps + 1):
            k = i / steps
            e = 1 - (1 - k) ** 3
            x, y = x0 + (x1 - x0) * e, y0 + (y1 - y0) * e
            self.page.mouse.move(x, y)
            self.finger(x, y)
            self.frame()
        self.frame()
        self.page.mouse.up()
        self.finger()
        self.hold(after)

    def wait_for(self, js):
        """Wait in real time for something off the app clock (a script load). Polled from here:
        the page's own timers and animation frames only move when the fake clock does."""
        end = time.time() + 15
        while not self.page.evaluate(js):
            if time.time() > end:
                raise TimeoutError(js)
            time.sleep(0.05)


def route(r):
    path = r.request.url.split(ORIGIN, 1)[1].split("?", 1)[0].split("#", 1)[0] or "/"
    f = ROOT / ("index.html" if path == "/" else path.lstrip("/"))
    if not f.is_file():
        return r.fulfill(status=404, body="")
    r.fulfill(status=200, body=f.read_bytes(), content_type=mimetypes.guess_type(f.name)[0] or "application/octet-stream")


def main():
    SHOTS.mkdir(parents=True, exist_ok=True)
    for old in SHOTS.glob("*.jpg"):
        old.unlink()
    lengths = clip_lengths()
    with sync_playwright() as p:
        browser = p.chromium.launch(channel="chromium", args=["--autoplay-policy=no-user-gesture-required"])
        ctx = browser.new_context(viewport=VIEW, device_scale_factor=2, is_mobile=True, has_touch=True,
                                  service_workers="block", reduced_motion="reduce", color_scheme="dark")
        ctx.route(f"{ORIGIN}/**", route)
        ctx.add_init_script(HOOKS % (json.dumps(lengths), json.dumps(json.dumps(workouts()))))
        page = ctx.new_page()
        start = datetime(2026, 12, 20, 9, 0, tzinfo=timezone.utc)
        page.clock.install(time=start)
        page.goto(ORIGIN + "/")
        # The fake clock runs freely until paused; from here it only moves a frame at a time.
        page.clock.pause_at(datetime(2026, 12, 20, 9, 1, tzinfo=timezone.utc))
        page.evaluate("document.fonts.ready.then(() => 1)")
        page.evaluate(FINGER)
        d = Demo(page)

        # 1. The list.
        d.caption = "A gym timer you can\nread from the floor"
        d.hold(2.4)

        # 2. Swipe left to uncover Delete, close it; swipe right to uncover Edit, tap it.
        d.caption = "Swipe left to delete,\nright to edit"
        x, y = d.center(".wk[data-swipe] .wk-main", 1)
        d.drag(300, y, 150, y, 0.5, after=0.8)
        d.tap(195, 60, after=0.3)
        x, y = d.center(".wk[data-swipe] .wk-main", 2)
        d.drag(60, y, 220, y, 0.5, after=0.6)
        d.tap_on(".wk.open-edit .u-edit", after=0.8)

        # 3. Reorder: drag Climbers to the top by its handle.
        d.caption = "Drag to reorder"
        gx, gy = d.center(".iv[data-r='0'] .grip", 2)
        _, top = d.center(".iv[data-r='0'] .grip", 0)
        d.drag(gx, gy, gx, top - 8, 0.9, after=1.0)

        # 4. Share as a QR code.
        d.caption = "Share any workout\nas a QR code"
        for _ in range(10):
            page.evaluate("window.scrollBy(0, 64)")
            d.frame()
        page.locator("[data-act='share']").scroll_into_view_if_needed()
        d.tap_on("[data-act='share']", after=0.1)
        d.wait_for("!!document.querySelector('.qr svg')")
        d.hold(2.4)
        d.tap_on(".back", after=0.5)

        # 5. Run it: prepare, then the first exercise with its voice call.
        d.caption = "Big clock.\nFull-screen color."
        t0 = d.tap_on(".dock [data-act='play']", after=1.2)
        d.skip_until(t0 + 10000 - 3350)
        d.hold(3.35)                            # 3-2-1
        d.caption = "A voice coach calls\nevery change"
        d.hold(1.9)                             # "Round 1. Climbers"

        # 6. The controls: pause, resume, skip ahead.
        d.caption = "Pause, skip, or end\nwith one thumb"
        d.tap_on("#pause", after=1.1)
        d.tap_on("#pause", after=0.4)
        d.tap_on(".ctrl [data-act='next']", after=1.5)    # Burpees
        ts = d.tap_on(".ctrl [data-act='next']", after=1.0)  # Swings

        # 7. Into the rest.
        d.caption = "Work in lime.\nRest in red."
        d.skip_until(ts + 40000 - 3350)
        d.hold(3.35 + 1.6)                      # 3-2-1, then Rest

        cues = page.evaluate("window.__cues")
        browser.close()

    (WORK / "capture.json").write_text(json.dumps({"fps": FPS, "frames": d.frames, "cues": cues}, indent=0))
    print(f"{len(d.frames)} frames ({len(d.frames) / FPS:.1f} s), {len(cues)} cues")


if __name__ == "__main__":
    main()
