#!/usr/bin/env node
// Lists what changed in a golden JSON file, walking the old and new trees side
// by side (object keys are paired by position, so a renamed key shows as one
// pair instead of a delete plus an add). Meant for reviewing a golden file that
// was regenerated after translating test labels and sample data: every pair it
// prints should be explained by a translation.
//
//   node tools/comment-check/golden_diff.mjs <file.golden.json> [--base <rev>]
//
// The old tree is read with `git show <rev>:<file>` (default HEAD), the new one
// from the working tree. Exit code 1 if anything differs, 2 on errors.

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const args = process.argv.slice(2)
const bi = args.indexOf('--base')
const base = bi >= 0 ? args.splice(bi, 2)[1] : 'HEAD'
const file = args[0]
if (!file) {
  console.error('usage: golden_diff.mjs <file.golden.json> [--base <rev>]')
  process.exit(2)
}

const abs = path.resolve(file)
const top = execFileSync('git', ['-C', path.dirname(abs), 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()
const rel = path.relative(top, abs)
let oldTree
try {
  oldTree = JSON.parse(execFileSync('git', ['-C', top, 'show', `${base}:${rel}`], { encoding: 'utf8', maxBuffer: 1 << 30 }))
} catch (e) {
  console.error(`cannot read ${base}:${rel}: ${e.message}`)
  process.exit(2)
}
const newTree = JSON.parse(fs.readFileSync(abs, 'utf8'))

const out = []
const show = (v) => (typeof v === 'string' ? JSON.stringify(v) : JSON.stringify(v)?.slice(0, 200))

const walk = (a, b, at) => {
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) out.push([at, `array length ${a.length}`, `array length ${b.length}`])
    for (let i = 0; i < Math.min(a.length, b.length); i++) walk(a[i], b[i], `${at}[${i}]`)
    return
  }
  if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    const ka = Object.keys(a)
    const kb = Object.keys(b)
    if (ka.length !== kb.length) out.push([at, `keys ${ka.length}`, `keys ${kb.length}`])
    for (let i = 0; i < Math.min(ka.length, kb.length); i++) {
      if (ka[i] !== kb[i]) out.push([`${at} key#${i}`, JSON.stringify(ka[i]), JSON.stringify(kb[i])])
      walk(a[ka[i]], b[kb[i]], `${at}.${kb[i]}`)
    }
    return
  }
  if (JSON.stringify(a) !== JSON.stringify(b)) out.push([at, show(a), show(b)])
}

walk(oldTree, newTree, '$')
for (const [at, a, b] of out) console.log(`${at}\n  - ${a}\n  + ${b}`)
console.log(`${out.length} difference(s) in ${rel}`)
process.exit(out.length ? 1 : 0)
