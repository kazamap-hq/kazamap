import { First, NormalizeSearchPath } from "kazamap-shared/helpers/db"
import type { DataExportSource } from "kazamap-shared/types/data_export"
import type { RowsFilter, RowsSortDir } from "kazamap-shared/types/tables"
import { OwnerLayerRole } from "@src/manager/layer_owner_role"
import { DataExportFailure } from "./error"

// Resolves the source of a data export (table, query or layer) into what to read and the role to read it with. Shared by the intake
// (POST /exports) and the worker.
//
// SECURITY (whose role reads the data):
// - Tables and query results are read with the role of the user who started the export (exports.pg_role).
// - A layer can only be exported by its owner or an admin (same as loadRow in service/layers.ts). It is read like tiles: with the owner's
//   role recorded on the layer (OwnerLayerRole), so the export matches what is visible on the map. role_required if the owner is gone,
//   the recorded role was removed from the owner, or the role does not exist in PG (tiles are not served either).
// - An API key request works only when the role recorded on the layer equals the key's role (use_role), so a key narrowed to a smaller
//   role cannot export the scope of a wider one.

/** What to read (a table). geometryColumn is the layer's geometry column (takes precedence over options.geometry_column). */
export interface ResolvedTableSource {
    kind: "table"
    tableUid: string
    filter?: RowsFilter[]
    sort?: string | null
    dir?: RowsSortDir
    columns?: string[]
    geometryColumn: string | null
}

/** What to read (a query). searchPath has been through NormalizeSearchPath. */
export interface ResolvedQuerySource {
    kind: "query"
    sql: string
    searchPath: string[] | null
    geometryColumn: string | null
}

export type ResolvedExportSource = (ResolvedTableSource | ResolvedQuerySource) & {
    /** Role to read with (strict mode: a login connection of that role; simple mode: SET LOCAL ROLE). */
    pgRole: string | null
    /** Layer name (file name and the original name in the records). null for tables and queries. */
    layerName: string | null
    layerUid: string | null
}

interface LayerSourceRow {
    name: string
    source_kind: "table" | "query"
    created_user_uid: string | null
    table_uid: string | null
    query: string | null
    search_path: string[] | null
    pg_role: string | null
    geom_column: { geom_column?: string } | null
    filter: RowsFilter[] | null
}

const LAYER_SQL = `
SELECT l.name, l.source_kind, l.created_user_uid, l.table_uid, l.query, l.search_path, l.pg_role, l.geom_column, l.properties -> 'filter' AS filter
FROM $T{map_layers_live} l
WHERE l.uid = $1 AND ($2::text IS NULL OR l.created_user_uid = $2)`

/** The user who started the export (requester). pgRole is their effective role (recorded at POST time). */
export interface ExportRequester {
    uid: string
    isAdmin: boolean
    pgRole: string | null
    /** Whether this is an API key request (pgRole is the key's role). */
    apiKey: boolean
    /**
     * A regular user who has not chosen their own role (the simple-mode part of RoleMissingFor). Tables and query results are read with the
     * user's own role, so this is role_required; the worker only sees the recorded role (null), so it must be stopped here. Layers are read
     * with the owner's role, so this does not matter for them.
     */
    roleUnchosen?: boolean
}

/** Export source -> what to read and the role to read it with. layer_not_found for a layer the user cannot see; role_required if the owner's role cannot be used. */
export const ResolveExportSource = async (source: DataExportSource, requester: ExportRequester): Promise<ResolvedExportSource> => {
    if (requester.roleUnchosen && (source.kind === "table" || source.kind === "query")) { throw new DataExportFailure("role_required") }
    if (source.kind === "table") {
        return {
            kind: "table", tableUid: source.table_uid, filter: source.filter, sort: source.sort, dir: source.dir, columns: source.columns, geometryColumn: null,
            pgRole: requester.pgRole, layerName: null, layerUid: null,
        }
    }
    if (source.kind === "query") {
        const searchPath = NormalizeSearchPath(source.search_path)
        if (searchPath === undefined) { throw new DataExportFailure("invalid_request", "source.search_path") }
        return { kind: "query", sql: source.sql, searchPath, geometryColumn: null, pgRole: requester.pgRole, layerName: null, layerUid: null }
    }
    const row = await First<LayerSourceRow>(LAYER_SQL, [source.layer_uid, requester.isAdmin ? null : requester.uid])
    if (!row) { throw new DataExportFailure("layer_not_found") }
    const owner = row.created_user_uid?.trim()
    const role = owner ? await OwnerLayerRole(owner, row.pg_role) : undefined
    if (!role) { throw new DataExportFailure("role_required") }
    if (requester.apiKey && role.pgRole !== requester.pgRole) { throw new DataExportFailure("role_required", "layer_role") }
    const geometryColumn = row.geom_column?.geom_column || null
    const common = { pgRole: role.pgRole, layerName: row.name, layerUid: source.layer_uid }
    if (row.source_kind === "table") {
        if (!row.table_uid) { throw new DataExportFailure("layer_not_found") }
        return { kind: "table", tableUid: row.table_uid.trim(), filter: row.filter ?? undefined, geometryColumn, ...common }
    }
    const searchPath = NormalizeSearchPath(row.search_path)
    return { kind: "query", sql: row.query ?? "", searchPath: searchPath ?? null, geometryColumn, ...common }
}
