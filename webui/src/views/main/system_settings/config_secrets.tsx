import { getDialog } from "@_components/useDialog"
import UseApiManager from "@_manager/api"
import { useSetupLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { Alert, Box, Button, CircularProgress, Typography } from "@mui/material"
import { useQuery } from "@tanstack/react-query"
import type { AxiosError } from "axios"
import _ from "ansuko"
import type { AnyObject } from "kazamap-shared/types"
import type { GetConfigSecretsResult, PostConfigSecretsEnableResult, PostConfigSecretsEncryptResult, PostConfigSecretsRekeyResult } from "kazamap-shared/types/system"
import { useState } from "react"
import { ListSeparator } from "@_locales/punct"

// Config secrets box of system settings (under "Information" below the section list). Shows the state from GET /system/config_secrets.
// When off in simple mode, only "Turn on encryption" (POST /system/config_secrets/enable, also passed on to tile-server). There is no
// endpoint to turn it off again.
// When on: "Encrypt now" (POST .../encrypt: rewrites plaintext and previous-key ciphertext with the current key and deletes previous
// key files no longer in use), and, only for a key file, "Rotate the key" (POST .../rekey). With the key given by an environment
// variable, the KZ_CONFIG_KEY_PREVIOUS steps are shown instead.
// SECURITY (secrets): the api never returns values (plaintext, ciphertext, keys); only files, paths and key ids are shown.
// When changing: do not add any value to these responses.

const styles = {
    body: {
        display: "flex",
        flexDirection: "column",
        gap: "0.25rem",
    },
    locations: {
        margin: 0,
        paddingLeft: "1.25rem",
        fontFamily: "monospace",
        fontSize: "0.75rem",
        wordBreak: "break-all",
    },
    buttons: {
        display: "flex",
        flexWrap: "wrap",
        gap: "0.5rem",
        marginTop: "0.25rem",
    },
} satisfies StyleSet

type EnableOutcome = { ok: true, result: PostConfigSecretsEnableResult } | { ok: false, reason: string }
/** Result of "Encrypt now" / "Rotate the key" */
type ActionOutcome =
    | { kind: "encrypt", ok: true, result: PostConfigSecretsEncryptResult }
    | { kind: "rekey", ok: true, result: PostConfigSecretsRekeyResult }
    | { kind: "encrypt" | "rekey", ok: false, reason: string }

const reasonOf = (e: unknown): string => {
    const reason = (e as AxiosError<AnyObject>)?.response?.data?.reason
    return typeof reason === "string" ? reason : String((e as Error)?.message ?? e)
}

/** Max rows of state to list (only the count when there are more) */
const MAX_LOCATIONS = 20

export const ConfigSecretsPanel = ({ onEnabled }: { onEnabled: () => void }) => {
    const { settings: { config_secrets: L } } = useSetupLocale()
    const { GetFirst, PostFirst } = UseApiManager()
    const status = useQuery({
        queryKey: ["config_secrets"],
        queryFn: () => GetFirst<GetConfigSecretsResult>("system/config_secrets").then(r => r ?? null),
        staleTime: Infinity,
        gcTime: 0,
        refetchOnWindowFocus: false,
        retry: false,
    })
    const [busy, setBusy] = useState(false)
    const [outcome, setOutcome] = useState<EnableOutcome>()
    const [action, setAction] = useState<ActionOutcome>()

    /** retry: retries passing it to tile-server (the api is already on, so no confirmation; the api side only rewrites) */
    const enable = async (retry = false) => {
        if (!retry && !await getDialog().confirm(status.data?.keyring?.source === "env" ? L.enable_confirm_env : L.enable_confirm, { title: L.enable_title, okLabel: L.enable })) { return }
        setBusy(true)
        setOutcome(undefined)
        try {
            const result = await PostFirst<PostConfigSecretsEnableResult>("system/config_secrets/enable", {})
            setOutcome(result ? { ok: true, result } : { ok: false, reason: "system_error" })
            onEnabled()
        } catch (e) {
            setOutcome({ ok: false, reason: reasonOf(e) })
        } finally {
            setBusy(false)
            void status.refetch()
        }
    }

    /** "Encrypt now" / "Rotate the key". Both confirm first (they delete previous key files) */
    const run = async (kind: "encrypt" | "rekey") => {
        const confirmText = kind === "rekey" ? L.rekey_confirm.replace("{key}", status.data?.keyring?.current_key_id ?? "") : L.encrypt_confirm
        if (!await getDialog().confirm(confirmText, { title: kind === "rekey" ? L.rekey_title : L.encrypt_title, okLabel: kind === "rekey" ? L.rekey : L.encrypt })) { return }
        setBusy(true)
        setAction(undefined)
        try {
            const result = await PostFirst<PostConfigSecretsRekeyResult>(`system/config_secrets/${kind}`, {})
            setAction(result ? { kind, ok: true, result } as ActionOutcome : { kind, ok: false, reason: "system_error" })
        } catch (e) {
            setAction({ kind, ok: false, reason: reasonOf(e) })
        } finally {
            setBusy(false)
            void status.refetch()
        }
    }

    const data = status.data
    if (status.isError) {
        return <Alert severity="warning">{L.load_failed.replace("{message}", String((status.error as Error)?.message ?? status.error))}</Alert>
    }
    if (!data) { return null }

    const counts = _.countBy(data.locations, l => l.state)
    const countText = (["plain", "old_key", "unreadable"] as const)
        .filter(s => counts[s])
        .map(s => L.states[s].replace("{count}", String(counts[s])))
        .join(ListSeparator())
    const keyring = data.keyring
    // "Encrypt now": when there is something to rewrite (plaintext, previous-key ciphertext), or previous keys are still in the keyring
    // (cleanup, or checking KZ_CONFIG_KEY_PREVIOUS)
    const canEncrypt = keyring !== null && (counts.plain > 0 || counts.old_key > 0 || keyring.key_ids.length > 1)
    const canRekey = keyring?.source === "file" && !!keyring.current_key_id
    const busyIcon = busy ? <CircularProgress size={14} /> : undefined
    const keyText = data.keyring === null ? L.key_unreadable
        : data.keyring.current_key_id ? L.key_id.replace("{id}", data.keyring.current_key_id)
        : L.key_none

    return (
        <Box style={styles.body}>
            {data.encryption ? (
                <Alert severity={counts.unreadable ? "error" : data.locations.length ? "warning" : "success"} icon={<Icon.SecretEncrypted />}>
                    <Box style={styles.body}>
                        <Typography variant="body2">{L.on.replace("{key}", keyText)}</Typography>
                        {countText && <Typography variant="body2">{countText}</Typography>}
                        {data.locations.length > 0 && data.locations.length <= MAX_LOCATIONS && (
                            <Box component="ul" style={styles.locations}>
                                {data.locations.map(l => (
                                    <li key={`${l.file}:${l.path}`}>{`${l.file}  ${l.path}  ${L.state_labels[l.state]}${l.key_id ? ` (${l.key_id})` : ""}`}</li>
                                ))}
                            </Box>
                        )}
                        {counts.unreadable > 0 && <Typography variant="caption" sx={{ whiteSpace: "pre-line" }}>{L.unreadable_hint}</Typography>}
                        {keyring?.source === "env" && <Typography variant="caption">{keyring.key_ids.length > 1 ? L.env_previous : L.env_rotate}</Typography>}
                        {(canEncrypt || canRekey) && (
                            <Box style={styles.buttons}>
                                {canEncrypt && (
                                    <Button size="small" variant="outlined" color="inherit" disabled={busy} startIcon={busyIcon} onClick={() => void run("encrypt")}>
                                        {L.encrypt}
                                    </Button>
                                )}
                                {canRekey && (
                                    <Button size="small" variant="outlined" color="inherit" disabled={busy} startIcon={busyIcon} onClick={() => void run("rekey")}>
                                        {L.rekey}
                                    </Button>
                                )}
                            </Box>
                        )}
                    </Box>
                </Alert>
            ) : (
                <Alert severity="info" icon={<Icon.SecretPlain />}>
                    <Box style={styles.body}>
                        <Typography variant="body2">{L.off}</Typography>
                        <Box>
                            <Button size="small" variant="outlined" color="inherit" disabled={busy} startIcon={busyIcon} onClick={() => void enable()}>
                                {L.enable}
                            </Button>
                        </Box>
                    </Box>
                </Alert>
            )}
            {keyring?.on_container_layer && <Alert severity="warning">{L.key_on_container_layer}</Alert>}
            {outcome && <EnableOutcomeAlert outcome={outcome} busy={busy} onRetry={() => void enable(true)} onClose={() => setOutcome(undefined)} />}
            {action && <ActionOutcomeAlert outcome={action} onClose={() => setAction(undefined)} />}
        </Box>
    )
}

/** Result of "Encrypt now" / "Rotate the key": files that could not be written, previous keys deleted and previous keys kept */
const ActionOutcomeAlert = ({ outcome, onClose }: { outcome: ActionOutcome, onClose: () => void }) => {
    const { settings: { config_secrets: L } } = useSetupLocale()
    if (!outcome.ok) {
        const known = (L.errors as AnyObject<string>)[outcome.reason]
        const failed = outcome.kind === "rekey" ? L.errors.rekey_failed : L.errors.encrypt_failed
        return <Alert severity="error" onClose={onClose} sx={{ whiteSpace: "pre-line" }}>{known ?? failed.replace("{reason}", outcome.reason)}</Alert>
    }
    const { files, removed_key_ids: removed = [], kept_key_ids: kept = [] } = outcome.result
    const notWritable = files.filter(f => f.status === "not_writable").map(f => f.file)
    const stopped = outcome.kind === "rekey" && outcome.result.stopped
    return (
        <Alert severity={notWritable.length || kept.length || stopped ? "warning" : "success"} onClose={onClose}>
            <Box style={styles.body}>
                <Typography variant="body2" sx={{ whiteSpace: "pre-line" }}>
                    {outcome.kind === "rekey" ? L.rekeyed.replace("{new}", outcome.result.new_key_id).replace("{old}", outcome.result.old_key_id) : L.encrypted}
                </Typography>
                {stopped && <Typography variant="body2" sx={{ whiteSpace: "pre-line" }}>{L.rekey_stopped}</Typography>}
                {notWritable.length > 0 && <Typography variant="body2">{L.not_writable.replace("{files}", notWritable.join(ListSeparator()))}</Typography>}
                {removed.length > 0 && <Typography variant="body2">{L.removed_keys.replace("{ids}", removed.join(ListSeparator()))}</Typography>}
                {kept.length > 0 && <Typography variant="body2">{L.kept_keys.replace("{ids}", kept.join(ListSeparator()))}</Typography>}
            </Box>
        </Alert>
    )
}

/** Result of "Turn on encryption". If tile-server could not be told, shows what to do on the tile-server side */
const EnableOutcomeAlert = ({ outcome, busy, onRetry, onClose }: { outcome: EnableOutcome, busy: boolean, onRetry: () => void, onClose: () => void }) => {
    const { settings: { config_secrets: L } } = useSetupLocale()
    if (!outcome.ok) {
        const known = (L.errors as AnyObject<string>)[outcome.reason]
        return <Alert severity="error" onClose={onClose} sx={{ whiteSpace: "pre-line" }}>{known ?? L.errors.failed.replace("{reason}", outcome.reason)}</Alert>
    }
    const { files, tile_server: tile } = outcome.result
    const notWritable = files.filter(f => f.status === "not_writable").map(f => f.file)
    const tileOk = tile.status === "written" || tile.status === "already"
    return (
        <Alert severity={notWritable.length || !tileOk ? "warning" : "success"} onClose={onClose}>
            <Box style={styles.body}>
                <Typography variant="body2">{L.enabled}</Typography>
                {notWritable.length > 0 && <Typography variant="body2">{L.not_writable.replace("{files}", notWritable.join(ListSeparator()))}</Typography>}
                {tile.status === "unavailable" && <Typography variant="body2">{L.tile_unavailable}</Typography>}
                {tile.status === "failed" && (
                    <>
                        <Typography variant="body2" sx={{ whiteSpace: "pre-line" }}>{L.tile_failed.replace("{reason}", tile.reason)}</Typography>
                        <Box>
                            <Button size="small" variant="outlined" color="inherit" disabled={busy} startIcon={busy ? <CircularProgress size={14} /> : undefined} onClick={onRetry}>
                                {L.tile_retry}
                            </Button>
                        </Box>
                    </>
                )}
                {tileOk && tile.files.some(f => f.status === "not_writable") && <Typography variant="body2">{L.tile_not_writable}</Typography>}
            </Box>
        </Alert>
    )
}
