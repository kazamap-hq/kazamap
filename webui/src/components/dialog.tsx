import {
    Button,
    CircularProgress,
    Dialog,
    DialogActions,
    DialogContent,
    DialogContentText,
    DialogTitle,
    LinearProgress,
    TextField,
    type ButtonProps,
    type TextFieldProps,
} from "@mui/material"
import {
    createContext,
    useCallback,
    useEffect,
    useMemo,
    useReducer,
    useRef,
    type PropsWithChildren,
} from "react"
import Draggable from "react-draggable"
import { setDialogAPI } from "./useDialog"
import { useDialogLocale } from "@_src/locales/helper"

// Promise-based alert / confirm / prompt / progress dialogs (MUI). DialogProvider renders the queued dialogs one at a time; callers use them through useDialog.ts.
// ---------------------------------------------------------------------------
// Public option types
// ---------------------------------------------------------------------------

export type AlertOptions = {
    title?: string
    /** With error, the default title becomes "Error" (an alert that reports a failure). */
    severity?: "error"
    okLabel?: string
    okProps?: ButtonProps
}

export type ConfirmOptions = {
    title?: string
    okLabel?: string
    okProps?: ButtonProps
    cancelLabel?: string
    cancelProps?: ButtonProps
}

export type PromptOptions = {
    title?: string
    defaultValue?: string
    inputProps?: TextFieldProps
    okLabel?: string
    okProps?: ButtonProps
    cancelLabel?: string
    cancelProps?: ButtonProps
}

export type ProgressOptions = {
    title?: string
    /** circular or bar. Defaults to circular. */
    variant?: "circular" | "bar"
    /** Callback when a cancel button is shown. */
    onCancel?: () => void
    cancelLabel?: string
    cancelProps?: ButtonProps
}

export type ProgressHandle = {
    /** Updates the progress value (0-100) and the message. */
    update: (value?: number, message?: string) => void
    /** Closes the dialog. */
    close: () => void
    /** Promise that waits until the dialog is cancelled. */
    wait: Promise<boolean>
}

export type DialogAPI = {
    /** Alert dialog with OK only. */
    alert: (message: string, opts?: AlertOptions) => Promise<true>
    /** OK / Cancel confirm dialog. Resolves true on OK. */
    confirm: (message: string, opts?: ConfirmOptions) => Promise<boolean>
    /** Text input dialog. Resolves null on cancel. */
    prompt: (message: string, opts?: PromptOptions) => Promise<string | null>
    /** Shows a progress dialog and returns the control handle. */
    progress: (message: string, opts?: ProgressOptions) => ProgressHandle
}

// ---------------------------------------------------------------------------
// Internal state
// ---------------------------------------------------------------------------

type DialogEntry =
    | { kind: "alert";    message: string; opts: AlertOptions;    resolve: (ok: true) => void }
    | { kind: "confirm";  message: string; opts: ConfirmOptions;  resolve: (ok: boolean) => void }
    | { kind: "prompt";   message: string; opts: PromptOptions;   resolve: (value: string | null) => void }
    | { kind: "progress"; message: string; opts: ProgressOptions; resolve: (cancelled: boolean) => void }

type State = {
    queue: DialogEntry[]
    progressValue?: number
    progressMessage?: string
}

type Action =
    | { type: "push";           entry: DialogEntry }
    | { type: "shift" }
    | { type: "updateProgress"; value?: number; message?: string }

function reducer(state: State, action: Action): State {
    switch (action.type) {
        case "push":
            return { ...state, queue: [...state.queue, action.entry] }
        case "shift":
            return { ...state, queue: state.queue.slice(1), progressValue: undefined, progressMessage: undefined }
        case "updateProgress":
            return { ...state, progressValue: action.value, progressMessage: action.message }
    }
}

// ---------------------------------------------------------------------------
// Context (only inside the Provider; from outside go through useDialog.ts)
// ---------------------------------------------------------------------------

const DialogContext = createContext<{ state: State } | undefined>(undefined)

// ---------------------------------------------------------------------------
// Subcomponents
// ---------------------------------------------------------------------------

const DraggableDialog = ({
    id,
    children,
}: {
    id: string
    children: React.ReactNode
}) => {
    const nodeRef = useRef<HTMLDivElement>(null)
    return (
        <Draggable handle={`#${id}`} nodeRef={nodeRef as React.RefObject<HTMLElement>}>
            <div ref={nodeRef} style={{ position: "absolute" }}>
                {children}
            </div>
        </Draggable>
    )
}

const AlertDialogView = ({
    entry,
    onClose,
}: {
    entry: Extract<DialogEntry, { kind: "alert" }>
    onClose: () => void
}) => {
    const titleId = "dialog-alert-title"
    const onOk = useCallback(() => {
        entry.resolve(true)
        onClose()
    }, [entry, onClose])
    const L = useDialogLocale()

    return (
        <DraggableDialog id={titleId}>
            {/* Escape and a click on the backdrop act as OK */}
            <Dialog open onClose={onOk}>
                <DialogTitle id={titleId}>{entry.opts.title ?? (entry.opts.severity === "error" ? L.title.error : L.title.default)}</DialogTitle>
                <DialogContent>
                    <DialogContentText>{entry.message}</DialogContentText>
                </DialogContent>
                <DialogActions>
                    <Button onClick={onOk} variant="contained" {...entry.opts.okProps}>
                        {entry.opts.okLabel ?? L.buttons.ok}
                    </Button>
                </DialogActions>
            </Dialog>
        </DraggableDialog>
    )
}

const ConfirmDialogView = ({
    entry,
    onClose,
}: {
    entry: Extract<DialogEntry, { kind: "confirm" }>
    onClose: () => void
}) => {
    const titleId = "dialog-confirm-title"
    const onOk = useCallback(() => {
        entry.resolve(true)
        onClose()
    }, [entry, onClose])
    const onCancel = useCallback(() => {
        entry.resolve(false)
        onClose()
    }, [entry, onClose])
    const L = useDialogLocale()

    return (
        <DraggableDialog id={titleId}>
            {/* Escape and a click on the backdrop cancel */}
            <Dialog open onClose={onCancel}>
                <DialogTitle id={titleId}>{entry.opts.title ?? L.title.default}</DialogTitle>
                <DialogContent>
                    {/* Keep line breaks and wrap long URLs (the user checks this before opening a link in an AI reply) */}
                    <DialogContentText sx={{ whiteSpace: "pre-line", overflowWrap: "anywhere" }}>{entry.message}</DialogContentText>
                </DialogContent>
                <DialogActions>
                    <Button onClick={onCancel} {...entry.opts.cancelProps}>
                        {entry.opts.cancelLabel ?? L.buttons.cancel}
                    </Button>
                    <Button onClick={onOk} variant="contained" {...entry.opts.okProps}>
                        {entry.opts.okLabel ?? L.buttons.ok}
                    </Button>
                </DialogActions>
            </Dialog>
        </DraggableDialog>
    )
}

const PromptDialogView = ({
    entry,
    onClose,
}: {
    entry: Extract<DialogEntry, { kind: "prompt" }>
    onClose: () => void
}) => {
    const titleId = "dialog-prompt-title"
    const valueRef = useRef<string>(entry.opts.defaultValue ?? "")

    const onOk = useCallback(() => {
        entry.resolve(valueRef.current)
        onClose()
    }, [entry, onClose])
    const onCancel = useCallback(() => {
        entry.resolve(null)
        onClose()
    }, [entry, onClose])
    const L = useDialogLocale()

    return (
        <DraggableDialog id={titleId}>
            {/* Escape cancels. A click on the backdrop does not close it (typed text is not lost) */}
            <Dialog open onClose={(_, reason) => { if (reason === "escapeKeyDown") { onCancel() } }}>
                <DialogTitle id={titleId}>{entry.opts.title ?? L.title.prompt}</DialogTitle>
                <DialogContent>
                    {entry.message && (
                        <DialogContentText sx={{ mb: 1 }}>{entry.message}</DialogContentText>
                    )}
                    <TextField
                        autoFocus
                        fullWidth
                        defaultValue={entry.opts.defaultValue ?? ""}
                        onChange={e => { valueRef.current = e.target.value }}
                        onKeyDown={e => { if (e.key === "Enter") { onOk() } }}
                        {...entry.opts.inputProps}
                    />
                </DialogContent>
                <DialogActions>
                    <Button onClick={onCancel} {...entry.opts.cancelProps}>
                        {entry.opts.cancelLabel ?? L.buttons.cancel}
                    </Button>
                    <Button onClick={onOk} variant="contained" {...entry.opts.okProps}>
                        {entry.opts.okLabel ?? L.buttons.ok}
                    </Button>
                </DialogActions>
            </Dialog>
        </DraggableDialog>
    )
}

const ProgressDialogView = ({
    entry,
    progressValue,
    progressMessage,
    onClose,
}: {
    entry: Extract<DialogEntry, { kind: "progress" }>
    progressValue?: number
    progressMessage?: string
    onClose: () => void
}) => {
    const variant = entry.opts.variant ?? "circular"
    const message = progressMessage ?? entry.message
    const isIndeterminate = progressValue === undefined

    const onCancel = useCallback(() => {
        entry.opts.onCancel?.()
        entry.resolve(true)
        onClose()
    }, [entry, onClose])
    const L = useDialogLocale()

    return (
        // Escape cancels only when cancelling is possible. A click on the backdrop does not close it
        <Dialog open onClose={(_, reason) => { if (entry.opts.onCancel && reason === "escapeKeyDown") { onCancel() } }}>
            <DialogTitle>{entry.opts.title ?? L.title.progress}</DialogTitle>
            <DialogContent sx={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 2, minWidth: 280 }}>
                {message && <DialogContentText sx={{ alignSelf: "flex-start" }}>{message}</DialogContentText>}
                {variant === "circular" && (
                    <CircularProgress
                        variant={isIndeterminate ? "indeterminate" : "determinate"}
                        value={progressValue}
                    />
                )}
                {variant === "bar" && (
                    <LinearProgress
                        variant={isIndeterminate ? "indeterminate" : "determinate"}
                        value={progressValue}
                        sx={{ width: "100%" }}
                    />
                )}
            </DialogContent>
            {entry.opts.onCancel && (
                <DialogActions>
                    <Button onClick={onCancel} {...entry.opts.cancelProps}>
                        {entry.opts.cancelLabel ?? L.buttons.cancel}
                    </Button>
                </DialogActions>
            )}
        </Dialog>
    )
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

export const DialogProvider = ({ children }: PropsWithChildren) => {
    const [state, dispatch] = useReducer(reducer, { queue: [] })

    const shift = useCallback(() => dispatch({ type: "shift" }), [])

    const api = useMemo<DialogAPI>(() => ({
        alert(message, opts = {}) {
            return new Promise<true>(resolve => {
                dispatch({ type: "push", entry: { kind: "alert", message, opts, resolve } })
            })
        },
        confirm(message, opts = {}) {
            return new Promise<boolean>(resolve => {
                dispatch({ type: "push", entry: { kind: "confirm", message, opts, resolve } })
            })
        },
        prompt(message, opts = {}) {
            return new Promise<string | null>(resolve => {
                dispatch({ type: "push", entry: { kind: "prompt", message, opts, resolve } })
            })
        },
        progress(message, opts = {}) {
            let resolveWait!: (cancelled: boolean) => void
            const wait = new Promise<boolean>(r => { resolveWait = r })

            dispatch({
                type: "push",
                entry: {
                    kind: "progress",
                    message,
                    opts,
                    resolve: (cancelled) => { resolveWait(cancelled) },
                },
            })

            return {
                update(value, msg) {
                    dispatch({ type: "updateProgress", value, message: msg })
                },
                close() {
                    resolveWait(false)
                    dispatch({ type: "shift" })
                },
                wait,
            }
        },
    }), [])

    // Install into the singleton outside render (in an effect)
    useEffect(() => {
        setDialogAPI(api)
    }, [api])

    const current = state.queue[0]

    return (
        <DialogContext value={{ state }}>
            {children}
            {current?.kind === "alert"    && <AlertDialogView    entry={current} onClose={shift} />}
            {current?.kind === "confirm"  && <ConfirmDialogView  entry={current} onClose={shift} />}
            {current?.kind === "prompt"   && <PromptDialogView   entry={current} onClose={shift} />}
            {current?.kind === "progress" && (
                <ProgressDialogView
                    entry={current}
                    progressValue={state.progressValue}
                    progressMessage={state.progressMessage}
                    onClose={shift}
                />
            )}
        </DialogContext>
    )
}
