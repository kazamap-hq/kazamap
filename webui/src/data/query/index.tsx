import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { ReactNode } from "react"

// Server state cache (e.g. per-block caching of the grid).
// Independent of other providers, so it goes first in ComposeProvider (letting AppData and others use useQuery).
// - refetchOnWindowFocus: the grid accepts being slightly stale until the refresh button is pressed, so no refetch on focus.
// - retry: permission and timeout failures repeat identically, so retry only once.
const queryClient = new QueryClient({
    defaultOptions: {
        queries: {
            refetchOnWindowFocus: false,
            retry: 1,
        },
    },
})

/** Provides the shared react-query client. */
export const QueryProvider = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
)
