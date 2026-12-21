import { Box } from "@mui/material"
import { Separator } from "react-resizable-panels"

/**
 * Separator between panes (drag to resize). Normally it looks like the 8px gap between panes; a line appears in the middle only on hover or while held (no dividing lines).
 * orientation is the direction of the Group (horizontal means panes sit side by side, so the separator is vertical).
 */
export const PaneSeparator = ({ orientation }: { orientation: "horizontal" | "vertical" }) => (
    <Box
        component={Separator}
        sx={{
            flexShrink: 0,
            position: "relative",
            ...(orientation === "horizontal" ? { width: "8px" } : { height: "8px" }),
            "&::after": {
                content: '""',
                position: "absolute",
                borderRadius: 999,
                bgcolor: "transparent",
                transition: "background-color .15s",
                ...(orientation === "horizontal"
                    ? { top: "25%", bottom: "25%", left: "3px", width: "2px" }
                    : { left: "25%", right: "25%", top: "3px", height: "2px" }),
            },
            "&[data-separator=hover]::after, &[data-separator=active]::after, &[data-separator=focus]::after": { bgcolor: "primary.main" },
        }}
    />
)
