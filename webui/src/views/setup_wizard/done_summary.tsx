import { useSetupLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import {
    Accordion,
    AccordionDetails,
    AccordionSummary,
    Alert,
    Box,
    Checkbox,
    FormControlLabel,
    IconButton,
    Stack,
    Tooltip,
    Typography,
} from "@mui/material"
import _ from "ansuko"
import { GENERATE_PASSWORD } from "kazamap-shared/setup/connection"
import type { AnyObject } from "kazamap-shared/types"
import { useState } from "react"
import { SETUP_SECTIONS } from "./sections"
import { GeneratedValuesOf, IsSectionChanged } from "./sections/draft"
import { IsSecretPath } from "./sections/secrets"
import type { SectionId, SetupDraft } from "./sections/types"
import { LabelSeparator } from "@_locales/punct"

// Body of the setup completion screen.
// - Values that must be noted down (e.g. generated passwords; they cannot be seen again once this screen is closed): shown with copy, plus an "I noted them" check that must be ticked to go on
// - Customized sections: collapsible panels showing the contents (secrets masked; the eye icon shows and copies them)

const styles = {
    row: {
        display: "flex",
        alignItems: "center",
        gap: "0.5rem",
        minWidth: 0,
    },
    // A long label (e.g. the Japanese "password of admin user ...") squeezes the value field to zero width, so the mask dots stacked vertically
    // and the copy button was hidden. The label shrinks down to 140px and wraps, and the value keeps the width of its mask dots.
    key: {
        flexShrink: 1,
        minWidth: 140,
        fontFamily: "monospace",
        fontSize: "0.8rem",
    },
    value: {
        flex: 1,
        minWidth: "4rem",
        fontFamily: "monospace",
        fontSize: "0.8rem",
        wordBreak: "break-all",
    },
} satisfies StyleSet

/** A value the user must note down (auto-generated ones; the password of the bundled DB made by the server is added here too) */
export interface KeepValue {
    label: string
    value: string
}

/** Listed per leaf (an array is one value) */
const flatten = (value: unknown, prefix: string, out: [string, unknown][]) => {
    if (_.isPlainObject(value) && !_.isEmpty(value)) {
        for (const [k, v] of Object.entries(value as AnyObject)) { flatten(v, prefix ? `${prefix}.${k}` : k, out) }
    } else if (prefix) {
        out.push([prefix, value])
    }
    return out
}

const format = (value: unknown) => typeof value === "string" ? value : JSON.stringify(value)

/** One row (secrets are masked; shows and copies). Also used by the completion of the switch from simple to strict mode */
export const ValueRow = ({ label, value, secret }: { label: string, value: unknown, secret: boolean }) => {
    const { progress: { password: L }, review: RL } = useSetupLocale()
    const [visible, setVisible] = useState(!secret)
    const [copied, setCopied] = useState(false)
    const text = format(value)

    const onCopy = async () => {
        try {
            await navigator.clipboard.writeText(text)
            setCopied(true)
        } catch {
            // The clipboard is not available (e.g. an insecure connection). Show the value so the user can note it by hand
            setVisible(true)
        }
    }

    return (
        <Box style={styles.row}>
            <Typography style={styles.key} color="text.secondary">{label}</Typography>
            <Typography style={styles.value}>{visible ? text : RL.masked}</Typography>
            {secret && (
                <Tooltip title={visible ? L.hide : L.show}>
                    <IconButton size="small" onClick={() => setVisible(v => !v)} aria-label={visible ? L.hide : L.show}>
                        {visible ? <Icon.Hidden fontSize="small" /> : <Icon.Show fontSize="small" />}
                    </IconButton>
                </Tooltip>
            )}
            <Tooltip title={copied ? L.copied : L.copy} onClose={() => setCopied(false)}>
                <IconButton size="small" onClick={onCopy} aria-label={L.copy}>
                    <Icon.Copy fontSize="small" />
                </IconButton>
            </Tooltip>
        </Box>
    )
}

interface Props {
    draft: SetupDraft
    /** Values to note down that are not in the draft (the password of the bundled DB made by the server) */
    extraKeepValues?: KeepValue[]
    confirmed: boolean
    onConfirmedChange: (confirmed: boolean) => void
}

/** Whether there are values to note down (whether the Next button of the completion screen is held back) */
export const HasKeepValues = (draft: SetupDraft | undefined, extra?: KeepValue[]) =>
    !!extra?.length || (!!draft && GeneratedValuesOf(draft).length > 0)

const SetupDoneSummary = ({ draft, extraKeepValues, confirmed, onConfirmedChange }: Props) => {

    const LSetup = useSetupLocale()
    const { progress: { summary: L }, sections: SL } = LSetup

    const sectionLabel = (s: SectionId) => SL[s].title
    /**
     * Name of a value to note down: the prepared name (keep_labels, e.g. the DB password of "kz_app") if there is one, else "section: path".
     * {user} is the user at the same level (for db password, the user of db; for tile_server db.password, db.user)
     */
    const keepLabel = (s: SectionId, path: string) => {
        const template = (L.keep_labels as AnyObject<string>)[`${s}.${path}`]
        if (!template) { return `${sectionLabel(s)}${LabelSeparator()}${path}` }
        const userPath = path.includes(".") ? `${path.slice(0, path.lastIndexOf("."))}.user` : "user"
        return template.replace("{user}", String(_.get(draft.values[s], userPath) ?? ""))
    }
    const keep: KeepValue[] = [
        ...(extraKeepValues ?? []),
        ...GeneratedValuesOf(draft).map(g => ({ label: keepLabel(g.section, g.path), value: g.value })),
    ]
    const changed = SETUP_SECTIONS.filter(d => d.modes.includes("setup") && IsSectionChanged(draft, d.id))

    return (
        <Stack spacing={2}>
            {keep.length > 0 && (
                <Alert severity="warning" sx={{ "& .MuiAlert-message": { width: "100%", minWidth: 0 } }}>
                    <Typography variant="body2" sx={{ fontWeight: 700, mb: 1 }}>{L.keep_title}</Typography>
                    <Typography variant="body2" sx={{ mb: 1 }}>{L.keep_description}</Typography>
                    <Stack spacing={0.5}>
                        {keep.map(k => <ValueRow key={k.label} label={k.label} value={k.value} secret />)}
                    </Stack>
                    <FormControlLabel
                        sx={{ mt: 1 }}
                        control={<Checkbox checked={confirmed} onChange={(_e, v) => onConfirmedChange(v)} />}
                        label={<Typography variant="body2" sx={{ fontWeight: 700 }}>{L.keep_confirm}</Typography>}
                    />
                </Alert>
            )}

            {changed.length > 0 && (
                <Box>
                    <Typography variant="subtitle2" sx={{ fontWeight: 700, mb: 1 }}>{L.changed_title}</Typography>
                    {changed.map(d => {
                        const secrets = d.secrets ?? []
                        const rows = flatten(draft.values[d.id], "", [])
                        return (
                            <Accordion key={d.id} variant="outlined" disableGutters>
                                <AccordionSummary expandIcon={<Icon.Expand />}>
                                    <Box style={styles.row}>
                                        <d.icon fontSize="small" color="action" />
                                        <Typography variant="body2" sx={{ fontWeight: 700 }}>{sectionLabel(d.id)}</Typography>
                                        <Typography variant="caption" color="text.secondary" noWrap>{d.summary(draft.values[d.id], LSetup)}</Typography>
                                    </Box>
                                </AccordionSummary>
                                <AccordionDetails>
                                    <Stack spacing={0.5}>
                                        {rows.map(([path, value]) => value === GENERATE_PASSWORD
                                            // Value made by the API at run time (the bundled DB's admin user password). The value is shown in the values to note down above
                                            ? <ValueRow key={path} label={path} value={LSetup.review.generate_password} secret={false} />
                                            : (
                                                <ValueRow
                                                    key={path}
                                                    label={path}
                                                    value={value}
                                                    secret={IsSecretPath(secrets, path)}
                                                />
                                            ))}
                                    </Stack>
                                    {secrets.length > 0 && <Typography variant="caption" color="text.secondary">{L.not_shown_again}</Typography>}
                                </AccordionDetails>
                            </Accordion>
                        )
                    })}
                </Box>
            )}
        </Stack>
    )
}

export default SetupDoneSummary
