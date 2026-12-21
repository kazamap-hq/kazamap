import { MenuItem, TextField } from "@mui/material"
import type { QueryColumn } from "kazamap-shared/types/queries"
import { geometryColumns } from "./state"

/**
 * Picks the geometry column of a query result. Placed on the map (table view map, open map).
 * Shown only with two or more geometry columns.
 */
export const QueryGeomSelect = ({ columns, value, onChange, label }: {
    columns: QueryColumn[]
    value: number | null
    onChange: (index: number) => void
    label: string
}) => {
    const geoms = geometryColumns(columns)
    if (geoms.length < 2) { return null }
    return (
        <TextField
            select
            size="small"
            value={value ?? ""}
            onChange={e => onChange(Number(e.target.value))}
            sx={{ bgcolor: "background.paper", borderRadius: 1, minWidth: 160, "& .MuiInputBase-input": { py: 0.5, fontSize: "0.8125rem" } }}
            slotProps={{ htmlInput: { "aria-label": label } }}
        >
            {geoms.map(i => <MenuItem key={i} value={i} dense>{`${columns[i].name} (${columns[i].type})`}</MenuItem>)}
        </TextField>
    )
}
