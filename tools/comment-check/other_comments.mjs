#!/usr/bin/env node
// Finds Japanese / CJK characters in comments of files that ESLint does not
// read: shell scripts, Dockerfiles, YAML, nginx and other `#` configs, Rust
// and SQL outside migrate/. It is a line-based grep (no parser), so a `#` or
// `//` inside a string can give a false hit; those are rare in these files.
//
//   node tools/comment-check/other_comments.mjs [--count]
//
// Checks the files git tracks in this repository and in the region packs
// checked out under plugins/ (each pack is its own repository).
// Exit code 1 if anything is found.

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

// Same character set as kazamap/no-cjk-comments (tools/eslint-plugin-kazamap).
const CJK = '[\\u2460-\\u24FF\\u2E80-\\u2FDF\\u3000-\\u303F\\u3040-\\u30FF\\u3100-\\u31FF\\u3200-\\u33FF\\u3400-\\u4DBF\\u4E00-\\u9FFF\\uA960-\\uA97F\\uAC00-\\uD7FF\\uF900-\\uFAFF\\uFE30-\\uFE4F\\uFF00-\\uFFEF\\u{1F200}-\\u{1F2FF}\\u{20000}-\\u{3FFFF}]'

const HASH = new RegExp(`(^|\\s)#.*?${CJK}`, 'u')
const SLASH = new RegExp(`(^|\\s)(//|/\\*|\\*).*?${CJK}`, 'u')
const DASH = new RegExp(`--.*?${CJK}`, 'u')

/** Comment pattern for a path, or null when the file is not checked here. */
function patternOf(file) {
  const base = path.basename(file)
  if (/^Dockerfile|\.dockerfile$/i.test(base)) return HASH
  if (/^(\.gitignore|\.dockerignore|\.env.*|Makefile)$/.test(base)) return HASH
  if (/\.(sh|bash|ya?ml|conf|toml|template|example|ini|cfg)$/.test(base)) return HASH
  if (/\.rs$/.test(base)) return SLASH
  if (/\.sql$/.test(base)) return DASH
  return null
}

// Not checked: documents and sites (prose), migrations (rewritten when squashed), locales.
const SKIP = [/^docs\//, /^docs-site\//, /^site\//, /^poc\//, /(^|\/)migrate\//, /(^|\/)locales\//, /(^|\/)node_modules\//]

function repos() {
  const out = ['']
  const plugins = path.join(ROOT, 'plugins')
  if (!fs.existsSync(plugins)) return out
  for (const a of fs.readdirSync(plugins)) {
    const da = path.join(plugins, a)
    if (!fs.statSync(da).isDirectory()) continue
    if (fs.existsSync(path.join(da, '.git'))) out.push(`plugins/${a}`)
    for (const b of fs.readdirSync(da)) {
      if (fs.existsSync(path.join(da, b, '.git'))) out.push(`plugins/${a}/${b}`)
    }
  }
  return out
}

const countOnly = process.argv.includes('--count')
const perFile = new Map()
for (const repo of repos()) {
  const cwd = path.join(ROOT, repo)
  const files = execFileSync('git', ['ls-files', '-z'], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\0').filter(Boolean)
  for (const f of files) {
    const rel = repo ? `${repo}/${f}` : f
    if (SKIP.some(re => re.test(f))) continue
    const re = patternOf(f)
    if (!re) continue
    const abs = path.join(cwd, f)
    if (!fs.existsSync(abs) || fs.lstatSync(abs).isSymbolicLink()) continue
    const lines = fs.readFileSync(abs, 'utf8').split('\n')
    lines.forEach((line, i) => {
      if (!re.test(line)) return
      if (!perFile.has(rel)) perFile.set(rel, [])
      perFile.get(rel).push(i + 1)
      if (!countOnly) process.stdout.write(`${rel}:${i + 1}: ${line.trim()}\n`)
    })
  }
}

if (countOnly) {
  for (const [f, ls] of [...perFile].sort()) process.stdout.write(`${f}\t${ls.length}\t${ls.join(',')}\n`)
}
const total = [...perFile.values()].reduce((n, l) => n + l.length, 0)
process.stdout.write(`${countOnly ? '' : '\n'}${total} line(s) in ${perFile.size} file(s)\n`)
process.exit(total ? 1 : 0)
