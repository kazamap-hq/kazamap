import { HelpTip } from "@_components/help_tip"
import { getDialog } from "@_components/useDialog"
import { AppDataContext } from "@_data/index"
import { DeleteAiUserKey, ForgetAiSecretCache, ListAiUserKeys, LoadAiUserKey, SaveAiUserKey, type AiUserKeyEntry } from "@_manager/ai_user_key"
import UseApiManager from "@_manager/api"
import { useMyPageLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import { Alert, Box, Button, CircularProgress, Divider, Stack, TextField, Typography } from "@mui/material"
import { useQueryClient } from "@tanstack/react-query"
import { AiChatError, ProviderListModels } from "kazamap-shared/ai"
import { AI_USER_KEY_PROVIDERS, type AiUserKeyProvider } from "kazamap-shared/types/ai"
import { useCallback, useContext, useEffect, useState } from "react"
import { useAiSecretLoader } from "./access"
import { AI_CHAT_USER_KEYS_KEY } from "./chat_api"
import { FormatDateTime } from "../users/api"

// "AI key" section of My account. Per provider: register, replace, check (just reads the model list) and delete the key kept on this device.
//   "Disable keys on all devices" is DELETE /ai/user_key/secret.
//   Encrypting and storing keys is manager/ai_user_key.ts. The key value is never shown on screen (the input is type=password). GET /ai/info, the decryption key and the conversation destination hooks are in ai_access.ts

const styles = {
    row: {
        display: "flex",
        alignItems: "center",
        flexWrap: "wrap",
        gap: "0.5rem 1rem",
    },
    rowText: {
        flex: "1 1 200px",
        minWidth: 0,
    },
} satisfies StyleSet

type Message = { severity: "success" | "info" | "error", text: string }

export const AiUserKeyPanel = () => {
    const L = useMyPageLocale().ai
    const { state } = useContext(AppDataContext)
    const uid = state.user?.uid
    const load = useAiSecretLoader()
    const { DeleteFirst } = UseApiManager()
    const queryClient = useQueryClient()

    const [entries, setEntries] = useState<AiUserKeyEntry[] | null>(null)
    const [stale, setStale] = useState(false)
    const [loadFailed, setLoadFailed] = useState(false)
    const [editing, setEditing] = useState<AiUserKeyProvider | null>(null)
    const [input, setInput] = useState("")
    const [busy, setBusy] = useState<AiUserKeyProvider | "all" | null>(null)
    const [message, setMessage] = useState<Message | null>(null)

    const refresh = useCallback(async () => {
        if (!uid) { return }
        await ListAiUserKeys(uid, load).then(listed => {
            setEntries(listed.entries)
            // Also reload the providers registered on this device, which are the conversation destinations
            void queryClient.invalidateQueries({ queryKey: AI_CHAT_USER_KEYS_KEY })
            // Keys whose encryption key changed. They were removed, so guide the user to register again
            if (listed.stale.length) { setStale(true) }
            setLoadFailed(false)
        }, e => {
            console.error("[AiUserKey]", "list", e)
            setLoadFailed(true)
        })
    }, [uid, load, queryClient])

    useEffect(() => { void refresh() }, [refresh])

    const name = (p: AiUserKeyProvider) => L.providers[p]

    const save = async (provider: AiUserKeyProvider) => {
        if (!uid || !input.trim()) { return }
        setBusy(provider)
        setMessage(null)
        try {
            await SaveAiUserKey(uid, provider, input.trim(), load)
            setEditing(null)
            setStale(false)
            setMessage({ severity: "success", text: L.saved.replace("{provider}", name(provider)) })
        } catch (e) {
            console.error("[AiUserKey]", "save", e)
            setMessage({ severity: "error", text: L.save_failed })
        } finally {
            // Do not keep the input value
            setInput("")
            setBusy(null)
            await refresh()
        }
    }

    /** Reads the model list (free of charge). The key is held only inside this function */
    const check = async (provider: AiUserKeyProvider) => {
        if (!uid) { return }
        setBusy(provider)
        setMessage(null)
        try {
            const loaded = await LoadAiUserKey(uid, provider, load)
            if (loaded.status !== "ok") {
                if (loaded.status === "stale") { setStale(true) }
                await refresh()
                return
            }
            const models = await ProviderListModels({ adapter: provider, apiKey: loaded.apiKey, browser: true })
            setMessage(models
                ? { severity: "success", text: L.check_ok.replace("{provider}", name(provider)) }
                : { severity: "info", text: L.check_unknown.replace("{provider}", name(provider)) })
        } catch (e) {
            const reason = e instanceof AiChatError ? L.check_reasons[e.reason] : L.check_reasons.ai_failed
            if (!(e instanceof AiChatError)) { console.error("[AiUserKey]", "check", e) }
            setMessage({ severity: "error", text: L.check_failed.replace("{provider}", name(provider)).replace("{reason}", reason) })
        } finally {
            setBusy(null)
        }
    }

    const remove = async (provider: AiUserKeyProvider) => {
        if (!uid) { return }
        if (!await getDialog().confirm(L.delete_confirm.replace("{provider}", name(provider)), { okLabel: L.delete_ok, okProps: { color: "error" } })) { return }
        await DeleteAiUserKey(uid, provider)
        setMessage(null)
        await refresh()
    }

    const forgetAll = async () => {
        if (!uid) { return }
        if (!await getDialog().confirm(L.forget_all_confirm, { okLabel: L.forget_all, okProps: { color: "error" } })) { return }
        setBusy("all")
        setMessage(null)
        try {
            await DeleteFirst("ai/user_key/secret")
            ForgetAiSecretCache(uid)
            await DeleteAiUserKey(uid)
            setStale(false)
            setMessage({ severity: "success", text: L.forget_all_done })
        } catch (e) {
            console.error("[AiUserKey]", "forget all", e)
            setMessage({ severity: "error", text: L.forget_all_failed })
        } finally {
            setBusy(null)
            await refresh()
        }
    }

    return (
        <Stack spacing={2}>
            {/* The explanation is the "?" in the My account heading */}
            <Alert severity="info">{L.limit_hint}</Alert>
            {loadFailed && <Alert severity="error">{L.load_failed}</Alert>}
            {stale && <Alert severity="warning" onClose={() => setStale(false)}>{L.stale}</Alert>}
            {message && <Alert severity={message.severity} onClose={() => setMessage(null)}>{message.text}</Alert>}
            {entries === null && !loadFailed
                ? <Box><CircularProgress size={24} /></Box>
                : (
                    <Stack spacing={2} divider={<Divider />}>
                        {AI_USER_KEY_PROVIDERS.map(p => {
                            const entry = entries?.find(e => e.provider === p)
                            const rowBusy = busy !== null
                            return (
                                <Stack key={p} spacing={1}>
                                    <Box style={styles.row}>
                                        <Box style={styles.rowText}>
                                            <Typography variant="subtitle2">{name(p)}</Typography>
                                            <Typography variant="body2" color="text.secondary">
                                                {entry ? L.saved_at.replace("{date}", FormatDateTime(entry.saved_at)) : L.not_saved}
                                            </Typography>
                                        </Box>
                                        {busy === p && <CircularProgress size={20} />}
                                        {entry && <Button size="small" onClick={() => void check(p)} disabled={rowBusy}>{L.check}</Button>}
                                        <Button size="small" variant="outlined" onClick={() => { setEditing(p); setInput("") }} disabled={rowBusy || editing === p}>
                                            {entry ? L.replace : L.register}
                                        </Button>
                                        {entry && <Button size="small" color="error" onClick={() => void remove(p)} disabled={rowBusy}>{L.delete}</Button>}
                                    </Box>
                                    {editing === p && (
                                        <Stack direction="row" spacing={1} sx={{ alignItems: "flex-start" }}>
                                            <TextField
                                                size="small"
                                                type="password"
                                                autoComplete="off"
                                                fullWidth
                                                autoFocus
                                                label={L.input_label.replace("{provider}", name(p))}
                                                value={input}
                                                onChange={e => setInput(e.target.value)}
                                                onKeyDown={e => { if (e.key === "Enter") { void save(p) } }}
                                                slotProps={{ inputLabel: { shrink: true }, htmlInput: { spellCheck: false, "data-1p-ignore": true } }}
                                            />
                                            <Button variant="contained" onClick={() => void save(p)} disabled={rowBusy || !input.trim()}>{L.save}</Button>
                                            <Button onClick={() => { setEditing(null); setInput("") }} disabled={rowBusy}>{L.cancel}</Button>
                                        </Stack>
                                    )}
                                </Stack>
                            )
                        })}
                    </Stack>
                )}
            <Divider />
            <Stack direction="row" spacing={0.5} sx={{ alignItems: "center" }}>
                <Button color="error" variant="outlined" onClick={() => void forgetAll()} disabled={busy !== null}>
                    {busy === "all" ? <CircularProgress size={18} /> : L.forget_all}
                </Button>
                <HelpTip id="my.ai_keys" label={L.forget_all} text={L.forget_all_hint} />
            </Stack>
        </Stack>
    )
}
