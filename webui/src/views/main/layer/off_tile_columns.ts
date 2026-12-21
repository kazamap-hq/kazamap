import { type KazaLayer, StyleColumnsOf, ToMaplibreLayers } from "kazamap-shared/style"

/**
 * Columns the style uses that do not go in tiles (in name order). [] (no notice) for all columns, undecidable columns (["get", expression] etc.) and styles that cannot be converted
 */
export const OffTileStyleColumns = (style: readonly KazaLayer[], sourceLayer: string, tileColumns: readonly string[] | null): string[] => {
    if (!tileColumns) { return [] }
    try {
        return (StyleColumnsOf(ToMaplibreLayers(style, { sourceId: "", sourceLayer })) ?? []).filter(c => !tileColumns.includes(c))
    } catch {
        return []
    }
}
