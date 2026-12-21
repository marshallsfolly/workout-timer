"""Draws the link-preview cards from a run-screen frame of a demo capture (tools/demo/capture.py):
og.png (1200x630) for the app's Open Graph and Twitter tags, github-social-preview.png (1280x640)
for the repository's social preview, which is uploaded by hand in the repo settings.

    python3 tools/demo/og_card.py <run-screen shot.jpg> <out dir>
"""
import os
import pathlib
import sys

from PIL import Image, ImageDraw, ImageFont

F = pathlib.Path(os.environ["GEIST_FONT_DIR"]) / "truetype"
LIME, WHITE, MUTE, RULE = (152, 255, 69), (255, 255, 255), (157, 157, 157), (44, 44, 44)


def bold(n):
    return ImageFont.truetype(str(F / "GeistMono-Bold.ttf"), n)


def medium(n):
    return ImageFont.truetype(str(F / "GeistMono-Medium.ttf"), n)


def card(shot, W, H):
    img = Image.new("RGB", (W, H), (0, 0, 0))
    d = ImageDraw.Draw(img)
    u = H / 630                      # laid out at 1200x630; other sizes scale from it
    m = round(64 * u)
    # The run screen on the right, cropped by the bottom edge.
    ph = round(H * 1.36)
    pw = round(ph * 390 / 844)
    px = W - m - pw
    img.paste(Image.open(shot).convert("RGB").resize((pw, ph), Image.LANCZOS), (px, m))
    d.rectangle((px - 2, m - 2, px + pw + 1, H + 4), outline=RULE, width=2)
    # Mark: the app's start button.
    s = round(76 * u)
    d.rectangle((m, m, m + s, m + s), fill=LIME)
    d.polygon([(m + s * .36, m + s * .27), (m + s * .36, m + s * .73), (m + s * .75, m + s * .5)], fill=(0, 0, 0))
    y = m + s + round(44 * u)
    for line in ("INTERVAL TIMER", "FOR THE GYM"):
        d.text((m, y), line, font=bold(round(66 * u)), fill=WHITE)
        y += round(78 * u)
    y += round(18 * u)
    d.line((m, y, px - m, y), fill=WHITE, width=2)
    y += round(28 * u)
    for line in ("Read it from the floor.", "A voice coach on every change.", "Share workouts by QR code."):
        d.text((m, y), line, font=medium(round(26 * u)), fill=MUTE)
        y += round(38 * u)
    d.text((m, H - m - round(22 * u)), "FREE · NO ACCOUNT · WORKS OFFLINE", font=medium(round(22 * u)), fill=LIME)
    return img


if __name__ == "__main__":
    shot, out = sys.argv[1], pathlib.Path(sys.argv[2])
    out.mkdir(parents=True, exist_ok=True)
    card(shot, 1200, 630).save(out / "og.png", optimize=True)
    card(shot, 1280, 640).save(out / "github-social-preview.png", optimize=True)
