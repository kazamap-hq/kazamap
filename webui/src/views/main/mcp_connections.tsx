import { GRID_AUTO_HEIGHT_STYLE } from "@_components/grid_styles"
import { getDialog } from "@_components/useDialog"
import UseApiManager from "@_manager/api"
import { useMyPageLocale } from "@_src/locales/helper"
import * as Icon from "@_resources/icons"
import { KazamapGrid, type KazamapColumnDef } from "@kazamap/grid"
import { Alert, Box, Button, LinearProgress, Stack, TextField, Typography } from "@mui/material"
import { useQuery } from "@tanstack/react-query"
import type { McpOauthConnection } from "kazamap-shared/types/mcp_oauth"
import { useEffect, useMemo, useState } from "react"
import { CopyText } from "./api_keys"
import { FormatDateTime } from "./users/api"

// Connected AI clients (MCP OAuth connections), a section of My account (my_page.tsx).
//   List (GET /auth/mcp_connections), disconnect one (DELETE /auth/mcp_connection/:uid), disconnect all (DELETE /auth/mcp_connections).
//   Connecting is done from the AI client (put the /api/mcp URL into the connector settings); this panel only shows that URL.
//   The URL is mcp_oauth.resource of GET /ai/info (the api's resource based on public_url; it can differ from the origin now open).
//   When connecting is not possible (resource is null), only the remaining connections and disconnecting are shown.

/** My account section listing the AI clients connected over MCP OAuth. resource is the URL to give to the client (null if not available). */
export const McpConnectionsPanel = ({ resource, onNotice }: { resource: string | null, onNotice: (text: string) => void }) => {
    const LPage = useMyPageLocale()
    const L = LPage.mcp
    const { GetRows, Delete } = UseApiManager()
    const list = useQuery({
        queryKey: ["auth", "mcp_connections"],
        queryFn: () => GetRows<McpOauthConnection>("auth/mcp_connections"),
    })
    const [error, setError] = useState<string>()
    const [copied, setCopied] = useState(false)
    // Reset "Copied" after a short while
    useEffect(() => {
        if (!copied) { return }
        const timer = window.setTimeout(() => setCopied(false), 2000)
        return () => window.clearTimeout(timer)
    }, [copied])

    const nameOf = (c: McpOauthConnection) => c.client_name || L.unnamed

    const columns = useMemo<KazamapColumnDef<McpOauthConnection>[]>(() => [
        { id: "client", accessorFn: c => c.client_name ?? "", header: L.columns.client, size: 160, wrap: true, cell: ({ row }) => row.original.client_name || L.unnamed },
        // The name is self-declared, so the redirect host is listed next to it to tell clients apart (same idea as the consent screen)
        { id: "redirect_host", accessorFn: c => c.redirect_host, header: L.columns.redirect_host, size: 170, wrap: true, cellStyle: { fontFamily: "monospace" } },
        { id: "role", accessorFn: c => c.role ?? L.role_default, header: L.columns.role, size: 120 },
        {
            id: "write", accessorFn: c => c.sql_write, header: L.columns.write, size: 90,
            cell: ({ row }) => row.original.sql_write
                ? <Typography variant="body2" component="span" color="warning.main">{L.write_on}</Typography>
                : L.write_off,
        },
        { id: "created_at", accessorFn: c => c.created_at, header: L.columns.created_at, size: 130, cell: ({ row }) => FormatDateTime(row.original.created_at) },
        {
            id: "last_used_at", accessorFn: c => c.last_used_at ?? "", header: L.columns.last_used_at, size: 130,
            cell: ({ row }) => row.original.last_used_at ? FormatDateTime(row.original.last_used_at) : L.never_used,
        },
    ], [L])

    const disconnect = async (c: McpOauthConnection) => {
        setError(undefined)
        const text = L.disconnect_confirm.replace("{name}", nameOf(c)).replace("{host}", c.redirect_host)
        if (!await getDialog().confirm(text, { okLabel: L.disconnect_ok, okProps: { color: "error" } })) { return }
        try {
            await Delete(`auth/mcp_connection/${encodeURIComponent(c.uid)}`)
            onNotice(L.disconnected)
        } catch (e) {
            console.error("[McpConnections]", "disconnect", e)
            setError(L.disconnect_failed)
        }
        void list.refetch()
    }

    const disconnectAll = async () => {
        setError(undefined)
        if (!await getDialog().confirm(L.disconnect_all_confirm, { okLabel: L.disconnect_all_ok, okProps: { color: "error" } })) { return }
        try {
            await Delete("auth/mcp_connections")
            onNotice(L.disconnected)
        } catch (e) {
            console.error("[McpConnections]", "disconnect all", e)
            setError(L.disconnect_failed)
        }
        void list.refetch()
    }

    return (
        <Box sx={{ position: "relative" }}>
            {list.isFetching && <LinearProgress sx={{ position: "absolute", top: 0, left: 0, right: 0 }} />}
            <Stack spacing={2.5} sx={{ pt: 1 }}>
                {!resource && <Alert severity="info">{L.not_allowed}</Alert>}
                {resource && <Stack spacing={1}>
                    <Typography variant="body2" color="text.secondary">{L.connect_hint}</Typography>
                    <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
                        <TextField
                            value={resource}
                            size="small"
                            fullWidth
                            slotProps={{ input: { readOnly: true, sx: { fontFamily: "monospace" } } }}
                            onFocus={e => e.target.select()}
                        />
                        <Button startIcon={<Icon.Copy />} onClick={() => void CopyText(resource).then(setCopied)} sx={{ flexShrink: 0 }}>
                            {copied ? L.copied : L.copy}
                        </Button>
                    </Stack>
                </Stack>}
                {list.isError && <Alert severity="error">{L.load_failed}</Alert>}
                {error && <Alert severity="error" onClose={() => setError(undefined)}>{error}</Alert>}
                {list.data && list.data.length === 0 && <Typography variant="body2" color="text.secondary">{L.empty}</Typography>}
                {list.data && list.data.length > 0 && (
                    <>
                        <KazamapGrid
                            mode="entity"
                            data={list.data}
                            columns={columns}
                            getRowId={c => c.uid}
                            rowActions={[{ id: "disconnect", label: L.disconnect, icon: <Icon.Close fontSize="small" />, danger: true, onClick: c => void disconnect(c) }]}
                            toolbar={false}
                            enableFloatingFilter={false}
                            enableColumnsToolPanel={false}
                            virtualized={false}
                            style={GRID_AUTO_HEIGHT_STYLE}
                            aria-label={LPage.sections.mcp.title}
                        />
                        {list.data.length > 1 && (
                            <Box>
                                <Button color="error" onClick={() => void disconnectAll()}>{L.disconnect_all}</Button>
                            </Box>
                        )}
                    </>
                )}
            </Stack>
        </Box>
    )
}
