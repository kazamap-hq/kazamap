#!/bin/sh
# Builds the core fonts, then the fonts of the region packs in the build (declared in plugins/<id>/data/fonts.json), in order.
#
#   sh build_all.sh <out_dir> [<pack_dir> ...]
#   node plugin-api/gen.mjs --list0 | xargs -0 sh webui/fonts/build_all.sh <out_dir>
#
# The pack list comes from gen.mjs --list0 (KAZAMAP_PLUGINS, bundled packs and id overlaps resolved the same way as gen.mjs).
# Do not glob plugins/ here (that would fetch fonts.json from directories without a manifest or not included). Without packs, only the core fonts.
# Packs have no shell scripts (declarations are data). This script reads the declarations, fetches the sources, checks sha256 and converts with build_pbf_glyphs.
# SECURITY (pack declarations): some declarations have not passed the check (plugin-api/check.ts), e.g. community packs, so the format rules
# (same as CheckFontSources in plugin-api/index.ts) are applied here with jq too, and values are never expanded by the shell (only passed as arguments).
# One source = one fontstack (OTF/TTF are converted with build_pbf_glyphs; for prebuilt pbf zips, unzip_pbf.sh extracts the pbf files in dir).
# A zip with the same URL is fetched only once. The full license text is placed as LICENSE.txt in each fontstack.
# SECURITY (glyph spoofing): stops if a fontstack name overlaps the core or another pack (otherwise a pack placed earlier could swap an official
# pack's characters for different glyphs). A declaration with the same url and sha256 as another pack's is the same font, so it is allowed
set -eu

OUT="${1:?usage: build_all.sh <out_dir> [<pack_dir> ...]}"
shift
HERE="$(cd "$(dirname "$0")" && pwd)"
. "$HERE/unzip_pbf.sh"

sh "$HERE/build.sh" "$OUT"

# Format rules (keep in sync with CheckFontSources; in jq regexes $ also matches before a trailing newline, so the ends are written with \A and \z). On success, outputs "fontstack<TAB>url<TAB>sha256<TAB>dir" lines and finally "-license<TAB>url<TAB>sha256" (- never starts a fontstack)
JQ_CHECK='
def keys_only($k): (keys - $k) == [];
def fontstack: type == "string" and test("\\A[A-Za-z0-9](?:[A-Za-z0-9 _-]{0,62}[A-Za-z0-9_-])?\\z");
def url: type == "string" and test("\\Ahttps://([A-Za-z0-9-]+\\.)+[A-Za-z]{2,}(:[0-9]+)?/[A-Za-z0-9._~%+/-]+\\z");
def sha: type == "string" and test("\\A[0-9a-f]{64}\\z");
def zipdir: type == "string" and test("\\A[A-Za-z0-9][A-Za-z0-9 _-]{0,63}(/[A-Za-z0-9][A-Za-z0-9 _-]{0,63}){0,3}\\z");
if type == "object" and keys_only(["sources", "license"])
    and (.sources | type == "array" and length > 0 and length <= 16 and all(.[];
        type == "object" and keys_only(["fontstack", "url", "sha256", "dir"])
        and (.fontstack | fontstack) and (.url | url and test("\\.(otf|ttf|zip)\\z")) and (.sha256 | sha)
        and (if (.url | test("\\.zip\\z")) then (.dir | zipdir) else has("dir") | not end)))
    and ([.sources[].fontstack] | length == (unique | length))
    and (.license | type == "object" and keys_only(["id", "url", "sha256"])
        and (.id | IN("OFL-1.1", "Apache-2.0", "UFL-1.0", "MIT")) and (.url | url) and (.sha256 | sha))
then (.sources[] | [.fontstack, .url, .sha256, .dir // ""] | @tsv), (["-license", .license.url, .license.sha256] | @tsv)
else error("data/fonts.json does not match the declaration format (plugin-api/index.ts FontSourcesFile)") end'

# SECURITY (download limits): maximum size of a download, so the disk is not filled before the sha256 check (since curl 8.4 it also stops mid-transfer without Content-Length).
# Time limits: 20 s to connect, 15 minutes in total
FETCH_MAX=512M

fetch() { # <url> <file> <sha256>
    curl -fsSL --proto '=https' --proto-redir '=https' --retry 3 --connect-timeout 20 --max-time 900 --max-filesize "$FETCH_MAX" -o "$2" -- "$1"
    echo "$3  $2" | sha256sum -c -
}

TAB="$(printf '\t')"
# fontstacks built by packs (fontstack<TAB>url<TAB>sha256), used for the overlap check
BUILT="$(mktemp)"
trap 'rm -f "$BUILT"' EXIT

build_pack() { # <fonts.json> <id>
    WORK="$(mktemp -d)"
    jq -r "$JQ_CHECK" "$1" > "$WORK/list"
    mkdir -p "$WORK/dl" "$WORK/src" "$WORK/zip"
    : > "$WORK/names"
    i=0
    while IFS="$TAB" read -r name url sha zdir; do
        if [ "$name" = "-license" ]; then
            fetch "$url" "$WORK/LICENSE.txt" "$sha"
            continue
        fi
        if [ -e "$OUT/$name" ]; then
            if grep -qxF "$name$TAB$url$TAB$sha" "$BUILT"; then
                echo "[fonts] $2: fontstack \"$name\" is already built from the same source"
                continue
            fi
            echo "[fonts] $2: fontstack \"$name\" is already built by the core or another pack from a different source. Rename it" >&2
            exit 1
        fi
        printf '%s\t%s\t%s\n' "$name" "$url" "$sha" >> "$BUILT"
        i=$((i + 1))
        # Downloads are named by sha256 (not the URL's file name). When several fontstacks come from the same zip, it is fetched only once
        file="$WORK/dl/$sha.${url##*.}"
        [ -f "$file" ] || fetch "$url" "$file" "$sha"
        case "$url" in
            *.zip) unzip_pbf "$file" "$zdir" "$WORK/zip/$i" ;;
            # build_pbf_glyphs turns each file into a directory named after the file without its extension (= the number)
            *) cp "$file" "$WORK/src/$i.${url##*.}" ;;
        esac
        printf '%s\t%s\n' "$i" "$name" >> "$WORK/names"
    done < "$WORK/list"
    [ -z "$(ls "$WORK/src")" ] || build_pbf_glyphs "$WORK/src" "$WORK/pbf"
    while IFS="$TAB" read -r i name; do
        built="$WORK/pbf/$i"
        [ -d "$built" ] || built="$WORK/zip/$i"
        [ -f "$built/0-255.pbf" ] || { echo "[fonts] $2: missing $name/0-255.pbf" >&2; exit 1; }
        mv "$built" "$OUT/$name"
        cp "$WORK/LICENSE.txt" "$OUT/$name/LICENSE.txt"
        echo "[fonts] $name $(du -sh "$OUT/$name" | cut -f1)"
    done < "$WORK/names"
    rm -rf "$WORK"
}

for dir in "$@"; do
    id="$(basename "$dir")"
    # The old form (a pack shell script) is not run; only warn if one is left
    [ ! -f "$dir/fonts/build.sh" ] || echo "[fonts] warning: $id/fonts/build.sh is not run (declare the font sources in data/fonts.json instead)" >&2
    [ -f "$dir/data/fonts.json" ] || continue
    echo "[fonts] plugin: $id"
    build_pack "$dir/data/fonts.json" "$id"
done
