import { useSearchLocale } from "@_src/locales/helper"
import * as Icon from "@_resources/icons"
import { IconButton, InputAdornment, TextField } from "@mui/material"
import type { SxProps, Theme } from "@mui/material/styles"

// Search field to filter a list (M3 Search Bar: a borderless pill on a slightly lighter surface). Used in the data and layer lists.

const searchFieldSx: SxProps<Theme> = {
    flex: 1,
    minWidth: 200,
    "& .MuiOutlinedInput-root": { borderRadius: 999, bgcolor: "surface.high" },
    "& .MuiOutlinedInput-notchedOutline": { border: "none" },
    "& .Mui-focused .MuiOutlinedInput-notchedOutline": { border: 2, borderColor: "primary.main" },
}

/** Clear button at the right end of the search field. Not shown when empty (no space is kept, so the field width does not change). */
export const SearchClearAdornment = ({ value, onClear }: { value: string, onClear: () => void }) => {
    const L = useSearchLocale()
    if (!value) { return null }
    return (
        <InputAdornment position="end">
            <IconButton size="small" edge="end" aria-label={L.clear} title={L.clear} onClick={onClear}>
                <Icon.Close fontSize="small" />
            </IconButton>
        </InputAdornment>
    )
}

export const SearchField = ({ value, onChange, placeholder }: { value: string, onChange: (v: string) => void, placeholder: string }) => (
    <TextField
        size="small"
        placeholder={placeholder}
        value={value}
        onChange={e => onChange(e.target.value)}
        sx={searchFieldSx}
        slotProps={{
            input: {
                startAdornment: <InputAdornment position="start"><Icon.Search fontSize="small" /></InputAdornment>,
                endAdornment: <SearchClearAdornment value={value} onClear={() => onChange("")} />,
            },
        }}
    />
)
