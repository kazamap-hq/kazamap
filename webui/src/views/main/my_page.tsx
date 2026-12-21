import { HelpTip } from "@_components/help_tip"
import { AppDataContext } from "@_data/index"
import { useApiKeysLocale, useDataExportLocale, useLoginLocale, useMyPageLocale } from "@_src/locales/helper"
import type { HelpId } from "kazamap-shared/helpers/help_refs"
import type { StyleSet } from "@_src/types"
import { MfaPanel } from "@_views/login/mfa"
import { PasswordChangeForm } from "@_views/login/password_change"
import * as Icon from "@_resources/icons"
import {
    Box, Button, ButtonBase, Dialog, DialogActions, DialogContent, DialogTitle, Divider, Stack, type Theme, Typography, useMediaQuery,
} from "@mui/material"
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react"
import { useAiInfo } from "./ai/access"
import { AiUserKeyPanel } from "./ai/user_key"
import { ApiKeysPanel, type ApiKeysPanelLock } from "./api_keys"
import { McpConnectionsPanel } from "./mcp_connections"
import { MyImportsPanel, MySchedulesPanel } from "./import/my_imports"
import { MyExportsPanel } from "./data/export/my_exports"
import { DisplaySettingsPanel } from "./settings"

// My account: personal things gathered in one dialog (not a /me page, and not in the URL).
//   Left: the list of sections; right: the contents. On a narrow width it is full screen and the sections go in a row at the top. The contents reuse components of other screens.
//   Sections: display, imports, schedules, exports (data export; when the user may export), api_keys (API keys),
//   mcp (connected AI; when ai.mcp_oauth.access allows), ai (the user's own AI key; when ai.user_key.access allows),
//   security (password and two-factor authentication; only with the built-in authentication).

const MY_PAGE_SECTIONS = ["display", "imports", "schedules", "exports", "api_keys", "mcp", "ai", "security"] as const
export type MyPageSection = typeof MY_PAGE_SECTIONS[number]

const SECTION_ICONS: Record<MyPageSection, Icon.IconComponent> = {
    display: Icon.DisplaySettings,
    imports: Icon.Import,
    schedules: Icon.ScheduledRun,
    exports: Icon.Export,
    api_keys: Icon.ApiKey,
    mcp: Icon.AiConnection,
    ai: Icon.AI,
    security: Icon.Security,
}

const styles = {
    body: {
        display: "flex",
        minHeight: 0,
        // Do not overflow the dialog because of the width of the contents (key list, cURL example)
        minWidth: 0,
        flex: 1,
    },
    drawer: {
        width: 240,
        flexShrink: 0,
        overflowY: "auto",
        display: "flex",
        flexDirection: "column",
        gap: 2,
        padding: "0.75rem",
    },
    // Narrow width: sections in a row at the top (scrolls horizontally)
    drawerNarrow: {
        flexShrink: 0,
        overflowX: "auto",
        display: "flex",
        gap: 4,
        padding: "0.5rem 0.75rem",
    },
    drawerItem: {
        display: "flex",
        alignItems: "center",
        gap: "0.75rem",
        width: "100%",
        minHeight: 56,
        padding: "0.5rem 1rem",
        borderRadius: 999,
        textAlign: "left",
        justifyContent: "flex-start",
    },
    drawerItemNarrow: {
        width: "auto",
        minHeight: 40,
        flexShrink: 0,
    },
    drawerItemText: {
        minWidth: 0,
        flex: 1,
    },
    panel: {
        flex: 1,
        minWidth: 0,
        overflowY: "auto",
        padding: "0.75rem 1.5rem 1.5rem",
    },
} satisfies StyleSet

/** Password change and two-factor authentication. When one is done or cancelled, that component returns to its initial state (by changing its key). */
const SecuritySection = ({ onNotice, setMfaLocked }: { onNotice: (text: string) => void, setMfaLocked: (locked: boolean) => void }) => {
    const LLogin = useLoginLocale()
    const { state } = useContext(AppDataContext)
    const [passwordGen, setPasswordGen] = useState(0)
    const [mfaGen, setMfaGen] = useState(0)
    const passwordChangeable = state.user?.passwordChangeable === true
    // Only for local-admin (users whose GET /auth/me carries mfaEnabled)
    const mfaAvailable = typeof state.user?.mfaEnabled === "boolean"

    const resetMfa = useCallback(() => {
        setMfaLocked(false)
        setMfaGen(g => g + 1)
    }, [setMfaLocked])

    return (
        <Stack spacing={3} divider={<Divider />}>
            {passwordChangeable && (
                <Stack spacing={2}>
                    <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>{LLogin.password_change.title}</Typography>
                    {/* No guidance for the inputs (current and new password) since it is obvious; only that sign-ins on other devices are cut is kept */}
                    <Typography variant="body2" color="text.secondary">{LLogin.password_change.other_sessions_notice}</Typography>
                    <PasswordChangeForm
                        key={passwordGen}
                        autoFocus={false}
                        onDone={() => { onNotice(LLogin.password_change.done); setPasswordGen(g => g + 1) }}
                        onCancel={() => setPasswordGen(g => g + 1)}
                    />
                </Stack>
            )}
            {mfaAvailable && (
                <Stack spacing={2}>
                    <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>{LLogin.mfa.title}</Typography>
                    <MfaPanel key={mfaGen} onClose={resetMfa} onNotice={onNotice} setLocked={setMfaLocked} />
                </Stack>
            )}
        </Stack>
    )
}

/**
 * "My account" of the account menu. Notices (password changed, two-factor authentication removed, a schedule was run) go to onNotice (the caller's snackbar).
 * onOpenJob and onOpenTable: go to the import job screen / the table view (the dialog is closed first; the dialog is not in the URL).
 * onAskAi: "Ask AI" of a failed import row (passed only when AI is available; the dialog is closed and then the AI side sheet opens).
 */
export const MyPageDialog = ({ open, initialSection, onClose, onNotice, onOpenJob, onOpenTable, onAskAi }: {
    open: boolean
    /** Section to open at first (display when omitted) */
    initialSection?: MyPageSection
    onClose: () => void
    onNotice: (text: string) => void
    onOpenJob: (importId: string) => void
    onOpenTable: (tableUid: string) => void
    onAskAi?: (prompt: string) => void
}) => {
    const L = useMyPageLocale()
    const { state } = useContext(AppDataContext)
    const user = state.user
    const fullScreen = useMediaQuery((theme: Theme) => theme.breakpoints.down("sm"))
    const narrow = useMediaQuery((theme: Theme) => theme.breakpoints.down("md"))
    const drawerRef = useRef<HTMLElement>(null)

    // Sections shown. Guests cannot use imports and schedules (GET /imports needs role: user). Guests and local-admin (break-glass) cannot have API keys
    // (apiKeysVisible; shown even when api_key.access blocks it, to list and revoke the remaining keys). Security only with the built-in authentication.
    const importsAvailable = !!user?.role && !["guest"].includes(user.role)
    const securityAvailable = user?.passwordChangeable === true || typeof user?.mfaEnabled === "boolean"
    // The user's own AI key (user_key of GET /ai/info; hidden when ai.user_key.access is none; GET /ai/info is 401 for guests too)
    const aiInfo = useAiInfo(open && importsAvailable)
    const aiKeyAvailable = aiInfo.data?.user_key.enabled === true
    // Connections from AI clients (mcp_oauth of GET /ai/info; when ai.mcp_oauth.access allows and the user is not local-admin).
    // Even when connecting is no longer possible, it is shown while connections remain, so they can be disconnected.
    const mcpInfo = aiInfo.data?.mcp_oauth
    const mcpAvailable = mcpInfo?.enabled === true || (mcpInfo?.connections ?? 0) > 0
    const sections = useMemo(() => MY_PAGE_SECTIONS.filter(s =>
        ["imports", "schedules"].includes(s) ? importsAvailable
            : s === "exports" ? user?.canDataExport === true
            : s === "api_keys" ? user?.apiKeysVisible === true
                : s === "mcp" ? mcpAvailable
                : s === "ai" ? aiKeyAvailable
                    : s === "security" ? securityAvailable
                        : true,
    ), [importsAvailable, user?.canDataExport, user?.apiKeysVisible, mcpAvailable, aiKeyAvailable, securityAvailable])
    const [current, setCurrent] = useState<MyPageSection>("display")
    // On opening, go to initialSection (noticed while rendering that it was opened)
    const [wasOpen, setWasOpen] = useState(open)
    if (open !== wasOpen) {
        setWasOpen(open)
        if (open && initialSection) { setCurrent(initialSection) }
    }
    const section = sections.includes(current) ? current : sections[0]

    // The "?" next to the headings. The explanations that used to be at the head of each section are gathered here (display and security use the texts of help.texts)
    const LExport = useDataExportLocale()
    const LApiKeys = useApiKeysLocale()
    const sectionHelp: Record<MyPageSection, { id: HelpId, text?: string }> = {
        display: { id: "my.display" },
        imports: { id: "my.imports", text: L.imports.description },
        schedules: { id: "my.schedules", text: L.schedules.description },
        exports: { id: "my.exports", text: LExport.list.description },
        api_keys: { id: "my.api_keys", text: LApiKeys.description },
        mcp: { id: "my.mcp", text: L.mcp.description },
        ai: { id: "my.ai_keys", text: L.ai.description },
        security: { id: "my.security" },
    }

    // While closing must be prevented. API keys: while sending (busy) and while the raw key is shown (issued). Two-factor authentication: while the recovery codes are shown
    const [apiKeysLock, setApiKeysLock] = useState<ApiKeysPanelLock>(null)
    const [mfaLocked, setMfaLocked] = useState(false)
    // The backdrop and Esc do not close it, and other sections cannot be chosen (the contents would disappear)
    const locked = !!apiKeysLock || mfaLocked
    // The close button is disabled too (a raw key may be discarded with Close, but recovery codes are closed with "I saved them")
    const closeDisabled = apiKeysLock === "busy" || mfaLocked

    const close = (_e?: unknown, reason?: "backdropClick" | "escapeKeyDown") => {
        if (closeDisabled || (locked && reason)) { return }
        setApiKeysLock(null)
        setMfaLocked(false)
        // Reopening starts at the display section (the contents disappear when closed)
        setCurrent("display")
        onClose()
    }

    /** Closes the dialog and then goes to another screen (the imports section has no state that prevents closing) */
    const closeAnd = (go: () => void) => {
        close()
        go()
    }

    // Scroll the chosen section into view (the row on a narrow width)
    useEffect(() => {
        drawerRef.current?.querySelector("[aria-current]")?.scrollIntoView({ block: "nearest", inline: "nearest" })
    }, [section, narrow])

    return (
        <Dialog
            open={open}
            onClose={close}
            fullWidth
            maxWidth="md"
            fullScreen={fullScreen}
            // data-tour is pointed at by the guide screenshots (docs-site/scripts/shots/list.mts). The paper type has no data-*, so it is passed by spread
            slotProps={{ paper: { ...{ "data-tour": "my-page" }, sx: fullScreen ? undefined : { height: "min(720px, calc(100% - 64px))" } } }}
        >
            <DialogTitle sx={{ pb: 1 }}>
                {L.title}
                {user?.displayName && <Typography variant="body2" color="text.secondary" component="div">{user.displayName}</Typography>}
            </DialogTitle>
            <DialogContent dividers sx={{ p: 0, display: "flex" }}>
                <Box style={{ ...styles.body, flexDirection: narrow ? "column" : "row" }}>
                    <Box
                        component="nav"
                        ref={drawerRef}
                        aria-label={L.title}
                        style={narrow ? styles.drawerNarrow : styles.drawer}
                        sx={{ bgcolor: "surface.low" }}
                    >
                        {sections.map(s => {
                            const active = s === section
                            const Icon = SECTION_ICONS[s]
                            return (
                                <ButtonBase
                                    key={s}
                                    aria-current={active ? "page" : undefined}
                                    onClick={() => setCurrent(s)}
                                    data-tour={`my-page.section.${s}`}
                                    disabled={locked && !active}
                                    style={narrow ? { ...styles.drawerItem, ...styles.drawerItemNarrow } : styles.drawerItem}
                                    sx={{
                                        bgcolor: active ? "secondary.container" : "transparent",
                                        color: active ? "secondary.onContainer" : "text.secondary",
                                        transition: "background-color .2s cubic-bezier(0.2, 0, 0, 1)",
                                        "&:hover": { bgcolor: active ? "secondary.container" : "action.hover" },
                                        "&.Mui-focusVisible": { outline: 2, outlineColor: "primary.main", outlineStyle: "solid" },
                                        "&.Mui-disabled": { opacity: 0.5 },
                                    }}
                                >
                                    <Icon fontSize="small" />
                                    <Box style={styles.drawerItemText}>
                                        <Typography variant="body2" color={active ? "inherit" : "text.primary"} noWrap sx={{ fontWeight: 700 }}>{L.sections[s].title}</Typography>
                                        {!narrow && (
                                            <Typography variant="caption" color="inherit" noWrap component="div" sx={{ opacity: 0.8 }}>
                                                {s === "security" && typeof user?.mfaEnabled !== "boolean" ? L.sections.security.summary_password : L.sections[s].summary}
                                            </Typography>
                                        )}
                                    </Box>
                                </ButtonBase>
                            )
                        })}
                    </Box>

                    <Box style={styles.panel}>
                        <Box sx={{ display: "flex", alignItems: "center", gap: 0.25, mb: 2 }}>
                            <Typography variant="h6" component="h3" sx={{ fontWeight: 700 }}>
                                {L.sections[section].title}
                            </Typography>
                            <HelpTip id={sectionHelp[section].id} label={L.sections[section].title} text={sectionHelp[section].text} />
                        </Box>
                        {section === "display" && <DisplaySettingsPanel />}
                        {section === "imports" && <MyImportsPanel onOpenJob={id => closeAnd(() => onOpenJob(id))} onAskAi={onAskAi ? text => closeAnd(() => onAskAi(text)) : undefined} />}
                        {section === "schedules" && <MySchedulesPanel onOpenTable={uid => closeAnd(() => onOpenTable(uid))} onOpenJob={id => closeAnd(() => onOpenJob(id))} onNotice={onNotice} />}
                        {section === "exports" && <MyExportsPanel />}
                        {section === "api_keys" && <ApiKeysPanel onLock={setApiKeysLock} />}
                        {section === "mcp" && <McpConnectionsPanel resource={mcpInfo?.resource ?? null} onNotice={onNotice} />}
                        {section === "ai" && <AiUserKeyPanel />}
                        {section === "security" && <SecuritySection onNotice={onNotice} setMfaLocked={setMfaLocked} />}
                    </Box>
                </Box>
            </DialogContent>
            <DialogActions>
                <Button variant="contained" onClick={() => close()} disabled={closeDisabled}>{L.close}</Button>
            </DialogActions>
        </Dialog>
    )
}
