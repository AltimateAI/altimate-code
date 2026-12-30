#!/usr/bin/env bash
# Re-sign a macOS release binary and rebuild its archive from the signed file.
#
# Bun 1.3.14 emits macOS executables whose embedded signature does not verify:
# arm64 gets a wrong hash for the last page (oven-sh/bun#39837, fixed in 1.4.1),
# x64 keeps the signature of the Bun runtime it was built from. Needs macOS.
#
# Usage: sign-macos.sh <dist dir> <target>   e.g. sign-macos.sh dist darwin-arm64
set -euo pipefail

dist=$(cd "$1" && pwd)
target=$2
binary="$dist/@altimateai/altimate-code-$target/bin/altimate-code"
archive="$dist/altimate-$target.zip"

for file in "$binary" "$archive"; do
  if [ ! -f "$file" ]; then
    echo "error: $file not found" >&2
    exit 1
  fi
done

# Artifact upload drops the executable bit.
chmod 755 "$binary"
codesign --force --sign - --identifier altimate-code "$binary"
codesign --verify --strict --verbose=2 "$binary"

# The archive ships the same executable under the name `altimate`.
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp "$binary" "$work/altimate"
rm "$archive"
(cd "$work" && zip -q "$archive" altimate)

# Verify what users will extract, not only the file that went in.
mkdir "$work/check"
unzip -q "$archive" -d "$work/check"
codesign --verify --strict --verbose=2 "$work/check/altimate"
cmp "$binary" "$work/check/altimate"
echo "Signed and verified $target"
