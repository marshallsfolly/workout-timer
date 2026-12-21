{
  description = "Workout timer";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs = { nixpkgs, ... }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" ];
      each = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in {
      devShells = each (pkgs: {
        default = pkgs.mkShell {
          packages = with pkgs; [
            wrangler
            nodejs_22
            cacert
            # Font tools (subset Geist Mono into public/fonts), and the demo video
            # (tools/demo: Playwright drives the app, Pillow lays out the frames).
            (python3.withPackages (ps: [ ps.fonttools ps.brotli ps.playwright ps.pillow ]))
            # Voice recording (tools/voice_gen.mjs) needs FAL_KEY; sops reads it from an encrypted file.
            sops
            ffmpeg-headless
            gh
          ];
          shellHook = ''
            export SSL_CERT_FILE=''${SSL_CERT_FILE:-/etc/ssl/certs/ca-certificates.crt}
            export GEIST_FONT_DIR=${pkgs.geist-font}/share/fonts
            export PLAYWRIGHT_BROWSERS_PATH=${pkgs.playwright-driver.browsers-chromium}
            export PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS=true
            # Browser libraries vendored into public/vendor (see tools/vendor.sh).
            export QRCODE_GENERATOR_TGZ=${pkgs.fetchurl {
              url = "https://registry.npmjs.org/qrcode-generator/-/qrcode-generator-1.4.4.tgz";
              hash = "sha256-q27UfTeId0Qd6ulZcuB7JxbCZUWnNaI6prnUQrMwJu0=";
            }}
            export JSQR_TGZ=${pkgs.fetchurl {
              url = "https://registry.npmjs.org/jsqr/-/jsqr-1.4.0.tgz";
              hash = "sha256-tSmbN5F6H+eoyrndXMa4rM+CZjrdgKvlv3dhqSHMZgI=";
            }}
          '';
        };
      });
    };
}
