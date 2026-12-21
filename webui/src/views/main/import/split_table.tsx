import UseApiManager from "@_manager/api"
import { FormatText, useImportLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import { Alert, Box, Button, Checkbox, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, MenuItem, Stack, TextField, Typography } from "@mui/material"
import { useQuery } from "@tanstack/react-query"
import { useNavigate } from "@tanstack/react-router"
import type { AxiosError } from "axios"
import {
    IMPORT_SPLIT_VERTICES_DEFAULT, IMPORT_SPLIT_VERTICES_MAX, IMPORT_SPLIT_VERTICES_MIN, type ImportPlanInput, type ImportTargets, IsImportSystemSource, ParseImportPlan,
} from "kazamap-shared/types/import"
import { WorldMeshCountInBBox, type WorldMeshLevel } from "kazamap-shared/plugin/global/world_mesh"
import type { TableDetail, TableListItem } from "kazamap-shared/types/tables"
import { useMemo, useState } from "react"
import { ImportErrorText, ParseSrid, SridLabel } from "./plan"
import { MeshLevelSelect } from "./settings"
import { useImportSubmit } from "./upload"
import { tableLayerQuery } from "../table/layer_query"

// Splits an existing table by world grid square to create a new table (from the Info tab; the source table is not changed).
// What is sent is an import Plan (kind: "split", source.type: "table"). It reads only the rows and columns visible to the effective role (the API and PG decide in the end).
// After sending, it moves to the import result screen (/import/:id)

const styles = {
    columns: {
        display: "flex",
        flexWrap: "wrap",
        columnGap: "0.75rem",
        maxHeight: "10rem",
        overflow: "auto",
    },
} satisfies StyleSet

/** Warns when the estimated number of squares exceeds this (same as "Make data" for rasters) */
const SPLIT_ROWS_WARN = 1_000_000

/** Default of the new table name (source name + _mesh) */
const defaultTableName = (detail: TableDetail) => `${detail.table_name}_mesh`

const SplitTableBody = ({ detail, onClose }: { detail: TableDetail; onClose: () => void }) => {
    const L = useImportLocale()
    const LS = L.split_table
    const LR = L.raster
    const LD = L.steps.detail
    const { GetFirst, GetRows, PostFirst } = UseApiManager()
    const navigate = useNavigate()
    const submitImport = useImportSubmit()

    const targets = useQuery({ queryKey: ["imports", "targets"], queryFn: () => GetFirst<ImportTargets>("imports/targets").then(r => r ?? null) })
    const tables = useQuery({ queryKey: ["tables"], queryFn: () => GetRows<TableListItem>("tables") })

    const geomColumns = useMemo(() => detail.geom_columns ?? [], [detail.geom_columns])
    const geomNames = useMemo(() => new Set(geomColumns.map(g => g.name)), [geomColumns])
        // Columns that can be copied: excluding kz_ management columns and geometry columns (geometry / geography). Unreadable columns cannot be chosen
    const columns = useMemo(() => (detail.columns ?? [])
        .filter(c => !geomNames.has(c.name) && !IsImportSystemSource(c.name) && !/^geography\b/.test(c.type))
        .map(c => ({ name: c.name, readable: detail.column_privileges?.find(p => p.name === c.name)?.select ?? detail.privileges?.select ?? false })),
    [detail.columns, detail.column_privileges, detail.privileges, geomNames])
    const pk = detail.primary_kind === "primary_key" && detail.primary_columns?.length === 1 ? detail.primary_columns[0] : null

    const [geometryColumn, setGeometryColumn] = useState(geomColumns[0]?.name ?? "")
        // For a column whose type has no SRID (also one the scan decided from a row), the user chooses the SRID. If an SRID was read, it is the initial value
    const geom = geomColumns.find(g => g.name === geometryColumn) ?? null
    const needsSrid = !!geom && (!(geom.srid > 0) || geom.srid_sampled)
    const sampledSrid = (name: string) => (g => g?.srid_sampled && g.srid > 0 ? String(g.srid) : "")(geomColumns.find(g => g.name === name))
    const [sridText, setSridText] = useState(() => sampledSrid(geomColumns[0]?.name ?? ""))
    const srid = needsSrid ? ParseSrid(sridText) : null
    const [picked, setPicked] = useState(() => new Set(columns.filter(c => c.readable).map(c => c.name)))
    const [schema, setSchema] = useState("")
    const [table, setTable] = useState(defaultTableName(detail))
    const [ifExists, setIfExists] = useState<"error" | "replace">("error")
    const [level, setLevel] = useState(3)
    const [maxVertices, setMaxVertices] = useState(IMPORT_SPLIT_VERTICES_DEFAULT)
    const [codeColumn, setCodeColumn] = useState("world_mesh")
    const [partColumn, setPartColumn] = useState("src_no")
    const [sending, setSending] = useState(false)
    const [error, setError] = useState<string | null>(null)

        // Default schema: the source table's schema if it can be created in, otherwise the import default
    const schemas = targets.data?.schemas ?? []
    const shownSchema = schema || (schemas.includes(detail.table_schema) ? detail.table_schema
        : targets.data && schemas.includes(targets.data.default_schema) ? targets.data.default_schema : schemas[0] ?? targets.data?.default_schema ?? "")
        // The source table itself cannot be the destination (same as CheckSplitTarget of the API)
    const isSource = shownSchema === detail.table_schema && table.trim() === detail.table_name
        // A table of the same name: if it was made by splitting from the same source table (properties.split.table.uid), replacing can be chosen. Otherwise it cannot be sent until the name is changed
    const existing = tables.data?.find(x => x.table_schema === shownSchema && x.table_name === table.trim()) ?? null
    const splitFrom = (existing?.properties?.split as { table?: { uid?: string } } | undefined)?.table?.uid
    const replaceable = !isSource && existing?.type === "kazamap" && splitFrom === detail.uid
    const tableExists = isSource || (!!existing && !(replaceable && ifExists === "replace"))

        // A column with the same name as the mesh code or source row column cannot be copied (when splitting an already split table again)
    const clashes = (name: string) => name === codeColumn.trim() || name === partColumn.trim()
        // If all readable columns are chosen, columns is omitted (the API copies the readable columns)
    const readable = columns.filter(c => c.readable)
    const sendable = readable.filter(c => !clashes(c.name))
    const allPicked = sendable.every(c => picked.has(c.name))
    const planInput: ImportPlanInput = {
        version: 1,
        kind: "split",
        source: {
            type: "table", uid: detail.uid, geometry_column: geometryColumn,
            ...(allPicked && sendable.length === readable.length ? {} : { columns: sendable.filter(c => picked.has(c.name)).map(c => c.name) }),
            ...(srid ? { srid } : {}),
        },
        target: { schema: shownSchema, table: table.trim(), if_exists: replaceable ? ifExists : "error" },
        split: { level, max_vertices: maxVertices, code_column: codeColumn, part_column: partColumn },
    }
    const parsed = ParseImportPlan(planInput)
    const planIssue = (path: string) => {
        const i = parsed.ok ? null : parsed.issues.find(x => x.path.join(".") === path)
        return i ? (i.reason && Object.hasOwn(L.issues, i.reason) ? L.issues[i.reason as keyof typeof L.issues] : L.issues.generic) : undefined
    }
    const canSubmit = parsed.ok && !!geometryColumn && !tableExists && !sending && !(needsSrid && !srid)

        // Estimated number of rows: the number of squares covered by the table's extent (the on-the-fly layer's extent, 4326). Uses the same query as the map of the table view
    const [pollFrom] = useState(() => new Map<string, number>())
    const layer = useQuery({
        ...tableLayerQuery(PostFirst, detail.uid, geometryColumn || null, null, pollFrom),
        enabled: !!geometryColumn,
    })
    const extent = layer.data?.extent ?? null
        // An extent that crosses the antimeridian is the union of two boxes (the east-end box and the west-end box do not overlap)
    const cells = extent ? extent.reduce((sum, b) => sum + WorldMeshCountInBBox(b, level as WorldMeshLevel), 0) : null

    const submit = async () => {
        if (!parsed.ok) { return }
        setSending(true)
        setError(null)
        try {
            const id = await submitImport(parsed.plan, null)
            onClose()
            void navigate({ to: "/import/$id", params: { id } })
        } catch (e) {
            const data = (e as AxiosError<{ reason?: string, message?: string }>)?.response?.data
            setError(LS.failed.replace("{reason}", data?.reason ? ImportErrorText(L, data.reason) : data?.message ?? String((e as Error)?.message ?? e)))
            setSending(false)
        }
    }

    const toggle = (name: string, on: boolean) => setPicked(prev => {
        const next = new Set(prev)
        if (on) { next.add(name) } else { next.delete(name) }
        return next
    })

    return (
        <>
            <DialogTitle sx={{ fontSize: "1rem" }}>{LS.title.replace("{table}", `${detail.table_schema}.${detail.table_name}`)}</DialogTitle>
            <DialogContent>
                <Stack spacing={1.5} sx={{ pt: 0.5 }}>
                    <Typography variant="body2" sx={{ color: "text.secondary" }}>{LS.hint}</Typography>
                    <Typography variant="caption" sx={{ color: "text.secondary" }}>{LS.read_note}</Typography>
                    {!geomColumns.length && <Alert severity="error" sx={{ py: 0 }}>{LS.no_geometry}</Alert>}
                    {geomColumns.length > 1 && (
                        <TextField select size="small" label={LS.geometry_column} value={geometryColumn} onChange={e => { setGeometryColumn(e.target.value); setSridText(sampledSrid(e.target.value)) }}>
                            {geomColumns.map(g => <MenuItem key={g.name} value={g.name}>{FormatText(LS.geom_option, { name: g.name, type: g.geom_type, srid: g.srid || "?" })}</MenuItem>)}
                        </TextField>
                    )}
                    {needsSrid && (
                        <TextField
                            size="small"
                            label={LS.srid}
                            value={sridText}
                            onChange={e => setSridText(e.target.value)}
                            error={!srid}
                            helperText={srid ? SridLabel(L, srid) : LS.srid_hint}
                            slotProps={{ htmlInput: { inputMode: "numeric" } }}
                        />
                    )}
                    {detail.reltuples !== null && detail.reltuples >= 0 && (
                        <Typography variant="caption" sx={{ color: "text.secondary" }}>{LS.source_rows.replace("{n}", Math.round(detail.reltuples).toLocaleString())}</Typography>
                    )}

                    {columns.length > 0 && (
                        <Box>
                            <Stack direction="row" sx={{ alignItems: "center", gap: 1 }}>
                                <Typography variant="caption" sx={{ color: "text.secondary", flex: 1 }}>{LS.columns}</Typography>
                                <FormControlLabel
                                    control={<Checkbox size="small" checked={allPicked} indeterminate={!allPicked && picked.size > 0}
                                        onChange={e => setPicked(new Set(e.target.checked ? sendable.map(c => c.name) : []))} />}
                                    label={<Typography variant="caption">{LS.columns_all}</Typography>}
                                />
                            </Stack>
                            <Box style={styles.columns}>
                                {columns.map(c => (
                                    <FormControlLabel
                                        key={c.name}
                                        disabled={!c.readable || clashes(c.name)}
                                        title={!c.readable ? LS.column_unreadable : clashes(c.name) ? LS.column_clash : undefined}
                                        control={<Checkbox size="small" checked={c.readable && !clashes(c.name) && picked.has(c.name)} onChange={e => toggle(c.name, e.target.checked)} />}
                                        label={<Typography variant="body2" sx={{ fontFamily: "monospace" }}>{c.name}</Typography>}
                                    />
                                ))}
                            </Box>
                            <Typography variant="caption" component="div" sx={{ color: "text.secondary" }}>{LS.columns_hint}</Typography>
                        </Box>
                    )}

                    {targets.data && !schemas.length && <Alert severity="error" sx={{ py: 0 }}>{L.no_target}</Alert>}
                    <Stack direction="row" sx={{ gap: 1 }}>
                        <TextField select size="small" label={LS.schema} value={shownSchema} onChange={e => setSchema(e.target.value)} sx={{ flex: 1, minWidth: 0 }}>
                            {schemas.map(x => <MenuItem key={x} value={x}>{x}</MenuItem>)}
                        </TextField>
                        <TextField
                            size="small"
                            label={LS.table}
                            value={table}
                            onChange={e => setTable(e.target.value)}
                            error={isSource || (!!existing && !replaceable) || !!planIssue("target.table")}
                            helperText={isSource ? LS.same_as_source : existing && !replaceable ? LS.table_exists : planIssue("target.table")}
                            sx={{ flex: 2, minWidth: 0 }}
                            slotProps={{ htmlInput: { style: { fontFamily: "monospace" } }, formHelperText: { sx: { whiteSpace: "pre-line" } } }}
                        />
                    </Stack>
                    {replaceable && (
                        <Box>
                            <TextField select size="small" fullWidth label={LR.table_exists_kazamap} value={ifExists} onChange={e => setIfExists(e.target.value as "error" | "replace")}>
                                {(["error", "replace"] as const).map(v => <MenuItem key={v} value={v}>{L.sync.if_exists[v]}</MenuItem>)}
                            </TextField>
                            <Typography variant="caption" component="div" sx={{ color: "text.secondary", mt: 0.5, whiteSpace: "pre-line" }}>
                                {ifExists === "replace" ? L.sync.if_exists_hints.plain_replace : LR.exists_choose}
                            </Typography>
                        </Box>
                    )}

                    <MeshLevelSelect value={level} onChange={setLevel} />
                    {cells !== null && (
                        <Alert severity={cells > SPLIT_ROWS_WARN ? "warning" : "info"} sx={{ py: 0 }}>
                            {FormatText(cells > SPLIT_ROWS_WARN ? LS.estimate_large : LS.estimate, { n: cells })}
                        </Alert>
                    )}
                    <TextField
                        size="small"
                        type="number"
                        label={LD.split_max_vertices}
                        value={String(maxVertices)}
                        onChange={e => setMaxVertices(Number(e.target.value))}
                        error={!!planIssue("split.max_vertices")}
                        helperText={planIssue("split.max_vertices") ?? LD.split_max_vertices_hint}
                        slotProps={{ htmlInput: { min: IMPORT_SPLIT_VERTICES_MIN, max: IMPORT_SPLIT_VERTICES_MAX } }}
                    />
                    <TextField
                        size="small"
                        label={LD.split_code_column}
                        value={codeColumn}
                        onChange={e => setCodeColumn(e.target.value)}
                        error={!!planIssue("split.code_column")}
                        helperText={planIssue("split.code_column")}
                        slotProps={{ htmlInput: { style: { fontFamily: "monospace" } } }}
                    />
                    <TextField
                        size="small"
                        label={LS.part_column}
                        value={partColumn}
                        onChange={e => setPartColumn(e.target.value)}
                        error={!!planIssue("split.part_column")}
                        helperText={planIssue("split.part_column") ?? (pk ? LS.part_hint_pk.replace("{column}", pk) : LS.part_hint_row)}
                        slotProps={{ htmlInput: { style: { fontFamily: "monospace" } } }}
                    />
                    {error && <Alert severity="error" sx={{ py: 0, whiteSpace: "pre-line" }}>{error}</Alert>}
                </Stack>
            </DialogContent>
            <DialogActions>
                <Button onClick={onClose}>{LS.cancel}</Button>
                <Button variant="contained" disabled={!canSubmit} onClick={() => void submit()}>{sending ? LS.submitting : LS.submit}</Button>
            </DialogActions>
        </>
    )
}

export const SplitTableDialog = ({ detail, open, onClose }: { detail: TableDetail; open: boolean; onClose: () => void }) => (
    <Dialog open={open} onClose={onClose} maxWidth="sm" fullWidth>
        {open && <SplitTableBody detail={detail} onClose={onClose} />}
    </Dialog>
)
