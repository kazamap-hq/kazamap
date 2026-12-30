import _ from "ansuko"
import { TileServerApiKey } from "kazamap-shared/helpers/tile_server_key"
import { GetSqlMode, Rows, ValidConfig } from "kazamap-shared/helpers/db"
import { OwnerLayerRole } from "./layer_owner_role"
import { LookupTileLayers, PatchTileLayer, TileLayerRole } from "./table_layer"

// Startup resend of database roles for saved layers that tile-server holds without one.

/**
 * Retry interval, and the number of attempts before reporting that tile-server is unreachable. Retries continue after the report
 * (same as tile_connection_check.ts), so a tile-server that comes up later still gets the roles without restarting api.
 */
const WARN_AFTER_ATTEMPTS = 10
const INTERVAL_MS = 30_000

/** Call counter. When called again after a database switch, the earlier run (retrying with rows read from the old database) stops */
let run = 0

/**
 * SECURITY (role switching): runs once at startup. Saved layers created before tile-server recorded roles have an empty pg_role there,
 * so they are read with tile-server's connection role: they bypass RLS that applies to kazamap_app and are still served after
 * privileges are revoked from kazamap_app. Such layers get their owner's role resent (decided as in asOwner, by OwnerLayerRole: the role
 * recorded on the layer, else the owner's default role) with PATCH (rebuilt asynchronously; cache_buster is bumped too). Once resent,
 * pg_role is set, so later starts do nothing.
 * Layers whose owner is gone, lost the role, or has no role get api's connection role (TileLayerRole(null), the same narrow side as new
 * layers). Sending nothing would leave pg_role empty and the layer read with tile-server's connection role.
 * Simple mode only (in strict mode tile-server rejects self with an error and does not serve layers without a role).
 * If tile-server is unreachable, it retries after a pause.
 */
export const ResendLegacyTileRoles = async (): Promise<void> => {
    if (!_.trim(process.env.TILE_SERVER_INTERNAL_URL) || !TileServerApiKey()) { return }
    // Nothing before setup (ValidConfig comes before GetSqlMode, which would otherwise warn every time)
    if (!ValidConfig() || GetSqlMode() === "strict") { return }
    const mine = ++run
    const rows = await _.swallow(() => Rows<{ uid: string, created_user_uid: string | null, pg_role: string | null }>(
        `SELECT uid, created_user_uid, pg_role FROM $T{map_layers_live}`)) ?? []
    if (_.isEmpty(rows)) { return }
    for (let i = 1; ; i++) {
        if (mine !== run) { return }
        // After the report, unreachable or rejected lookups (an API key mismatch and the like, which lasts until fixed) are not logged,
        // since retries never stop and would log every 30 seconds
        const { rows: tiles, reached } = await LookupTileLayers(rows.map(r => r.uid.trim()), { quiet: i > WARN_AFTER_ATTEMPTS })
        if (mine !== run) { return }
        let resent = 0
        // Decided once per pair of owner and recorded role (not one LoadUserRole per layer)
        const decidedBy = new Map<string, Promise<string>>()
        const decide = (owner: string | null, recorded: string | null): Promise<string> => {
            const key = `${owner ?? ""}\u0000${recorded ?? ""}`
            if (!decidedBy.has(key)) {
                const decided = (async () => (owner ? (await OwnerLayerRole(owner, recorded))?.pgRole : null) || TileLayerRole(null))()
                // Failures are not remembered (otherwise one failure would skip every other layer of the same pair; the next layer decides again)
                decided.catch(() => { if (decidedBy.get(key) === decided) { decidedBy.delete(key) } })
                decidedBy.set(key, decided)
            }
            return decidedBy.get(key)!
        }
        for (const r of rows) {
            const uid = r.uid.trim()
            if (tiles.get(uid)?.pg_role_set !== false) { continue }
            try {
                // The reading role is decided as in asOwner. Owner gone, recorded role taken away, role missing in PG, or owner without a role:
                // api's connection role (with separate users, tile-server's connection role is made a member of it; see TileLayerRole)
                const pgRole = await decide(r.created_user_uid?.trim() || null, r.pg_role)
                await PatchTileLayer(uid, { pg_role: pgRole, mode: "async" })
                resent++
            } catch (e) {
                console.warn("[LAYERS]", "failed to resend the DB role of a saved layer to the tile-server", uid, (e as Error)?.message)
            }
        }
        if (resent) { console.info("[LAYERS]", `resent the DB role of ${resent} saved layer(s) made before the tile-server recorded roles`) }
        // Reached but no layers at all (a fresh tile-server, or a switch target): nothing to send, so stop (not the same as unreachable).
        // If only some lookups failed, the reached ones were sent above and it retries (those have pg_role_set true next time and are skipped)
        if (reached) { return }
        if (i === WARN_AFTER_ATTEMPTS) { console.warn("[LAYERS]", "could not reach the tile-server to resend the DB roles of saved layers; still retrying (further lookup failures are not logged)") }
        await new Promise(resolve => setTimeout(resolve, INTERVAL_MS).unref())
    }
}
