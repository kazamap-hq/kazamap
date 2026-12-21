import UseApiManager from "@_manager/api"
import { FormatText, useImportLocale } from "@_src/locales/helper"
import { useQuery } from "@tanstack/react-query"
import _ from "ansuko"
import type { QueryColumn } from "kazamap-shared/types/queries"
import type { RowsBlock } from "kazamap-shared/types/tables"
import { useMemo } from "react"
import { GeocodeCoarseLevelLabels, GeocoderFor } from "kazamap-shared/ingest/geocode"
import { ImportIssueText } from "./plan"
import type { TableIssue } from "./steps"
import { useExternalDetail, type ImportState } from "./use_import_state"

// Functions that are not on the screen of step 3 (deciding the destination): line shape, table row count, issue text, jumping to an issue, sample of an existing table. Used by dest_view.tsx, detail_view.tsx and columns_compare.tsx

type ListGroup = ImportState["listGroups"][number]

/**
  * Line from the middle of the right edge of the file box to the middle of the left edge of the destination box (the d of an SVG path). A cubic Bezier whose control points are half the horizontal gap (at least 40px) away:
  * straight when the heights are equal, otherwise curved, and lines to the same destination meet at one point
 */
export const CurvePath = (x1: number, y1: number, x2: number, y2: number) => {
    const dx = Math.max(40, (x2 - x1) / 2)
    const r = (n: number) => Math.round(n * 10) / 10
    return `M ${r(x1)},${r(y1)} C ${r(x1 + dx)},${r(y1)} ${r(x2 - dx)},${r(y2)} ${r(x2)},${r(y2)}`
}

/** Row count of a table (counts from the preread of the checked files; files inside a zip may be unknown until opened; null if unknown) */
export const RowsOf = (s: ImportState, g: Pick<ListGroup, "rows">) => {
    const counts = g.rows.filter(x => x.row.checked).map(x => s.prereadFactsOf(x.row.input)?.rows ?? s.multiInputs?.inputs.find(i => i.name === x.row.input)?.featureCount ?? null)
    return counts.length && counts.every(n => n !== null) ? _.sum(counts as number[]) : null
}

/**
  * Jumps to an issue (a file issue goes to the file's detail, others to that tab of the table's detail; the detail scrolls to the field and blinks it).
  * The same for a file with a single input (the full-screen switch between import files and destination tables)
 */
export const FocusIssue = (s: ImportState, issue: TableIssue) => {
    if (issue.owner === "file" && issue.input) { s.selectFile(issue.input) }
    else { s.selectTable(issue.tableId, issue.tab) }
    s.focusIssue(issue)
}

/** Issue text (invalid is the text of the Plan validation) */
export const useIssueText = () => {
    const L = useImportLocale()
    const D = L.steps.detail
    return (s: ImportState, issue: TableIssue) => {
                // Geometry types use the translated name; others are column names (quoted, because a short column name such as "n" would get lost in the sentence)
        const names = ["shape_mixed", "geometry_type"].includes(issue.code)
            ? (issue.detail ?? []).map(n => (L.multi.shapes as Record<string, string>)[n] ?? n).join(L.steps.fix.list_join)
            : (issue.detail ?? []).map(n => D.column_quote.replace("{name}", n)).join(D.column_join)
        if (issue.code === "invalid" && issue.issue) { return ImportIssueText(L, issue.issue, s.form?.columns ?? []) }
        const g = s.dests.find(x => x.key === issue.tableId)
        return FormatText(D.issues[issue.code], {
            names,
            from: issue.detail?.[0] ?? "", to: issue.detail?.[1] ?? "",
                        // Address precision: number of samples, number resolved down to the municipality (including those not found), and the address column
            n: issue.detail?.[0] ?? "", m: issue.detail?.[1] ?? "", column: (issue.detail ?? []).slice(2).join(L.steps.fix.list_join),
            schema: g?.schema ?? "", table: g?.table ?? "", file: issue.file ?? "",
                        // Names of the coarse levels (prefectures and municipalities in Japan, states in the US)
            levels: GeocodeCoarseLevelLabels(GeocoderFor(g?.plan.kind === "table" ? (g.plan.geometry as { geocoder?: string } | undefined)?.geocoder : null), L.pack_text_locale).join(L.list_separator),
        })
    }
}

/** Only the first block of sample rows of an existing table */
const DEST_SAMPLE_ROWS = 50

/**
  * Sample rows of an existing table (destination): DEST_SAMPLE_ROWS rows from the first block and their columns (types from the table's columns; geometry columns are shown as a summary).
  * Used by the column comparison and by the "Existing table" tab under the detail. detailOn and rowsOn: whether to read columns and rows (not read while not being looked at)
 */
export const useDestSample = (s: ImportState, detailOn: boolean, rowsOn: boolean) => {
    const { GetFirst } = UseApiManager()
    const existing = s.target?.existing ?? null
    const uid = existing && (existing.imported || existing.external) ? existing.uid : null
    const detail = useExternalDetail(detailOn ? uid : null)
    const rows = useQuery({
        queryKey: ["imports", "target_rows", uid],
        queryFn: () => GetFirst<RowsBlock>(`tables/${encodeURIComponent(uid!)}/rows`, { block: 0 }).then(r => r ?? null),
        enabled: rowsOn && !!uid,
        staleTime: 60_000,
    })
    const columns = useMemo<QueryColumn[]>(() => (rows.data?.columns ?? []).map(name => ({
        name,
        type: detail?.columns?.find(c => c.name === name)?.type ?? "",
        type_oid: 0,
        kind: detail?.geom_columns?.some(g => g.name === name) ? "geometry" : "other",
    })), [rows.data, detail])
    return { uid, detail, columns, rows: rows.data?.data.slice(0, DEST_SAMPLE_ROWS) ?? [], loaded: !!rows.data, error: rows.isError }
}
