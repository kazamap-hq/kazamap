// GitHub REST calls used by the pack repository's CI tools (gate.mjs, sign_gate.mjs, ai_review.mjs). Depends on Node only.
// The token is the GITHUB_TOKEN environment variable (the workflow job's). The repository is GITHUB_REPOSITORY (owner/name)
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const API = process.env.GITHUB_API_URL ?? "https://api.github.com"
const ARTIFACT_MAX = 64 * 1024 * 1024

export const Repo = () => {
    const r = process.env.GITHUB_REPOSITORY ?? ""
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(r)) { throw new Error("GITHUB_REPOSITORY is not set") }
    return r
}

/** Calls REST (returns JSON; null for 204). Throws on failure */
export const Gh = async (method, p, body) => {
    const res = await fetch(`${API}${p}`, {
        method,
        headers: {
            accept: "application/vnd.github+json",
            authorization: `Bearer ${process.env.GITHUB_TOKEN ?? ""}`,
            "x-github-api-version": "2022-11-28",
            ...body ? { "content-type": "application/json" } : {},
        },
        body: body ? JSON.stringify(body) : undefined,
        redirect: "follow",
    })
    if (!res.ok) { throw new Error(`${method} ${p}: ${res.status} ${(await res.text()).slice(0, 300)}`) }
    return res.status === 204 ? null : res.json()
}

/** Reads all pages (up to max entries; truncated if more) */
export const GhAll = async (p, max = 3000) => {
    const out = []
    for (let page = 1; out.length < max; page++) {
        const items = await Gh("GET", `${p}${p.includes("?") ? "&" : "?"}per_page=100&page=${page}`)
        const list = Array.isArray(items) ? items : []
        out.push(...list)
        if (list.length < 100) { return { items: out, truncated: false } }
    }
    return { items: out.slice(0, max), truncated: true }
}

/**
 * Extracts a run's artifact (name) into a temp directory and returns its location (null if absent).
 * The files in it were written by the judging job (pack-judge.yml). SECURITY (CI gate): callers must not read the artifact of a PR that changed .github/
 */
export const DownloadArtifact = async (runId, name) => {
    const { artifacts } = await Gh("GET", `/repos/${Repo()}/actions/runs/${runId}/artifacts?per_page=100`)
    const a = (artifacts ?? []).find(x => x.name === name && !x.expired)
    if (!a) { return null }
    const res = await fetch(a.archive_download_url, { headers: { authorization: `Bearer ${process.env.GITHUB_TOKEN ?? ""}` }, redirect: "follow" })
    if (!res.ok) { throw new Error(`artifact ${name}: ${res.status}`) }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kz-artifact-"))
    const zip = path.join(dir, "a.zip")
    fs.writeFileSync(zip, Buffer.from(await res.arrayBuffer()))
    const out = path.join(dir, "out")
    fs.mkdirSync(out)
    // -j: flatten, dropping directories (so names cannot write elsewhere)
    execFileSync("unzip", ["-q", "-j", "-o", zip, "-d", out])
    // Regular files only (no symbolic links pointing to /proc/self/environ etc.), up to 64 MiB in total
    let total = 0
    for (const f of fs.readdirSync(out)) {
        const st = fs.lstatSync(path.join(out, f))
        if (!st.isFile()) { throw new Error(`artifact ${name}: ${f} is not a regular file`) }
        total += st.size
    }
    if (total > ARTIFACT_MAX) { throw new Error(`artifact ${name}: larger than ${ARTIFACT_MAX} bytes`) }
    return out
}

/** Reads JSON from the artifact (null if missing or unreadable) */
export const ReadJson = (dir, name) => {
    try { return JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) } catch { return null }
}
