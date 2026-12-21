import UseApiManager from "@_manager/api"
import { type ShareUserCandidate, SHARE_CANDIDATE_MIN_LENGTH } from "kazamap-shared/types/shares"
import { useEffect, useState } from "react"

// Candidates for sharing: users matching part of a name or email (from 2 characters, GET /shares/users), and recently shared users
// (up to 10 in localStorage). Used by the share dialog (share/dialog.tsx).

const RECENT_KEY = "kazamap.share.recent"
const RECENT_MAX = 10

export type Candidate = Pick<ShareUserCandidate, "uid" | "display_name" | "email">
export const candidateName = (c: Candidate) => c.display_name || c.email || c.uid

export const loadRecent = (): Candidate[] => {
    try {
        const v = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]") as Candidate[]
        return Array.isArray(v) ? v.filter(c => c && typeof c.uid === "string").slice(0, RECENT_MAX) : []
    } catch {
        return []
    }
}
export const rememberRecent = (people: Candidate[]) => {
    try {
        const uids = new Set(people.map(p => p.uid))
        const next = [...people, ...loadRecent().filter(c => !uids.has(c.uid))].slice(0, RECENT_MAX)
        localStorage.setItem(RECENT_KEY, JSON.stringify(next))
    } catch {
        // Sharing goes on even if the recent list cannot be stored
    }
}

/** Searches candidates from the input (from 2 characters, after 250 ms). Recent users while there is nothing to search (short or empty) */
export const useCandidateSearch = (input: string) => {
    const { GetRows } = UseApiManager()
    const q = input.trim()
    const searchable = q.length >= SHARE_CANDIDATE_MIN_LENGTH
    const [foundFor, setFoundFor] = useState<{ q: string, rows: Candidate[] } | null>(null)
    useEffect(() => {
        if (!searchable) { return }
        const timer = setTimeout(() => {
            GetRows<ShareUserCandidate>("shares/users", { q }).then(rows => setFoundFor({ q, rows: rows ?? [] })).catch(() => setFoundFor({ q, rows: [] }))
        }, 250)
        return () => clearTimeout(timer)
    }, [q, searchable, GetRows])
    const found = searchable && foundFor?.q === q ? foundFor.rows : []
    return { searchable, options: searchable ? found : loadRecent() }
}
