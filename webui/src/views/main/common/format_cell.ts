import { useTableLocale } from "@_src/locales/helper"
import { type GeometryCellSummary, IsTruncatedCell } from "kazamap-shared/types/tables"

/**
 * Formats one row value as text (NULL; long values show only the head; a geometry summary { type, points } becomes "type, N points", with the same wording for points as the grid).
 * Used by map popups (table map, open map, import map) and row history
 */
export const useFormatCell = () => {
    const { grid: { cell: L } } = useTableLocale()
    return (value: unknown): string => {
        if (value === null || value === undefined) { return "NULL" }
        if (IsTruncatedCell(value)) { return `${value.__kazamap_truncated}…` }
        if (typeof value === "object") {
            const g = value as Partial<GeometryCellSummary>
            if (g.type && typeof g.points === "number") { return `${g.type} · ${g.points.toLocaleString()} ${L.points}` }
            return JSON.stringify(value)
        }
        return String(value)
    }
}
