# Extracts the pbf files of one fontstack from a prebuilt pbf zip (e.g. the openmaptiles/fonts layout).
# Sourced by build_all.sh (with .). Test cases: plugin-api/harness/font_sources_cases.ts.
#
#   unzip_pbf <zip> <dir in the zip> <dest>
#
# SECURITY (zip slip): extraction is not left to unzip (writing by the names inside could write outside dest with ../ or absolute paths).
# Only entries named exactly "<dir>/<digits>-<digits>.pbf" are read one by one via stdout and written under names chosen here.
# SECURITY (zip bomb): extracted size is limited to PBF_MAX each, FONTSTACK_MAX in total and PBF_COUNT_MAX files. The declaration check limits
# directory names to letters, digits, space, -, _ and / (no unzip wildcard characters)
PBF_MAX=$((4 * 1024 * 1024))
FONTSTACK_MAX=$((128 * 1024 * 1024))
PBF_COUNT_MAX=256

unzip_pbf() { # <zip> <dir> <dest>
    mkdir -p "$3"
    _total=0
    _count=0
    _list="$(mktemp)"
    unzip -Z1 "$1" > "$_list"
    while IFS= read -r _entry; do
        case "$_entry" in "$2"/*) ;; *) continue ;; esac
        _base="${_entry#"$2"/}"
        printf '%s\n' "$_base" | grep -Eqx '[0-9]{1,5}-[0-9]{1,5}\.pbf' || continue
        _count=$((_count + 1))
        [ "$_count" -le "$PBF_COUNT_MAX" ] || { rm -f "$_list"; echo "[fonts] $1: more than $PBF_COUNT_MAX pbf files in $2" >&2; return 1; }
        unzip -p "$1" "$_entry" | head -c $((PBF_MAX + 1)) > "$3/$_base"
        _size=$(wc -c < "$3/$_base")
        [ "$_size" -le "$PBF_MAX" ] || { rm -f "$_list"; echo "[fonts] $1: $_entry is larger than $PBF_MAX bytes" >&2; return 1; }
        _total=$((_total + _size))
        [ "$_total" -le "$FONTSTACK_MAX" ] || { rm -f "$_list"; echo "[fonts] $1: $2 is larger than $FONTSTACK_MAX bytes" >&2; return 1; }
    done < "$_list"
    rm -f "$_list"
    [ -f "$3/0-255.pbf" ] || { echo "[fonts] $1: $2/0-255.pbf is not in the zip" >&2; return 1; }
}
