import { createContext } from "react"

/**
 * Entry to tell main/index.tsx the width at which the row of top buttons fits without wrapping, as the minimum width of the left pane.
 * Label lengths differ by language, so it is measured from the actual button widths, not a fixed number (language packs do not carry widths).
 */
export const PaneMinWidthContext = createContext<(px: number) => void>(() => {})
