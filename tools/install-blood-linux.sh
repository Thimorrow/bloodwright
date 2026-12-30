#!/bin/sh
set -eu

if [ "$(uname -sm)" != "Linux x86_64" ]; then
  echo "This Blood archive requires Linux x86_64" >&2
  exit 1
fi

version=0.0.26
archive="blood-$version-linux-x86_64.tar.gz"
sha256=48d8559540831112ae35d5699db990eec5176566eee8e3ac29505fd34e62c1e6
dest=${1:?Pass a new directory for the Blood toolchain}

mkdir -m 700 -- "$dest"
cd "$dest"
trap 'rm -f -- "$archive"' EXIT
curl -q -fsSL --proto '=https' --connect-timeout 15 --max-time 120 --retry 2 \
  -o "$archive" "https://github.com/anomalyco/blood/releases/download/v$version/$archive"
printf '%s  %s\n' "$sha256" "$archive" | sha256sum --check -

# Keep blood-dev, the standard library and the runtime beside the compiler.
tar -xzf "$archive" --no-same-owner
./blood --version
