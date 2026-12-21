// Check before the signing job (the template's sign.yml). Never runs PR code (only reads the GitHub API).
// Checks that every commit from the previously signed version (tag v*) to the current main came from a merged PR, and that the PR's
// last head has a success for the gate's check (check-run) kazamap/risk (L0, L1, or L2 and up approved by a core reviewer; gate.mjs).
// Exits 1 otherwise.
// Without a previous signature tag (the first signing), the initial import did not go through a PR, so PRs are not checked
// (the sign environment's approval means a core reviewer checks it by hand).
//
//   node plugin-api/ci/sign_gate.mjs <current SHA> [<previous signature tag>]
// SECURITY (pack signatures): only reviewed changes may be signed. When changing: keep every commit tied to a merged PR with a passing gate.
import { pathToFileURL } from "node:url"
import { Gh, Repo } from "./github.mjs"
import { STATUS_CONTEXT } from "./gate.mjs"

/** The GitHub Actions App (same as the ruleset's integration_id) */
export const GITHUB_ACTIONS_APP_ID = 15368

/**
 * Whether the last kazamap/risk created by GitHub Actions in the check-run list is completed with success.
 * Check-runs can only be created by GitHub Apps (not with a person's PAT). Which workflow created one cannot be told apart, so this assumes
 * a ruleset blocks creating branches other than main and tags (so only main's workflows run in the repository; see 3b and 4 in the README)
 */
export const RiskApproved = checkRuns => {
    const mine = checkRuns
        .filter(c => c.name === STATUS_CONTEXT && c.app?.id === GITHUB_ACTIONS_APP_ID)
        .sort((a, b) => b.id - a.id)
    return mine.length > 0 && mine[0].status === "completed" && mine[0].conclusion === "success"
}

const main = async () => {
    const [head, prevTag] = process.argv.slice(2)
    if (!/^[0-9a-f]{40}$/.test(head ?? "")) { throw new Error("usage: sign_gate.mjs <sha> [<previous tag>]") }
    const repo = Repo()
    if (!prevTag) {
        console.log("[sign-gate] no previous signed version: the first signature relies on the sign environment's approval by a core reviewer")
        return
    }
    const cmp = await Gh("GET", `/repos/${repo}/compare/${encodeURIComponent(prevTag)}...${head}?per_page=100`)
    if (cmp.status !== "ahead" && cmp.status !== "identical") { throw new Error(`${head} is not ahead of ${prevTag} (${cmp.status})`) }
    if (cmp.total_commits > (cmp.commits ?? []).length) { throw new Error(`too many commits since ${prevTag} (${cmp.total_commits}); sign more often`) }
    const bad = []
    const checked = new Map()
    for (const c of cmp.commits ?? []) {
        const pulls = (await Gh("GET", `/repos/${repo}/commits/${c.sha}/pulls`)).filter(p => p.merged_at && p.base?.repo?.full_name === repo)
        if (!pulls.length) { bad.push(`${c.sha.slice(0, 12)} is not from a merged pull request`); continue }
        for (const p of pulls) {
            if (checked.has(p.number)) { continue }
            const res = await Gh("GET", `/repos/${repo}/commits/${p.head.sha}/check-runs?check_name=${encodeURIComponent(STATUS_CONTEXT)}&filter=all&per_page=100`)
            // The gate runs on anyone's review, so there can be more than 100. If they cannot all be read the last one could be missed, so it does not pass
            const runs = res.check_runs ?? []
            if (res.total_count > runs.length) { bad.push(`#${p.number} has too many ${STATUS_CONTEXT} check runs (${res.total_count}) to read`); checked.set(p.number, false); continue }
            const ok = RiskApproved(runs)
            checked.set(p.number, ok)
            if (!ok) { bad.push(`#${p.number} was merged without ${STATUS_CONTEXT} success on its head ${p.head.sha.slice(0, 12)}`) }
        }
    }
    if (bad.length) {
        for (const b of bad) { console.error(`[sign-gate] ${b}`) }
        process.exit(1)
    }
    console.log(`[sign-gate] ${cmp.commits?.length ?? 0} commit(s) from ${checked.size} pull request(s) since ${prevTag}: all passed ${STATUS_CONTEXT}`)
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
    main().catch(e => { console.error(`[sign-gate] ${e.message}`); process.exit(1) })
}
