import { Box } from "@mui/material"
import type { CSSProperties } from "@mui/material/styles"
import { useMemo, type ReactNode } from "react"

type Props = {
    sx?: CSSProperties,
    children: ReactNode
}

export const Page = ({sx:propsSx, children}:Props) => {

    const sx = useMemo(() => ({
        margin: 0,
        padding: 0,
        ...propsSx,        
    }), [propsSx])

    return (
        <Box sx={sx}>{children}</Box>
    )
}