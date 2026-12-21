"""Turns a capture (tools/demo/capture.py) into a vertical 1080x1920 social video: the phone screen
on black with captions in Geist Mono, a closing card, and the app's own cues as the soundtrack,
placed where the app played them.

    DEMO_ORIGIN=https://your.app.host python3 tools/demo/compose.py <work dir> <out.mp4>
"""
import json
import os
import pathlib
import subprocess
import sys

from PIL import Image, ImageDraw, ImageFont

ROOT = pathlib.Path(__file__).resolve().parents[2] / "public"
WORK = pathlib.Path(sys.argv[1])
OUT = pathlib.Path(sys.argv[2])
FONTS = pathlib.Path(os.environ["GEIST_FONT_DIR"]) / "truetype"

W, H = 1080, 1920
PHONE_H = 1480
PHONE_W = round(PHONE_H * 390 / 844)
X0 = (W - PHONE_W) // 2          # captions and footer align with the phone's left edge
Y0 = 268
LIME, WHITE, MUTE, RULE = (152, 255, 69), (255, 255, 255), (157, 157, 157), (44, 44, 44)
APP = os.environ.get("DEMO_ORIGIN", "https://timer.marshall.nexus").split("://", 1)[-1].rstrip("/")
REPO = "github.com/marshallsfolly/workout-timer"
END_SECONDS = 4.0

bold = lambda size: ImageFont.truetype(str(FONTS / "GeistMono-Bold.ttf"), size)
medium = lambda size: ImageFont.truetype(str(FONTS / "GeistMono-Medium.ttf"), size)


def lines(draw, x, y, text, font, fill, gap):
    for line in text.split("\n"):
        draw.text((x, y), line, font=font, fill=fill)
        y += gap
    return y


def frame(shot, caption):
    img = Image.new("RGB", (W, H), (0, 0, 0))
    phone = Image.open(shot).convert("RGB").resize((PHONE_W, PHONE_H), Image.LANCZOS)
    img.paste(phone, (X0, Y0))
    d = ImageDraw.Draw(img)
    d.rectangle((X0 - 2, Y0 - 2, X0 + PHONE_W + 1, Y0 + PHONE_H + 1), outline=RULE, width=2)
    lines(d, X0, 104, caption.upper(), bold(54), WHITE, 66)
    d.text((X0, Y0 + PHONE_H + 44), APP, font=medium(28), fill=MUTE)
    return img


def end_card():
    img = Image.new("RGB", (W, H), (0, 0, 0))
    d = ImageDraw.Draw(img)
    # The app's start button, as a mark.
    d.rectangle((X0, 470, X0 + 112, 470 + 112), fill=LIME)
    d.polygon([(X0 + 40, 500), (X0 + 40, 552), (X0 + 84, 526)], fill=(0, 0, 0))
    y = lines(d, X0, 640, "INTERVAL TIMER\nFOR THE GYM", bold(64), WHITE, 78)
    d.line((X0, y + 28, X0 + PHONE_W, y + 28), fill=WHITE, width=2)
    y = lines(d, X0, y + 64, APP, bold(56), LIME, 70)
    y = lines(d, X0, y + 8, "ADD IT TO YOUR\nHOME SCREEN", bold(64), WHITE, 78)
    y = lines(d, X0, y + 36, "SAFARI  SHARE › ADD TO HOME SCREEN\nCHROME  MENU › ADD TO HOME SCREEN", medium(28), MUTE, 44)
    lines(d, X0, y + 36, "FREE. NO ACCOUNT. WORKS OFFLINE.", medium(28), WHITE, 44)
    d.text((X0, Y0 + PHONE_H + 44), REPO, font=medium(28), fill=MUTE)
    return img


def main():
    cap = json.loads((WORK / "capture.json").read_text())
    fps = cap["fps"]
    dt = 1000 / fps
    frames = cap["frames"]
    out_dir = WORK / "frames"
    out_dir.mkdir(exist_ok=True)
    for old in out_dir.glob("*.jpg"):
        old.unlink()

    # Phone frames, then the closing card.
    for i, (_, caption) in enumerate(frames):
        frame(WORK / "shots" / f"{i:05d}.jpg", caption).save(out_dir / f"{i:05d}.jpg", quality=92)
    card = end_card()
    n_end = round(END_SECONDS * fps)
    for k in range(n_end):
        card.save(out_dir / f"{len(frames) + k:05d}.jpg", quality=92)
    total = (len(frames) + n_end) / fps

    # Each cue goes where it played: inside a recorded frame, offset by how far into it.
    # Cues that played during a jump cut are left out.
    placed = []
    for cue in cap["cues"]:
        for i, (t, _) in enumerate(frames):
            if t <= cue["t"] < t + dt:
                placed.append((i / fps + (cue["t"] - t) / 1000, cue["path"], cue.get("volume", 1)))
                break
    # The app's finish: bell and "Workout complete" over the closing card.
    voice = next((p for _, p, _ in placed if p.startswith("/voices/")), "/voices/alice/work.mp3").split("/")[2]
    placed += [(len(frames) / fps + 0.15, "/sfx/bell.mp3", 1), (len(frames) / fps + 0.35, f"/voices/{voice}/workout-complete.mp3", 1)]

    args = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-t", f"{total:.3f}", "-i", "anullsrc=r=44100:cl=stereo"]
    chains, labels = [], ["[0:a]"]
    for k, (at, path, vol) in enumerate(placed, start=1):
        args += ["-i", str(ROOT / path.lstrip("/"))]
        ms = max(0, round(at * 1000))
        chains.append(f"[{k}:a]aresample=44100,aformat=channel_layouts=stereo,volume={vol:.2f},adelay={ms}|{ms}[c{k}]")
        labels.append(f"[c{k}]")
    mix = ";".join(chains + [f"{''.join(labels)}amix=inputs={len(labels)}:normalize=0:duration=first,alimiter=limit=0.9[a]"])
    subprocess.run(args + ["-filter_complex", mix, "-map", "[a]", str(WORK / "mix.wav")], check=True)

    OUT.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
                    "-framerate", str(fps), "-i", str(out_dir / "%05d.jpg"), "-i", str(WORK / "mix.wav"),
                    "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p", "-threads", "2",
                    "-c:a", "aac", "-b:a", "160k", "-t", f"{total:.3f}", "-movflags", "+faststart", str(OUT)], check=True)
    print(f"{OUT}: {total:.1f} s, {len(frames) + n_end} frames, {len(placed)} cues")


if __name__ == "__main__":
    main()
