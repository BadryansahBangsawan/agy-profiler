#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

if ! command -v bun >/dev/null 2>&1; then
  echo "bun is required to build standalone macOS binaries (https://bun.sh)" >&2
  exit 1
fi

VERSION="$(node -p "require('./package.json').version")"
OUT="dist/macos"
rm -rf "$OUT"
mkdir -p "$OUT"

for target in arm64 x64; do
  out="$OUT/agyp-darwin-$target"
  echo "building agyp-darwin-$target ($VERSION)"
  bun build src/index.ts \
    --compile \
    --target="bun-darwin-$target" \
    --outfile "$out" \
    --define "process.env.AGYP_VERSION=\"$VERSION\"" \
    --define 'process.env.AGYP_BUNDLED="1"'

  # Ad-hoc signature (no identity); arm64 macOS refuses to run an unsigned binary.
  # A failed signature stops the build instead of shipping a broken file.
  codesign --force --sign - "$out"
  codesign --verify "$out"

  (cd "$OUT" && shasum -a 256 "agyp-darwin-$target" > "agyp-darwin-$target.sha256")
done

file "$OUT"/agyp-darwin-arm64 "$OUT"/agyp-darwin-x64
echo "macOS binaries written to $OUT"
