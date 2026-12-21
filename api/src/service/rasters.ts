import { RequestEvent, RequestParams } from "@src/app"
import { ResponseApiError, ResponseData, ResponseJson, ResponseStatusCode } from "@src/manager/api_gateway"
import { GetRasterStorage } from "@src/manager/raster/storage"
import { DeleteRaster, GetRasterRow, ListRasterRows, RasterRow, RenameRaster, ToRasterRecord } from "@src/manager/raster/store"
import { ServiceDef } from "@src/router"
import { UserRole } from "kazamap-shared/types/auth"
import { ParseRasterUpdate, RasterErrorReason } from "kazamap-shared/types/raster"
import { IsUid } from "kazamap-shared/uid"

// Imported rasters (kazamap_meta.rasters). The import itself is POST /imports (kind: "raster").
//
//   GET    /rasters        all (newest first)
//   GET    /rasters/:uid   one
//   PUT    /rasters/:uid   rename (the creator and admins)
//   DELETE /rasters/:uid   delete (the creator and admins; adds a deletion version to the records and deletes the file too)
//
// Every kazamap user can see them (finer-grained sharing may come later).
// The COG file itself is served by the tile-server without authentication (cog_url; the URL contains two UIDs, so it is hard to guess).
// Anyone who learns the URL while it is listed can read it until it is deleted (same idea as tile-server tiles)

/** API roles that can change or delete other users' rasters. */
const RASTER_ADMIN_ROLES: UserRole[] = ["admin", "system"]


const rasterError = (reason: RasterErrorReason, statusCode: number, message?: string): ResponseData => ({
    ...ResponseApiError({ position: "RASTERS", reason, ...(message ? { message } : {}) }),
    statusCode,
})

const canEdit = (row: RasterRow, event: RequestEvent) => {
    const user = event.userInfo?.user
    return (!!user?.uid && row.created_user_uid === user.uid) || RASTER_ADMIN_ROLES.includes(user?.role ?? "guest")
}

const RastersService = () => {

    const findRow = async (params: RequestParams): Promise<RasterRow | null> => {
        const path = params.path ?? []
        if (path.length !== 1 || !IsUid(path[0])) { return null }
        return GetRasterRow(path[0])
    }

    /** GET /rasters - all / GET /rasters/:uid - one */
    const get_index: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            if ((params.path ?? []).length === 0) {
                const rows = await ListRasterRows()
                return ResponseJson(rows.map(r => ToRasterRecord(r, canEdit(r, event))))
            }
            const row = await findRow(params)
            return row ? ResponseJson(ToRasterRecord(row, canEdit(row, event))) : ResponseStatusCode(404)
        },
        { role: "user" },
    ]

    /** PUT /rasters/:uid - rename (PUT like PUT /tables/:uid for table metadata) */
    const put_index: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const row = await findRow(params)
            if (!row) { return ResponseStatusCode(404) }
            if (!canEdit(row, event)) { return rasterError("forbidden", 403) }
            const update = ParseRasterUpdate(params.data)
            if (!update) { return rasterError("invalid_request", 400) }
            if (!await RenameRaster(row.uid, update.name, event.userInfo?.user?.uid ?? null)) {
                return ResponseStatusCode(404)
            }
            const latest = await GetRasterRow(row.uid)
            return latest ? ResponseJson(ToRasterRecord(latest, true)) : ResponseStatusCode(404)
        },
        { role: "user" },
    ]

    /** DELETE /rasters/:uid - adds a deletion version to the records, then deletes the file (if deleting fails, cleanup deletes it) */
    const delete_index: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const row = await findRow(params)
            if (!row) { return ResponseStatusCode(404) }
            if (!canEdit(row, event)) { return rasterError("forbidden", 403) }
            if (!await DeleteRaster(row.uid, event.userInfo?.user?.uid ?? null)) {
                return ResponseStatusCode(404)
            }
            await GetRasterStorage().remove(row.uid).catch(e => console.warn("[Rasters]", "failed to remove the file", row.uid, e))
            return ResponseJson({ uid: row.uid })
        },
        { role: "user" },
    ]

    return {
        get_index,
        put_index,
        delete_index,
    }
}

export default RastersService
