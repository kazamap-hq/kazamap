// The pack repository's gate. Run by the template's review.yml on workflow_run
// (never runs or checks out PR code; reads only the GitHub API and the artifact of the judging job pack-judge).
//
//   1. Finds the PR and checks that its current head is the run's head (does nothing for a stale run)
//   2. Reads the PR's changed files through the API (compare pinned to the current head SHA). If it touches .github/, CODEOWNERS or
//      .gitattributes (at any depth), the level is L4 (the PR could rewrite the judging workflow, so the artifact is not trusted).
//      Otherwise the level is from the judging artifact (level in check.json; L4 without a base)
//   3. Replaces the label risk/L0 - risk/L4 (a hint for reviewers; the protection is the check in 4, not the label)
//   4. Sets the check (check-run) kazamap/risk: judging failed -> failure / L0, L1 -> success / L2 and up -> success if a core reviewer
//      (reviewers.json) approved the current head, otherwise left in_progress. A ruleset makes this check required (plugin-api/ci/README.md).
//      Not a commit status (Statuses API), because statuses can also be set with a person's PAT, and it is unclear whether a ruleset's
//      integration_id can restrict them (check-runs can only be created by GitHub Apps). Just before setting it, the PR's head is read
//      again, and nothing is set if it moved
//
//   node plugin-api/ci/gate.mjs          (reads the workflow_run in GITHUB_EVENT_PATH; GITHUB_TOKEN needs pull-requests: write, checks: write, actions: read)
// SECURITY (CI gate): this check is what blocks merging unreviewed L2+ changes. When changing: never trust the artifact of a PR that
// touches privileged paths, and only count approvals of the current head.
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { DownloadArtifact, Gh, GhAll, ReadJson, Repo } from "./github.mjs"

const here = path.dirname(fileURLToPath(import.meta.url))
export const STATUS_CONTEXT = "kazamap/risk"
export const JUDGE_WORKFLOW_FILE = ".github/workflows/check.yml"
export const JUDGE_ARTIFACT = "pack-judge"
export const PING_ARTIFACT = "pr-ref"

/** Files through which a PR could rewrite the judging workflow (touching one makes it L4 and the artifact is not trusted) */
export const IsPrivilegedPath = p => p.startsWith(".github/") || p === "CODEOWNERS" || p === "docs/CODEOWNERS"
    // .gitattributes at any depth can change export-ignore and eol for git archive (the signed contents)
    || p === ".gitattributes" || p.endsWith("/.gitattributes")

/**
 * The gate's decision (a pure function; harness/ci_gate_cases.ts runs cases through it).
 *   judgePassed: whether the judging job passed; level: the artifact's level (null = no base); privileged: whether the PR touched .github/ etc.;
 *   truncated: whether the changed files could not all be read; approvedBy: core reviewers who approved the current head (empty if none)
 */
export const DecideGate = ({ judgePassed, level, privileged, truncated, approvedBy }) => {
    const lv = privileged || truncated || level === null || level === undefined || !Number.isInteger(level) || level < 0 || level > 4 ? 4 : level
    const why = privileged ? "changes .github/ or CODEOWNERS" : truncated ? "too many changed files to read" : level === null || level === undefined ? "no base to compare with" : ""
    if (!judgePassed) { return { level: lv, state: "failure", description: "The pack check failed" } }
    if (lv <= 1) { return { level: lv, state: "success", description: `L${lv}: a pack maintainer can merge` } }
    if (approvedBy.length) { return { level: lv, state: "success", description: `L${lv}: approved by ${approvedBy.join(", ")}` } }
    return { level: lv, state: "pending", description: `L${lv}${why ? ` (${why})` : ""}: needs a core reviewer's approval` }
}

/** Core reviewers who approved the current head (decided by each person's last approval or change request; approvals of older heads do not count) */
export const ApprovedBy = (reviews, coreReviewers, headSha) => {
    const last = new Map()
    for (const r of reviews) {
        const login = r.user?.login
        if (!login || !coreReviewers.includes(login)) { continue }
        if (!["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(r.state)) { continue }
        last.set(login, r)
    }
    return [...last.values()].filter(r => r.state === "APPROVED" && r.commit_id === headSha).map(r => r.user.login).sort()
}

/** Decision -> check-run (L2 and up waiting for approval is not completed, so the required check does not pass) */
export const CheckRunBody = (decision, headSha, detailsUrl) => ({
    name: STATUS_CONTEXT,
    head_sha: headSha,
    details_url: detailsUrl,
    ...decision.state === "pending"
        ? { status: "in_progress" }
        : { status: "completed", conclusion: decision.state === "success" ? "success" : "failure" },
    output: { title: decision.description.slice(0, 140), summary: decision.description },
})

const main = async () => {
    const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH ?? "", "utf8"))
    const run = event.workflow_run
    if (!run) { throw new Error("not a workflow_run event") }
    const repo = Repo()
    const { coreReviewers } = JSON.parse(fs.readFileSync(path.join(here, "reviewers.json"), "utf8"))

    // 1. The PR (the number in the artifact is not trusted; the PR's head from the API must equal the run's head)
    const isJudge = run.path === JUDGE_WORKFLOW_FILE
    const refDir = await DownloadArtifact(run.id, isJudge ? JUDGE_ARTIFACT : PING_ARTIFACT)
    const prNumber = Number((refDir && (ReadJson(refDir, "meta.json") ?? ReadJson(refDir, "pr.json")))?.pr)
    if (!Number.isInteger(prNumber) || prNumber <= 0) { console.log("[gate] no pull request for this run; nothing to do"); return }
    const pr = await Gh("GET", `/repos/${repo}/pulls/${prNumber}`)
    if (pr.head.sha !== run.head_sha) { console.log(`[gate] #${prNumber} has moved on (${pr.head.sha}); nothing to do`); return }
    if (pr.base.repo.full_name !== repo) { throw new Error("the pull request is for another repository") }
    const { default_branch: defaultBranch } = await Gh("GET", `/repos/${repo}`)
    if (pr.base.ref !== defaultBranch) { console.log(`[gate] #${prNumber} is not for ${defaultBranch}; nothing to do`); return }
    const headSha = pr.head.sha

    // 2. Changed files (a PR's files are for whatever head it has when called, so read them with a compare pinned to the head SHA), and the judging run
    const cmp = await Gh("GET", `/repos/${repo}/compare/${encodeURIComponent(defaultBranch)}...${headSha}`)
    const changed = cmp.files ?? []
    // compare returns at most 300 files; the rest are not returned
    const truncated = changed.length >= 300
    const privileged = changed.some(f => IsPrivilegedPath(f.filename) || (f.previous_filename && IsPrivilegedPath(f.previous_filename)))
    const judgeRun = isJudge ? run : (await Gh("GET", `/repos/${repo}/actions/workflows/check.yml/runs?head_sha=${headSha}&event=pull_request&per_page=20`))
        .workflow_runs?.filter(r => r.status === "completed" && r.path === JUDGE_WORKFLOW_FILE)
        .sort((a, b) => b.run_number - a.run_number)[0]
    let level = null
    let judgePassed = false
    if (judgeRun && !privileged && !truncated) {
        const dir = judgeRun.id === run.id ? refDir : await DownloadArtifact(judgeRun.id, JUDGE_ARTIFACT)
        const check = dir ? ReadJson(dir, "check.json") : null
        const meta = dir ? ReadJson(dir, "meta.json") : null
        level = typeof check?.level === "number" ? check.level : null
        judgePassed = judgeRun.conclusion === "success" && meta?.passed === true && meta?.headSha === headSha
    } else if (judgeRun) {
        // For a PR touching .github/, the artifact is not read; only the judging job's conclusion counts (level L4)
        judgePassed = judgeRun.conclusion === "success"
    }

    // 3 and 4 (only approvals whose commit_id is headSha count)
    const reviews = (await GhAll(`/repos/${repo}/pulls/${prNumber}/reviews`)).items
    const decision = DecideGate({ judgePassed, level, privileged, truncated, approvedBy: ApprovedBy(reviews, coreReviewers, headSha) })
    // If something was pushed while reading, set nothing (the new head's run sets it)
    const now = await Gh("GET", `/repos/${repo}/pulls/${prNumber}`)
    if (now.head.sha !== headSha) { console.log(`[gate] #${prNumber} moved on while reading (${now.head.sha}); nothing to do`); return }
    const want = `risk/L${decision.level}`
    for (const l of now.labels ?? []) {
        if (/^risk\/L\d$/.test(l.name) && l.name !== want) { await Gh("DELETE", `/repos/${repo}/issues/${prNumber}/labels/${encodeURIComponent(l.name)}`) }
    }
    if (!(now.labels ?? []).some(l => l.name === want)) { await Gh("POST", `/repos/${repo}/issues/${prNumber}/labels`, { labels: [want] }) }
    await Gh("POST", `/repos/${repo}/check-runs`, CheckRunBody(decision, headSha,
        `${process.env.GITHUB_SERVER_URL ?? "https://github.com"}/${repo}/actions/runs/${process.env.GITHUB_RUN_ID ?? ""}`))
    console.log(`[gate] #${prNumber} ${headSha}: ${want} ${decision.state} — ${decision.description}`)
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
    main().catch(e => { console.error(`[gate] ${e.message}`); process.exit(1) })
}
