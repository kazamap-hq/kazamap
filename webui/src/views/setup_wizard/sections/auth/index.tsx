import { WithHelp } from "@_components/help_tip"
import { PreTypography } from "@_components/preTypography"
import { useSetupLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import { Alert, Box, Card, CardActionArea, CardContent, Divider, Typography } from "@mui/material"
import _ from "ansuko"
import type { AnyObject } from "kazamap-shared/types"
import type { SectionFormProps } from "../types"
import FirebaseForm from "./firebase"
import OidcForm from "./oidc"
import PasswordForm from "./password"

// Form of auth. The method is chosen with cards, and the form of that method is shown below.
// Switching the method replaces everything with that method's values (the previous method's client_secret is not carried over; same as UpdateAuthConfig of the API).
// The last values entered are remembered per method in this screen and restored when switching back. The "I understand and use it anyway" check of none is made by the customize screen and placed here inside the none warning (in YAML the customize screen shows it at the top)

const styles = {
    root: {
        display: "flex",
        flexDirection: "column",
        gap: "1.25rem",
    },
    cards: {
        display: "grid",
        gridTemplateColumns: "repeat(auto-fill, minmax(220px, 1fr))",
        gap: "0.75rem",
    },
    cardContent: {
        display: "flex",
        flexDirection: "column",
        gap: "0.25rem",
    },
} satisfies StyleSet

/** A multi-line locale text (with the indentation of a template string): trims each line and keeps only the newlines */
const plainLines = (text: string) => text.split("\n").map(l => l.trim()).filter(Boolean).join("\n")

/** Order of the methods (the card order; the previous customize/auth order, rearranged by how often they are used) */
const AUTH_TYPES = ["password", "oidc", "firebase", "none"] as const
type AuthType = (typeof AUTH_TYPES)[number]

/** "Company sign-in" and "Firebase" of "Choose by purpose". If it is already that method it is kept as is; otherwise the method is switched (same defaults as onChangeType) */
export const StartAuthType = (type: AuthType) => (value: AnyObject, base: AnyObject) =>
    value.type === type ? value : _.cloneDeep(base.type === type ? base : { type })

const AuthForm = (props: SectionFormProps) => {

    const { value, base, onReplace, memory } = props
    const { customize: { auth: L } } = useSetupLocale()
    // Last values per method (restored when switching back)
    const last = (memory.lastByType ??= {}) as Partial<Record<string, AnyObject>>

    const type = String(value.type ?? "")

    const onChangeType = (next: AuthType) => {
        if (next === type) { return }
        last[type] = value
        onReplace(_.cloneDeep(last[next] ?? (base.type === next ? base : { type: next })))
    }

    return (
        <Box style={styles.root}>
            <Box>
                {/* Explanations per method are in the "?". Only for no authentication, the card says that everyone is accepted with full privileges */}
                <Box sx={{ mb: 1 }}>
                    <WithHelp id="settings.auth" label={L.method_title} text={AUTH_TYPES.map(t => <Box key={t}><Typography variant="body2" sx={{ fontWeight: 700 }}>{L.items[t].title}</Typography>{L.items[t].description}</Box>)}>
                        <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{L.method_title}</Typography>
                    </WithHelp>
                </Box>
                <Box style={styles.cards}>
                    {AUTH_TYPES.map(t => {
                        const selected = t === type
                        return (
                            <Card
                                key={t}
                                variant="outlined"
                                sx={{ borderColor: selected ? "primary.main" : "divider", borderWidth: selected ? 2 : 1 }}
                            >
                                <CardActionArea onClick={() => onChangeType(t)} sx={{ height: "100%" }}>
                                    <CardContent style={styles.cardContent}>
                                        <Typography variant="body2" sx={{ fontWeight: 700 }} color={selected ? "primary" : "text.primary"}>
                                            {L.items[t].title}
                                        </Typography>
                                        {t === "none" && <Typography variant="caption" color="warning.main">{L.items.none.brief}</Typography>}
                                    </CardContent>
                                </CardActionArea>
                            </Card>
                        )
                    })}
                </Box>
                {!(AUTH_TYPES as readonly string[]).includes(type) && (
                    <Alert severity="warning" sx={{ mt: 1 }}>{`type: ${type || "-"}`}</Alert>
                )}
            </Box>

            <Divider />

            {type === "password" && <PasswordForm {...props} />}
            {type === "oidc" && <OidcForm {...props} />}
            {type === "firebase" && <FirebaseForm {...props} />}
            {type === "none" && (
                <Alert severity="warning">
                    <PreTypography variant="body2">{plainLines(L.items.none.notice)}</PreTypography>
                    {props.acknowledgement?.("AUTH_NONE")}
                </Alert>
            )}
        </Box>
    )
}

export default AuthForm
