#!/usr/bin/env node
// Runs the comment-only ESLint check (kazamap/no-cjk-comments) in every
// package and in every region pack checked out under plugins/, and prints a
// count per package. Exit code 1 if any package has a problem.
//
//   node tools/eslint-plugin-kazamap/run_all.mjs   (or `npm run lint:comments`)
//
// Extra arguments go to each ESLint run (e.g. `-f json`).

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const ESLINT = path.join(ROOT, 'node_modules/.bin/eslint')

// [directory, config file (null = the directory's eslint.config.mjs)]
const PACKAGES = [
  ['api', null],
  ['shared', null],
  ['tile-server', null],
  ['plugin-api', null],
  ['mcp', null],
  ['bin', null],
  ['webui', 'eslint.comments.config.mjs'],
]

// Region packs: any directory under plugins/ (one or two levels) that has its
// own eslint.config.mjs. A pack bundle (all_jp, us_all) ignores its packs.
function packDirs() {
  const out = []
  const plugins = path.join(ROOT, 'plugins')
  if (!fs.existsSync(plugins)) return out
  for (const a of fs.readdirSync(plugins).sort()) {
    const da = path.join(plugins, a)
    if (!fs.statSync(da).isDirectory()) continue
    if (fs.existsSync(path.join(da, 'eslint.config.mjs'))) out.push(`plugins/${a}`)
    for (const b of fs.readdirSync(da).sort()) {
      const db = path.join(da, b)
      if (fs.statSync(db).isDirectory() && fs.existsSync(path.join(db, 'eslint.config.mjs'))) out.push(`plugins/${a}/${b}`)
    }
  }
  return out
}

const extra = process.argv.slice(2)
let failed = 0
const rows = []
for (const [dir, config] of [...PACKAGES, ...packDirs().map(d => [d, null])]) {
  const cwd = path.join(ROOT, dir)
  if (!fs.existsSync(cwd)) continue
  const args = [...(config ? ['-c', config] : []), '-f', 'json', '.']
  const r = spawnSync(ESLINT, args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  let results
  try {
    results = JSON.parse(r.stdout)
  } catch {
    process.stderr.write(`${dir}: eslint failed\n${r.stdout}${r.stderr}`)
    failed++
    continue
  }
  const problems = results.reduce((n, f) => n + f.messages.length, 0)
  const files = results.filter(f => f.messages.length).length
  rows.push([dir, results.length, files, problems])
  if (problems) {
    failed++
    if (extra.length) {
      spawnSync(ESLINT, [...(config ? ['-c', config] : []), ...extra, '.'], { cwd, stdio: 'inherit' })
    } else {
      for (const f of results) {
        for (const m of f.messages) {
          process.stdout.write(`${path.relative(ROOT, f.filePath)}:${m.line}:${m.column}  ${m.message}${m.ruleId ? `  (${m.ruleId})` : ''}\n`)
        }
      }
    }
  }
}

process.stdout.write('\npackage\tfiles\twith problems\tproblems\n')
for (const r of rows) process.stdout.write(`${r.join('\t')}\n`)
process.exit(failed ? 1 : 0)
