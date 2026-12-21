#!/usr/bin/env node
// Checks that quick-compose.html has not drifted. Depends only on node and docker.
//   node installation/customize/check.mjs            ... everything
//   node installation/customize/check.mjs --no-docker ... skips docker compose config
//   node installation/customize/check.mjs --site=<dir> ... also checks the copies in the website repository (kazamap-hq/site) at <dir>
// What it checks:
//   1. Variable names in the item table (the qc-items JSON). to=env must be accepted as ${NAME} by the compose files of stack and tile-server.
//      to=tile, render and api must be names the code of that service reads (they are added in the override environment).
//   2. Output combinations (built-in DB / BYO, with / without render, built-in Valkey / external Redis, advanced settings, KZ_ENV_) are
//      put on a copy of the compose files in a temp directory and must pass docker compose config.
//   3. With --site, the text between the two markers on the 2 website pages equals the source (copying is done by AI; see "Copying the page to the website" in installation/customize/README.md).
import { execFileSync } from "node:child_process"
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import vm from "node:vm"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..")
const SRC = "installation/customize/quick-compose.html"
const SITE = process.argv.find((a) => a.startsWith("--site="))?.slice("--site=".length)
const HP = ["site/ja/start/compose/index.html", "site/en/start/compose/index.html"]
const read = (p) => readFileSync(join(ROOT, p), "utf8")
const html = read(SRC)
const errors = []

// ---- 1. Variable names ----
const SPEC = JSON.parse(html.match(/<script type="application\/json" id="qc-items">([\s\S]*?)<\/script>/)[1])
const stripComments = (y) => y.split("\n").map((l) => l.replace(/(^|\s)#.*$/, "")).join("\n")
const compose = stripComments(read("stack/docker-compose.yaml") + "\n" + read("tile-server/docker-compose.yaml"))
const CODE = { tile: ["tile-server/src"], render: ["render/src"], api: ["api/src", "shared"] }
const sourceOf = (dirs) => dirs.flatMap((d) => walk(join(ROOT, d))).map((f) => readFileSync(f, "utf8")).join("\n")
function walk(dir) {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n)
    if (statSync(p).isDirectory()) return n === "node_modules" || n === "__tests__" ? [] : walk(p)
    return /\.(ts|mts|js|mjs|rs)$/.test(n) && !/\.(test|spec)\./.test(n) ? [p] : []
  })
}
const code = Object.fromEntries(Object.entries(CODE).map(([k, d]) => [k, sourceOf(d)]))
const inCompose = (n) => new RegExp(`\\$\\{${n}[:}-]`).test(compose)
const inCode = (to, n) => new RegExp(`\\b${n}\\b`).test(code[to])

for (const it of SPEC.items.filter((i) => i.env)) {
  if (it.to === "env") {
    if (!inCompose(it.env)) errors.push(`${it.env}: to=env, but the compose files of stack and tile-server do not read \${${it.env}}`)
  } else if (CODE[it.to]) {
    if (!inCode(it.to, it.env)) errors.push(`${it.env}: to=${it.to}, but the name is not in the code of ${CODE[it.to].join(", ")}`)
  } else errors.push(`${it.env}: to=${it.to} is an unknown destination`)
}
// Names the JS writes outside the item table
if (!inCompose("RENDER_URL")) errors.push("RENDER_URL: written to .env when render is left out, but compose does not read it")
if (!inCode("api", "KZ_CONFIG_KEY_AUTOGEN")) errors.push("KZ_CONFIG_KEY_AUTOGEN: the name is not in the api's code")
if (!/KZ_ENV_/.test(code.api)) errors.push("KZ_ENV_: the api's code does not read KZ_ENV_ names")

// ---- 3. Website copies (only with --site) ----
const block = (s) => s.match(/<!-- quick-compose:begin -->[\s\S]*<!-- quick-compose:end -->/)?.[0]
for (const p of SITE ? HP : []) {
  const b = block(readFileSync(join(SITE, p), "utf8"))
  if (!b) errors.push(`${p}: no quick-compose markers`)
  else if (b !== block(html)) errors.push(`${p}: the part between the markers differs from ${SRC} (not copied)`)
}

// ---- 2. Run the combinations through docker compose config ----
if (!process.argv.includes("--no-docker")) {
  const qc = loadPage()
  // Every advanced setting gets a value different from the default
  const details = Object.fromEntries(SPEC.items.filter((i) => i.env && i.detail).map((i) =>
    [i.env, i.options ? i.options.find((o) => o.v !== i.def).v : i.kind === "text" || i.kind === "secret" ? "x" : i.def === "1" ? "2" : "1"]))
  const combos = []
  for (const db_mode of ["builtin", "byo"]) for (const render_mode of ["on", "off"]) for (const redis_mode of ["bundled", "external"]) {
    combos.push({ name: `${db_mode}/${render_mode}/${redis_mode}`, values: { db_mode, render_mode, redis_mode, REDIS_URL: redis_mode === "external" ? "redis://redis.example:6379" : "" } })
  }
  combos.push({ name: "details, KZ_ENV_, key in env", values: { ...details, config_key_mode: "env", KZ_CONFIG_KEY: "AAAA", WEBUI_PORT: "8090", BUILTIN_DB_INITIAL_PASSWORD: "pa ss#word" },
    kz: SPEC.items.find((i) => i.kind === "kzenv").options.map((o) => o.v) })
  combos.push({ name: "no automatic key", values: { config_key_mode: "off" } })

  const tmp = mkdtempSync(join(tmpdir(), "quick-compose-"))
  try {
    for (const d of ["stack", "tile-server", "render", "plugins"]) mkdirSync(join(tmp, d))
    writeFileSync(join(tmp, "stack/docker-compose.yaml"), read("stack/docker-compose.yaml"))
    writeFileSync(join(tmp, "tile-server/docker-compose.yaml"), read("tile-server/docker-compose.yaml"))
    for (const c of combos) {
      const reset = Object.fromEntries(SPEC.items.filter((i) => i.kind !== "kzenv").map((i) => [i.env || i.id, i.def ?? ""]))
      const out = qc.build({ ...reset, TILE_SERVER_API_KEY: "0".repeat(64), ...c.values }, c.kz)
      writeFileSync(join(tmp, "stack/.env"), out.env)
      rmSync(join(tmp, "stack/docker-compose.override.yml"), { force: true })
      if (out.override) writeFileSync(join(tmp, "stack/docker-compose.override.yml"), out.override)
      try {
        // Pass only PATH, HOME and the docker endpoint, so that a shell variable of the same name does not beat .env
        const env = Object.fromEntries(["PATH", "HOME", "DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_CONTEXT"].filter((k) => process.env[k]).map((k) => [k, process.env[k]]))
        const cfg = JSON.parse(execFileSync("docker", ["compose", "config", "--format", "json"], { cwd: join(tmp, "stack"), env, stdio: ["ignore", "pipe", "pipe"] }))
        // Names added in the override environment must reach that service together with their values
        const want = SPEC.items.filter((i) => CODE[i.to] && i.env in c.values).map((i) => [i.to, i.env, c.values[i.env]])
          .concat((c.kz ?? []).map((n) => ["api", `KZ_ENV_${n}`, ""]))
        for (const [to, n, v] of want) {
          const got = cfg.services[to]?.environment?.[n]
          if (got !== v) errors.push(`docker compose config (${c.name}): ${n} of ${to} is ${JSON.stringify(got)} (expected ${JSON.stringify(v)})`)
        }
        console.log(`ok  docker compose config: ${c.name}`)
      } catch (e) {
        errors.push(`docker compose config (${c.name}) fails: ${String(e.stderr || e.message).trim()}`)
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

if (errors.length) {
  for (const e of errors) console.error(`NG  ${e}`)
  process.exit(1)
}
console.log("ok  quick-compose: variable names" + (SITE ? ", website copies" : "") + (process.argv.includes("--no-docker") ? " (docker skipped)" : ", compose combinations"))

// Runs the page JS on a stand-in DOM that accepts anything, and gets window.QuickCompose
function loadPage() {
  const js = html.match(/<script>\s*(\(\(\) => \{[\s\S]*?\}\)\(\))\s*<\/script>\s*<!-- quick-compose:end -->/)[1]
  const any = () => new Proxy(function () {}, {
    get: (_, k) => (k === Symbol.toPrimitive ? () => "" : k === "querySelectorAll" ? () => [] : any()),
    apply: () => any(), set: () => true
  })
  const document = new Proxy({}, {
    get: (_, k) => k === "getElementById" ? (id) => (id === "qc-items" ? { textContent: JSON.stringify(SPEC) } : any())
      : k === "documentElement" ? { lang: "ja" } : any()
  })
  const window = {}
  vm.runInNewContext(js, { document, window, navigator: any(), crypto: globalThis.crypto, btoa, getSelection: any(), setTimeout })
  return window.QuickCompose
}
