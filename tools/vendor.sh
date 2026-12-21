#!/usr/bin/env bash
# Copies the pinned browser libraries from the flake's store paths into public/vendor.
# Run inside the dev shell (it sets QRCODE_GENERATOR_TGZ and JSQR_TGZ).
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
out="$root/public/vendor"
mkdir -p "$out"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

# qrcode-generator 1.4.4 (MIT, Kazuhiko Arase; the license is in the file header): draws the share QR code.
tar -xzf "$QRCODE_GENERATOR_TGZ" -C "$tmp" package/qrcode.js
cp "$tmp/package/qrcode.js" "$out/qrcode.js"

# jsQR 1.4.0 (Apache-2.0, Cosmo Wolfe): reads QR codes from the camera or a photo.
tar -xzf "$JSQR_TGZ" -C "$tmp" package/dist/jsQR.js package/LICENSE
cp "$tmp/package/dist/jsQR.js" "$out/jsQR.js"
cp "$tmp/package/LICENSE" "$out/jsQR.LICENSE"

ls -l "$out"
