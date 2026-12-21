/**
 * Picks the candidate most preferred by an Accept header (highest q; on a tie, the one listed first in Accept).
 * `type/*` and `*\/*` match the fallback. Returns the fallback if nothing matches. q=0 excludes a type.
 * Substring matching is deliberately not used: with axios's default (`application/json, text/plain, *\/*`) it returned text/plain to clients that want JSON.
 */
export const PreferredMediaType = <T extends string>(accept: string | undefined, candidates: readonly T[], fallback: T): T => {
    if (!accept) { return fallback }
    const entries = accept.split(",").map((part, index) => {
        const [type, ...params] = part.trim().toLowerCase().split(";").map(s => s.trim())
        const q = Number(params.find(p => p.startsWith("q="))?.slice(2) ?? "1")
        return { type, q: Number.isFinite(q) ? q : 1, index }
    }).filter(e => e.type)
    let best: { type: T, q: number, index: number } | null = null
    for (const c of candidates) {
        const [main] = c.split("/")
        const hit = entries.find(e => e.type === c) ?? entries.find(e => e.type === `${main}/*`) ?? entries.find(e => e.type === "*/*")
        if (!hit || hit.q <= 0) { continue }
        // Prefer explicitly listed types (a match through `*\/*` alone counts as the fallback)
        const specific = hit.type === c
        const score = { type: specific ? c : fallback, q: hit.q, index: specific ? hit.index : Number.MAX_SAFE_INTEGER }
        if (!best || score.q > best.q || (score.q === best.q && score.index < best.index)) { best = score }
    }
    return best?.type ?? fallback
}
