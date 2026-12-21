import { HelpAdornment, HelpTip } from "@_components/help_tip"
import { useSetupLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import { Box, Checkbox, FormControl, FormControlLabel, FormGroup, FormHelperText, FormLabel, Switch, TextField } from "@mui/material"
import { ParseFirebaseConfig } from "kazamap-shared/setup/firebase"
import { FIREBASE_SIGN_IN_PROVIDERS, type FirebaseSignInProvider } from "kazamap-shared/types/auth"
import { useState } from "react"
import type { SectionFormProps } from "../types"
import { FirstAdminRolesFields } from "./first_admin_roles"
import { NewUserFields } from "./new_user"
import { ListSeparator } from "@_locales/punct"

// Form of firebase. Pasting the firebaseConfig copied from the Firebase console as it is extracts projectId and apiKey (ParseFirebaseConfig of shared).
// Each field can also be written by hand. The pasted text is not saved.
// The sign-in methods (providers) and "Create an account" (allow_signup) are chosen too.
// The order of providers is the order of the buttons on the sign-in screen (added ones go last). Omitted means google only (DEFAULT_FIREBASE_PROVIDERS of the API).
// The last one cannot be removed (with none, nobody can sign in; writing it by hand in YAML is not blocked).
// The role of automatically created users (new_user) uses the same part as oidc (new_user.tsx)

const styles = {
    root: {
        display: "flex",
        flexDirection: "column",
        gap: "1rem",
    },
    row: {
        display: "flex",
        gap: "0.75rem",
        flexWrap: "wrap",
        alignItems: "flex-start",
    },
    grow: {
        flex: "1 1 240px",
        minWidth: 0,
    },
    providers: {
        display: "flex",
        flexDirection: "row",
        flexWrap: "wrap",
        columnGap: "0.5rem",
    },
} satisfies StyleSet

/** Sign-in methods when omitted (same as DEFAULT_FIREBASE_PROVIDERS of the API) */
const DEFAULT_PROVIDERS: FirebaseSignInProvider[] = ["google"]

/** Current providers (the API drops unknown names, so they are not counted here either) */
const providersOf = (value: unknown): FirebaseSignInProvider[] => Array.isArray(value)
    ? value.filter((p): p is FirebaseSignInProvider => (FIREBASE_SIGN_IN_PROVIDERS as readonly unknown[]).includes(p))
    : DEFAULT_PROVIDERS

const FirebaseForm = ({ value, values, onChange, onReplace, mode }: SectionFormProps) => {

    const { customize: { auth: { firebase: L } } } = useSetupLocale()
    const [paste, setPaste] = useState("")
    const [pasteState, setPasteState] = useState<{ ok: true, keys: string[] } | { ok: false }>()

    const onPaste = (text: string) => {
        setPaste(text)
        if (!text.trim()) { setPasteState(undefined); return }
        const parsed = ParseFirebaseConfig(text)
        if (!parsed) { setPasteState({ ok: false }); return }
        onChange(parsed)
        setPasteState({ ok: true, keys: [parsed.project_id && "projectId", parsed.api_key && "apiKey"].filter((k): k is string => !!k) })
    }

    const providers = providersOf(value.providers)
    const usesPassword = providers.includes("password")
    const toggleProvider = (p: FirebaseSignInProvider, on: boolean) => {
        const next = on ? [...providers.filter(x => x !== p), p] : providers.filter(x => x !== p)
        // Removing password also removes allow_signup (the API ignores it without password, and keeping it makes the saved value confusing)
        onChange({ providers: next, ...(!next.includes("password") && value.allow_signup ? { allow_signup: false } : {}) })
    }

    return (
        <Box style={styles.root}>
            <TextField
                multiline
                minRows={4}
                maxRows={10}
                size="small"
                label={L.paste.label}
                placeholder={L.paste.placeholder}
                value={paste}
                onChange={e => onPaste(e.target.value)}
                error={pasteState?.ok === false}
                helperText={pasteState
                    ? pasteState.ok ? L.paste.applied.replace("{keys}", pasteState.keys.join(ListSeparator())) : L.paste.invalid
                    : undefined}
                autoComplete="off"
                slotProps={{
                    inputLabel: { shrink: true },
                    htmlInput: { style: { fontFamily: "monospace", fontSize: "0.8rem" } },
                    // The explanation of pasting and of the build values (VITE_FIREBASE_*) is in the "?"
                    input: { endAdornment: <HelpAdornment id="settings.auth" label={L.paste.label} text={[L.hint, L.build_hint].join("\n")} /> },
                }}
            />
            <Box style={styles.row}>
                <TextField
                    size="small"
                    required
                    label={L.project_id}
                    value={value.project_id ?? ""}
                    onChange={e => onChange({ project_id: e.target.value })}
                    style={styles.grow}
                />
                <TextField
                    size="small"
                    label={L.api_key}
                    value={value.api_key ?? ""}
                    onChange={e => onChange({ api_key: e.target.value })}
                    autoComplete="off"
                    style={styles.grow}
                />
            </Box>
            <FormControl component="fieldset">
                <FormLabel component="legend">{L.providers.label}<HelpTip id="settings.auth" label={L.providers.label} text={L.providers.hint} /></FormLabel>
                <FormGroup style={styles.providers}>
                    {FIREBASE_SIGN_IN_PROVIDERS.map(p => {
                        const checked = providers.includes(p)
                        return (
                            <FormControlLabel
                                key={p}
                                control={<Checkbox size="small" checked={checked} disabled={checked && providers.length === 1}
                                    onChange={(_e, v) => toggleProvider(p, v)} />}
                                label={L.providers.names[p]}
                            />
                        )
                    })}
                </FormGroup>
            </FormControl>
            <FormControl>
                <FormControlLabel
                    control={<Switch size="small" checked={usesPassword && value.allow_signup === true} disabled={!usesPassword}
                        onChange={(_e, v) => onChange({ allow_signup: v })} />}
                    label={L.allow_signup.label}
                />
                <FormHelperText sx={{ whiteSpace: "pre-line" }}>{usesPassword ? L.allow_signup.hint : L.allow_signup.needs_password}</FormHelperText>
            </FormControl>
            <FirstAdminRolesFields value={value} values={values} onChange={onChange} mode={mode} />
            <NewUserFields value={value} onChange={onChange} onReplace={onReplace} mode={mode} />
        </Box>
    )
}

export default FirebaseForm
