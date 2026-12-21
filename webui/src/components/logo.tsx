import { Box } from "@mui/material"
import logoUrl from "../assets/kazamap-logo.svg"


/** The kazamap logo (wordmark), used for headings of setup, sign-in and the main header. Give the height; the width follows the aspect ratio. */
export const KazamapLogo = ({ height }: { height: number }) => (
    <Box component="img" src={logoUrl} alt="kazamap" sx={{ height, width: "auto", display: "inline-block", verticalAlign: "middle" }} />
)
