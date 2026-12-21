// Child process of tile_error_reports.ts: calls tile-server's recording code (tile-server/src/manager/error_report.ts) with the tile-server config (CONFIG_DIR).
// Prints the result of the requested operation as one line of JSON. The cwd is tile-server (so that the root of frame file names is tile-server).
//
// record: one call each for what is recorded and what is not / response: whether a 500 from an admin endpoint is recorded (decision only; nothing is written) /
// again: boom once more / cleanup: delete by retention

import "ansuko/plugins/prototype"

const { CleanupTileServerErrors, RecordTileServerError, ShouldRecordTileServerError } = await import("../../../tile-server/src/manager/error_report")
const { Close } = await import("kazamap-shared/helpers/db")

/** A kazamap bug (TypeError). The function name appears in the frame. */
const boom = (): never => (null as unknown as { x: { y: never } }).x.y
const thrown = (fn: () => unknown): unknown => {
    try { fn() } catch (e) { return e }
    return null
}
const withCode = (message: string, code: string) => Object.assign(new Error(message), { code })
class DelayedError extends Error { override name = "DelayedError" }

// The case names become the names of the arrow functions, and so appear in stack frames. Keep them free of parentheses:
// a frame like `at name (x) (file:1:2)` is not parsed and is dropped. The person name stays non-ASCII, because non-ASCII words are what gets redacted.
const cases: Record<string, () => unknown> = {
    "TypeError: recorded": () => thrown(boom),
    "XX000: kazamap bug, recorded": () => withCode("internal error in tile build", "XX000"),
    "secret in the message: recorded redacted": () => new Error("connect failed host=db.internal.example password=hunter2-golden user 山田太郎 at /srv/data/secret.csv"),
    "23505: unique violation, not recorded": () => withCode("duplicate key value violates unique constraint \"golden_pk\"", "23505"),
    "42P01: missing table, not recorded": () => withCode("relation \"golden_nope\" does not exist", "42P01"),
    "deliberately thrown error: version mismatch, not recorded": () => new Error(JSON.stringify({ position: "TILE_WORKER", reason: "db_version_mismatch", message: "x" })),
    "DB switch: not recorded": () => new Error(JSON.stringify({ position: "DB_HELPER", reason: "db_switched" })),
    "BullMQ DelayedError: not recorded": () => new DelayedError("delayed"),
    "null: not recorded": () => null,
}

const op = process.argv[2]
const out: Record<string, unknown> = {}
try {
    if (op === "record") {
        for (const [name, make] of Object.entries(cases)) { out[name] = await RecordTileServerError(make()) }
    } else if (op === "response") {
        for (const [name, make] of Object.entries(cases)) { out[name] = ShouldRecordTileServerError(make(), "response") }
    } else if (op === "again") {
        // Same call shape as when recording (the fingerprint uses the top 5 frames, so a different call depth would be a different bug).
        out.again = await RecordTileServerError(cases["TypeError: recorded"]())
    } else if (op === "cleanup") {
        out.removed = await CleanupTileServerErrors()
    }
} finally {
    await Close().catch(() => undefined)
}
console.log(`@@${JSON.stringify(out)}`)
process.exit(0)
