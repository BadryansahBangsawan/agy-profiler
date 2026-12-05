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

  if command -v codesign >/dev/null 2>&1; then
    codesign --force --sign - "$out" >/dev/null 2>&1 || echo "warning: codesign failed for $out" >&2
  fi

  (cd "$OUT" && shasum -a 256 "agyp-darwin-$target" > "agyp-darwin-$target.sha256")
done

file "$OUT"/agyp-darwin-arm64 "$OUT"/agyp-darwin-x64
echo "macOS binaries written to $OUT"
