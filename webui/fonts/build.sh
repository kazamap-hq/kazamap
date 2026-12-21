#!/bin/sh
# Builds the core map label fonts (pbf, MapLibre glyphs). Run in the fonts stage of webui/Dockerfile.
#
#   sh build.sh <out_dir>    <out_dir>/<fontstack>/<range>.pbf (served by the web UI at /fonts/{fontstack}/{range}.pbf)
#
# The fonts here match BUILTIN_FONTS in shared/types/map.ts. Region pack fonts are added to the same output by
# build_all.sh from the declarations in plugins/<id>/data/fonts.json.
# - Noto Sans Regular / Bold: built by openmaptiles/fonts (v2.0; includes Arabic, Thai, Devanagari, etc.)
# SIL Open Font License 1.1 (OFL.txt is placed in the output). Downloads are pinned to a version and checked with sha256
set -eu

OUT="${1:?usage: build.sh <out_dir>}"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

OPENMAPTILES="https://github.com/openmaptiles/fonts/releases/download/v2.0/noto-sans.zip"
OFL="https://raw.githubusercontent.com/notofonts/noto-cjk/Sans2.004/LICENSE"

fetch() { # <url> <file> <sha256>
    curl -fsSL --retry 3 -o "$2" "$1"
    echo "$3  $2" | sha256sum -c -
}

mkdir -p "$OUT"
fetch "$OPENMAPTILES" "$WORK/noto-sans.zip" d117316544b43a5dde7ee761b36e17701e9f85574e181d76a74814240fdbaf34
fetch "$OFL" "$OUT/OFL.txt" 6a73f9541c2de74158c0e7cf6b0a58ef774f5a780bf191f2d7ec9cc53efe2bf2

unzip -q "$WORK/noto-sans.zip" -d "$WORK/openmaptiles"
for name in "Noto Sans Regular" "Noto Sans Bold"; do
    src="$(find "$WORK/openmaptiles" -type d -name "$name" | head -n 1)"
    [ -n "$src" ] || { echo "not found in noto-sans.zip: $name" >&2; exit 1; }
    rm -rf "$OUT/$name"
    cp -r "$src" "$OUT/$name"
done

for name in "Noto Sans Regular" "Noto Sans Bold"; do
    [ -f "$OUT/$name/0-255.pbf" ] || { echo "missing: $OUT/$name/0-255.pbf (found: $(ls "$OUT" | tr '\n' ','))" >&2; exit 1; }
    echo "[fonts] $name $(du -sh "$OUT/$name" | cut -f1)"
done
