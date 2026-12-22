# Downloads a font source and checks its sha256. Sourced by build.sh and build_all.sh (with .).
#
# On a slow line the connection can drop partway, which curl --retry does not cover, so each attempt resumes from where the last one stopped.
# SECURITY (download limits): maximum size of a download, so the disk is not filled before the sha256 check (since curl 8.4 it also stops mid-transfer without Content-Length).
# curl applies --max-filesize to each attempt, so what is already on disk is subtracted; otherwise resuming would multiply the limit.
# Time limits: 20 s to connect and 15 minutes per attempt, up to 10 attempts
FETCH_MAX=536870912
FETCH_ATTEMPTS=10

fetch() { # <url> <file> <sha256>
    rm -f "$2"
    fetch_n=1
    while :; do
        fetch_have=0
        [ ! -f "$2" ] || fetch_have="$(wc -c < "$2")"
        # 0 would mean "no limit" to curl
        fetch_left=$((FETCH_MAX - fetch_have))
        [ "$fetch_left" -gt 0 ] || { echo "[fonts] larger than $FETCH_MAX bytes: $1" >&2; return 1; }
        fetch_rc=0
        curl -fsSL --proto '=https' --proto-redir '=https' --connect-timeout 20 --max-time 900 --max-filesize "$fetch_left" -C - -o "$2" -- "$1" || fetch_rc=$?
        case "$fetch_rc" in
            0) break ;;
            63) echo "[fonts] larger than $FETCH_MAX bytes: $1" >&2; return 1 ;;
            # The server cannot resume: start over
            33) rm -f "$2" ;;
        esac
        [ "$fetch_n" -lt "$FETCH_ATTEMPTS" ] || return 1
        fetch_n=$((fetch_n + 1))
        sleep 3
    done
    echo "$3  $2" | sha256sum -c -
}
