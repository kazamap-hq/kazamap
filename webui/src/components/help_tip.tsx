import { FormatText, useHelpLocale } from "@_src/locales/helper"
import * as Icon from "@_resources/icons"
import { Box, FormLabel, IconButton, InputAdornment, Link, Popover, Stack } from "@mui/material"
import { HELP_REFS, type HelpId } from "kazamap-shared/helpers/help_refs"
import { ParseGuideRef } from "kazamap-shared/helpers/guide_refs"
import { type ReactNode, useState } from "react"
import { GuideDialog } from "./guide"

// The "?" next to a setting. Only when pressed, a Popover shows a short explanation; for items that have a guide, "Details" opens GuideDialog at that section.
// The text is text (given by the caller; setup screens pass their existing text) or else help.texts.<id> in locales. The guide location is HELP_REFS in shared/helpers/help_refs.ts.
// Closing by a click outside or Esc returns focus to the "?" (the Popover default).

interface HelpTipProps {
    /** Guide location (HELP_REFS). Without text, help.texts.<id> is also looked up. */
    id: HelpId
    /** Item name put into aria-label. */
    label: string
    /** Contents of the bubble (use an array or a Fragment for several paragraphs; paragraphs get a small gap). */
    text?: ReactNode
}

/** The "?" button. */
export const HelpTip = ({ id, label, text }: HelpTipProps) => {
    const L = useHelpLocale()
    const [anchor, setAnchor] = useState<HTMLElement | null>(null)
    const [guideOpen, setGuideOpen] = useState(false)
    const ref = HELP_REFS[id] as (typeof HELP_REFS)[HelpId] | null
    const place = ref ? ParseGuideRef(ref) : null
    const body = text ?? (L.texts as Partial<Record<HelpId, string>>)[id]
    // Even inside a heading (AccordionSummary, FormControlLabel, etc.), stop clicks on the button and inside the bubble from triggering the heading (React events bubble to the parent even through a portal).
    return (
        <Box component="span" onClick={e => e.stopPropagation()} sx={{ display: "inline-flex" }}>
            <IconButton
                size="small"
                aria-label={FormatText(L.aria, { label })}
                aria-haspopup="dialog"
                aria-expanded={anchor ? true : undefined}
                onClick={e => setAnchor(e.currentTarget)}
                sx={{ p: 0.25, color: "text.secondary", verticalAlign: "middle" }}
            >
                <Icon.Help sx={{ fontSize: "1.1rem" }} />
            </IconButton>
            <Popover
                open={!!anchor}
                anchorEl={anchor}
                onClose={() => setAnchor(null)}
                anchorOrigin={{ vertical: "bottom", horizontal: "left" }}
                transformOrigin={{ vertical: "top", horizontal: "left" }}
                slotProps={{ paper: { role: "dialog", "aria-label": label, sx: { p: 1.5, maxWidth: "min(22rem, calc(100vw - 32px))" } } }}
            >
                <Box sx={{ typography: "body2", whiteSpace: "pre-line", display: "flex", flexDirection: "column", gap: 1 }}>{body}</Box>
                {place && (
                    <Box sx={{ mt: 1, textAlign: "right" }}>
                        <Link
                            component="button"
                            type="button"
                            variant="body2"
                            onClick={() => { setAnchor(null); setGuideOpen(true) }}
                        >
                            {L.more}
                        </Link>
                    </Box>
                )}
            </Popover>
            {guideOpen && place && <GuideDialog {...place} onClose={() => setGuideOpen(false)} />}
        </Box>
    )
}

/** A heading (FormLabel) with a "?" at its right. */
export const HelpLabel = ({ id, children, labelId, text }: { id: HelpId, children: string, labelId?: string, text?: ReactNode }): ReactNode => (
    <Stack direction="row" spacing={0.25} sx={{ alignItems: "center" }}>
        <FormLabel id={labelId}>{children}</FormLabel>
        <HelpTip id={id} label={children} text={text} />
    </Stack>
)

/** Any heading (Typography, etc.) with a "?" at its right. The heading component is passed as it is. */
export const WithHelp = ({ id, label, text, children }: HelpTipProps & { children: ReactNode }): ReactNode => (
    <Stack direction="row" spacing={0.25} sx={{ alignItems: "center", minWidth: 0 }}>
        {children}
        <HelpTip id={id} label={label} text={text} />
    </Stack>
)

/**
 * A "?" at the right end of an input (TextField); pass it to slotProps.input.endAdornment (instead of helperText).
 * For a select, pass select so that it does not overlap the arrow at the right end. It cannot go inside an accordion heading (a button; buttons would nest), so put it on a field in the contents.
 */
export const HelpAdornment = ({ select, ...props }: HelpTipProps & { select?: boolean }): ReactNode => (
    <InputAdornment position="end" sx={select ? { mr: 2 } : undefined}><HelpTip {...props} /></InputAdornment>
)
