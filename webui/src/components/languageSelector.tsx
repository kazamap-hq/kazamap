import { useLocale, useLocaleKey, useSetLocale } from "@_src/locales/helper"
import { LoadLocale, LocaleKeys, LocaleLabel, LocaleTag } from "@_src/locales/keys"
import * as Icon from "@_resources/icons"
import { Button, IconButton, Menu, MenuItem, Tooltip } from "@mui/material"
import { useState } from "react"

/**
 * Button that switches the language (locale): a globe plus the current language name, and a menu.
 * Each label is the language's name in that language (LocaleLabel, Intl.DisplayNames). Only languages in the build are listed (the core English and pack languages).
 * Shared by screens before sign-in, such as login and the setup wizard.
 * compact shows only the globe (narrow headers; the language name goes to the tooltip and the screen reader).
 * onChosen is called after choosing (the main screen after sign-in saves it as the user's language with the api; useSaveUserLocale).
 */
const LanguageSelector = ({ compact = false, onChosen }: { compact?: boolean, onChosen?: (key: string) => void }) => {

    const L = useLocale()
    const localeKey = useLocaleKey()
    const setLocale = useSetLocale()
    const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null)
    const current = LocaleLabel(localeKey)
    // Start loading selectable languages when the menu opens (so that switching does not wait when chosen; each language is loaded once)
    const openMenu = (anchor: HTMLElement) => {
        LocaleKeys().forEach(k => void LoadLocale(k))
        setMenuAnchor(anchor)
    }

    return (
        <>
            {compact ? (
                <Tooltip title={`${L.language}: ${current}`}>
                    <IconButton
                        color="inherit"
                        onClick={e => openMenu(e.currentTarget)}
                        data-tour="header.language"
                        aria-label={`${L.language}: ${current}`}
                        aria-haspopup="menu"
                        aria-expanded={Boolean(menuAnchor)}
                        sx={{ opacity: 0.7, "&:hover": { opacity: 1 } }}
                    >
                        <Icon.Language sx={{ fontSize: 20 }} />
                    </IconButton>
                </Tooltip>
            ) : (
                <Button
                    size="small"
                    color="inherit"
                    onClick={e => openMenu(e.currentTarget)}
                    data-tour="header.language"
                    // Include the visible language name in the accessible name (WCAG 2.5.3)
                    aria-label={`${L.language}: ${current}`}
                    aria-haspopup="menu"
                    aria-expanded={Boolean(menuAnchor)}
                    startIcon={<Icon.Language sx={{ fontSize: 20 }} />}
                    sx={{ opacity: 0.7, "&:hover": { opacity: 1 }, textTransform: "none" }}
                >
                    {current}
                </Button>
            )}
            <Menu
                anchorEl={menuAnchor}
                open={Boolean(menuAnchor)}
                onClose={() => setMenuAnchor(null)}
                anchorOrigin={{ vertical: "bottom", horizontal: "right" }}
                transformOrigin={{ vertical: "top", horizontal: "right" }}
            >
                {LocaleKeys().map(k => (
                    <MenuItem
                        key={k}
                        selected={k === localeKey}
                        // Each language in the menu is read in that language (English is English even on a Japanese screen)
                        lang={LocaleTag(k)}
                        onClick={() => { setLocale(k); onChosen?.(k); setMenuAnchor(null) }}
                        sx={{ minWidth: 120, fontSize: "0.875rem" }}
                    >
                        {LocaleLabel(k)}
                    </MenuItem>
                ))}
            </Menu>
        </>
    )
}

export default LanguageSelector
