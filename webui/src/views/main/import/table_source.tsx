import { useImportLocale } from "@_src/locales/helper"
import * as Icon from "@_resources/icons"
import { Alert, Box, Button, Link, Stack, Typography } from "@mui/material"
import { LICENSE_ATTENTION_CLASSES, ScenarioTitle } from "kazamap-shared/ingest/scenarios"
import { MasterOf, Scenarios } from "kazamap-shared/plugin/registry"
import type { ImportCodeJoinMaster, ImportSourceMeta } from "kazamap-shared/types/import"
import { useState } from "react"
import { CopyText } from "../api_keys"
import { PackText, ValueLicenseLine } from "./plan"
import { Linked } from "./reference"
import { useScopeData } from "./scope_data"

// "Attribution and license" in the Info tab: shows properties.source of a table imported from an open data scenario.
// The text is from the time of import (display name and publisher are in the language of that time). If this build has the same scenario, the display name and publisher
// are shown in the scenario's current text in the screen's language (otherwise the remaining text as is). What to observe when using the data (notices) is not kept in properties,
// so it too is shown from the scenario's current text (not shown if the pack was removed or the scenario no longer exists). Version, license and attribution are the remaining text as is.
// The per-range license value is kept in properties as a code only ("31"), so if the scenario's current range has the same value, its display name is shown

export const TableSourceSection = ({ source, formatDate }: { source: ImportSourceMeta, formatDate: (v: string | null | undefined) => string }) => {
    const L = useImportLocale()
    const LR = L.reference
    const LT = L.table_source
        // The range of the data file list (countries of geoBoundaries, COD-AB, etc.) gets the display names of values from the API
    const scenario = useScopeData(Scenarios().find(p => p.id === source.scenario))
    const notices = scenario?.notices ?? []
    const valueLabel = (value: string) => {
        const label = scenario?.acquire?.scopes?.flatMap(s => s.values ?? []).find(v => v.value === value && v.license)?.label
        return label ? PackText(L, label) : value
    }
    const warning = (LR.license_warnings as Partial<Record<ImportSourceMeta["license_class"], string>>)[source.license_class]
    return (
        <Stack spacing={0.75}>
            <Typography variant="body2">{scenario ? ScenarioTitle(scenario, L.pack_text_locale) : source.title}</Typography>
            <Typography variant="caption" component="div" sx={{ color: "text.secondary" }}>
                {(scenario && PackText(L, scenario.publisher)) || source.publisher} · {LR.version.replace("{version}", source.version)} · {LT.imported_at.replace("{at}", formatDate(source.imported_at))}
            </Typography>
            <Typography variant="body2" sx={{ wordBreak: "break-all" }}>
                {LR.license_class.replace("{class}", LR.license_classes[source.license_class])} · <Linked text={LR.license.replace("{license}", () => source.license)} />
            </Typography>
            {LICENSE_ATTENTION_CLASSES.includes(source.license_class) && warning && <Alert severity="warning" sx={{ py: 0, whiteSpace: "pre-line" }}>{warning} {LR.license_note}</Alert>}
            <AttributionBlock text={source.attribution} hint />
            {source.licenses && source.licenses.length > 0 && (
                <Box>
                    <Typography variant="caption" component="div" sx={{ color: "text.secondary" }}>{LT.by_value}</Typography>
                    {source.licenses.map((l, i) => (
                        <Typography key={i} variant="caption" component="div" sx={{ pl: 1, wordBreak: "break-all" }}>
                            {ValueLicenseLine(LR, l.values.map(valueLabel), l.license_class, l.license, l.attribution)}
                        </Typography>
                    ))}
                </Box>
            )}
            {/^https?:\/\//.test(source.homepage) && (
                <Link href={source.homepage} target="_blank" rel="noopener noreferrer" variant="body2" sx={{ display: "inline-flex", alignItems: "center", gap: 0.5, alignSelf: "flex-start" }}>
                    {LT.homepage}<Icon.OpenExternal sx={{ fontSize: 14 }} />
                </Link>
            )}
            {notices.length > 0 && (
                <Alert severity="info" sx={{ py: 0 }}>
                    <Typography variant="caption" component="div" sx={{ fontWeight: "bold" }}>{LR.guide.notices}</Typography>
                    <Box component="ul" sx={{ m: 0, pl: 3 }}>
                        {notices.map((t, i) => <Typography key={i} component="li" variant="body2"><Linked text={PackText(L, t)} /></Typography>)}
                    </Box>
                </Alert>
            )}
        </Stack>
    )
}

/** Attribution text and copy button (same layout as TableSourceSection) */
const AttributionBlock = ({ text, hint }: { text: string, hint: boolean }) => {
    const LT = useImportLocale().table_source
    const [copied, setCopied] = useState(false)
    return (
        <Box>
            <Typography variant="caption" component="div" sx={{ color: "text.secondary" }}>{LT.attribution}</Typography>
            <Stack direction="row" spacing={1} sx={{ alignItems: "flex-start" }}>
                <Typography variant="body2" sx={{ flex: 1, wordBreak: "break-all" }}>{text}</Typography>
                <Button size="small" startIcon={<Icon.Copy />} onClick={() => void CopyText(text).then(ok => setCopied(ok))} sx={{ flexShrink: 0 }}>
                    {copied ? LT.copied : LT.copy}
                </Button>
            </Stack>
            {hint && <Typography variant="caption" component="div" sx={{ color: "text.secondary" }}>{LT.attribution_hint}</Typography>}
        </Box>
    )
}

/**
  * Attribution of the boundaries of a table joined by code_join with a region master (properties.code_join_master).
  * The master's display name comes from this build's definition (the id if absent). Version, license and attribution are the remaining text as is.
  * fromMaster is a table made from a master level (the type of properties.created is master), and only the explanation text changes
 */
export const TableMasterSourceSection = ({ master, hint, fromMaster = false }: { master: ImportCodeJoinMaster, hint: boolean, fromMaster?: boolean }) => {
    const L = useImportLocale()
    const LT = L.table_source
    return (
        <Stack spacing={0.75}>
            <Typography variant="body2">{LT.master_title.replace("{master}", PackText(L, MasterOf(master.master)?.label) || master.master)}</Typography>
            <Typography variant="caption" component="div" sx={{ color: "text.secondary" }}>
                {LT.master_meta.replace("{pack}", master.pack).replace("{version}", master.pack_version).replace("{as_of}", master.as_of)}
            </Typography>
            <Typography variant="caption" component="div" sx={{ color: "text.secondary" }}>{fromMaster ? LT.master_fill_hint : LT.master_hint}</Typography>
            <Typography variant="body2" sx={{ wordBreak: "break-all" }}><Linked text={L.reference.license.replace("{license}", () => master.license)} /></Typography>
            <AttributionBlock text={master.attribution} hint={hint} />
        </Stack>
    )
}
