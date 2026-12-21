#!/usr/bin/env node
// Checks that a set of files differs from a base git ref only in comments.
//
// - TS/JS (ts, tsx, mts, cts, js, jsx, mjs, cjs): the TypeScript printer output
//   with comments removed and the token sequence must match the base, and the
//   directive comments (@ts-expect-error, eslint-disable, @vite-ignore, ...) must
//   be the same, in the same order, attached to the same code.
// - Rust, SQL, shell, YAML, TOML, Dockerfile, CSS, JSON(C), HTML: comments are
//   stripped and the remaining code lines must match the base. Directive
//   comments (shebang, shellcheck, SPDX, ...) must also match.
// - Any other file type is listed as "not checked" and does not fail the run.
//
// Usage: see README.md next to this file.

import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const KAZAMAP_ROOT = path.resolve(SCRIPT_DIR, '..', '..')
const DEFAULT_BASE = 'pre-54-comments'

// ---------------------------------------------------------------------------
// TypeScript is not a dependency of the repository root. Load the copy that
// api/ (or webui/) already installs, so this tool needs no npm install.
function loadTypeScript() {
  const candidates = []
  if (process.env.COMMENT_CHECK_TS) candidates.push(path.resolve(process.env.COMMENT_CHECK_TS))
  candidates.push(path.join(KAZAMAP_ROOT, 'api', 'package.json'))
  candidates.push(path.join(KAZAMAP_ROOT, 'webui', 'package.json'))
  for (const from of candidates) {
    try {
      const req = createRequire(from.endsWith('.json') ? from : path.join(from, 'package.json'))
      return { ts: req('typescript'), from }
    } catch {
      // try the next one
    }
  }
  console.error('comment-check: cannot load "typescript". Run npm install in api/ or set COMMENT_CHECK_TS.')
  process.exit(2)
}

// ---------------------------------------------------------------------------
// Command line

function usage(code) {
  const text = `Usage: node tools/comment-check/check.mjs [options] [path ...]

Compares each file with the base ref and fails when anything other than
comments changed. Paths may be files or directories; nested git repositories
(the packs under plugins/) are found and checked against their own base.
With no path, the current directory is checked.

Options:
  --base <ref>      Base ref (default: ${DEFAULT_BASE}; a repository without it
                    falls back to HEAD with a warning).
  --target <ref>    Compare against a committed ref instead of the working tree.
  --changed         Same as giving no path: every changed file under the
                    current directory (all repositories).
  --exclude <path>  Skip files under this path (repeatable).
  --verbose, -v     Also print files that passed and files not checked.
  --help, -h        Show this help.

Exit code: 0 = only comments changed, 1 = some file changed otherwise, 2 = usage
or git error.`
  ;(code ? console.error : console.log)(text)
  process.exit(code)
}

function parseArgs(argv) {
  const opts = { base: null, target: null, paths: [], excludes: [], verbose: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) usage(2)
      return argv[++i]
    }
    if (a === '--base') opts.base = next()
    else if (a.startsWith('--base=')) opts.base = a.slice(7)
    else if (a === '--target') opts.target = next()
    else if (a.startsWith('--target=')) opts.target = a.slice(9)
    else if (a === '--exclude') opts.excludes.push(path.resolve(next()))
    else if (a.startsWith('--exclude=')) opts.excludes.push(path.resolve(a.slice(10)))
    else if (a === '--changed') opts.changed = true
    else if (a === '--verbose' || a === '-v') opts.verbose = true
    else if (a === '--help' || a === '-h') usage(0)
    else if (a.startsWith('-')) {
      console.error(`comment-check: unknown option ${a}`)
      usage(2)
    } else opts.paths.push(path.resolve(a))
  }
  if (opts.paths.length === 0) opts.paths.push(process.cwd())
  // This tool itself was added after the base tag.
  opts.excludes.push(SCRIPT_DIR)
  return opts
}

// ---------------------------------------------------------------------------
// git helpers

function git(cwd, args, { allowFail = false } = {}) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (e) {
    if (allowFail) return null
    throw new Error(`git ${args.join(' ')} (in ${cwd}) failed: ${String(e.stderr || e.message).trim()}`)
  }
}

function gitBuffer(cwd, args) {
  try {
    return execFileSync('git', args, { cwd, maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'pipe'] })
  } catch {
    return null
  }
}

function repoRootOf(p) {
  const dir = fs.existsSync(p) && fs.statSync(p).isDirectory() ? p : path.dirname(p)
  const out = git(dir, ['rev-parse', '--show-toplevel'], { allowFail: true })
  return out ? fs.realpathSync(out.trim()) : null
}

function refExists(repo, ref) {
  return git(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { allowFail: true }) !== null
}

// git prints paths relative to the repository root; -z keeps non-ASCII names as-is.
function splitZ(out) {
  return out ? out.split('\0').filter(Boolean) : []
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'target', 'dist', 'build', '.venv', 'sourcemaps'])

// Nested repositories (packs and their submodules) under dir, excluding dir itself.
function findNestedRepos(dir, out = []) {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    if (!e.isDirectory() || SKIP_DIRS.has(e.name)) continue
    const sub = path.join(dir, e.name)
    if (fs.existsSync(path.join(sub, '.git'))) out.push(fs.realpathSync(sub))
    findNestedRepos(sub, out)
  }
  return out
}

// ---------------------------------------------------------------------------
// Directive comments. Each directive is reduced to a key that must stay the
// same; free text after the directive (e.g. the reason after
// "@ts-expect-error" or after "-- " in an eslint comment) may be rewritten.

function normSpace(s) {
  return s.replace(/\s+/g, ' ').trim()
}

// body: comment text without the comment markers.
// kind: 'line' | 'block' | 'hash' | 'shebang'
function directiveKeysOf(body, kind, { jsFile = false, raw = '' } = {}) {
  const keys = []
  const t = body.trim()
  if (kind === 'shebang') return [`shebang ${raw.trimEnd()}`]

  // /// <reference ... />, /// <amd-module ... />
  if (kind === 'line' && /^\/\s*<(reference|amd-module|amd-dependency)\b/.test(t)) keys.push(`triple-slash ${normSpace(t)}`)

  let m
  const ts = t.match(/^@ts-(expect-error|ignore|nocheck|check)\b/)
  if (ts) keys.push(`ts-${ts[1]} (${kind})`)

  // eslint-disable / eslint-enable / eslint-disable-line / -next-line, plus
  // the block config comments (/* eslint rule: ... */, /* global x */ ...).
  if ((m = t.match(/^(eslint-disable-next-line|eslint-disable-line|eslint-disable|eslint-enable)\b([\s\S]*)$/))) {
    const rules = m[2].split(/\s--\s|\s--$/)[0]
    keys.push(`${m[1]} (${kind}) ${normSpace(rules)}`)
  } else if (kind === 'block' && (m = t.match(/^(eslint|eslint-env|globals?|exported)\s([\s\S]*)$/))) {
    keys.push(`${m[1]} ${normSpace(m[2].split(/\s--\s/)[0])}`)
  }

  if (/^prettier-ignore\b/.test(t)) keys.push('prettier-ignore')
  if (/^(biome-ignore|deno-lint-ignore(-file)?)\b/.test(t)) keys.push(normSpace(t.split(':')[0]))
  if (/^tslint:/.test(t)) keys.push(normSpace(t))

  // Bundler / build-tool magic comments.
  if (/@vite-ignore\b/.test(t)) keys.push('@vite-ignore')
  for (const w of t.matchAll(/\bwebpack[A-Z]\w*\s*:\s*("[^"]*"|'[^']*'|[^,\s*]+)/g)) keys.push(normSpace(w[0]))
  for (const w of t.matchAll(/[#@]__(PURE|NO_SIDE_EFFECTS|INLINE|NOINLINE|KEY)__/g)) keys.push(w[0].slice(1))
  if (/^[#@]\s*source(Mapping)?URL=/.test(t)) keys.push(normSpace(t))

  // JSX pragmas and other file-level pragmas.
  for (const w of t.matchAll(/@(jsxImportSource|jsxRuntime|jsxFrag|jsx)\s+(\S+)/g)) keys.push(`@${w[1]} ${w[2]}`)
  if ((m = t.match(/@refresh\s+reset\b/))) keys.push('@refresh reset')
  for (const w of t.matchAll(/@(vitest|jest)-environment\s+(\S+)/g)) keys.push(`@${w[1]}-environment ${w[2]}`)

  // Coverage tools.
  for (const w of t.matchAll(/\b(istanbul|c8|v8)\s+ignore(\s+(next|if|else|file|start|stop))?/g)) keys.push(normSpace(w[0]))

  // Spell checker (cspell.json lives at the repository root).
  if (/^(cspell|spell-checker)\s*:/i.test(t)) keys.push(normSpace(t))

  // License headers: compare the whole comment.
  if (/SPDX-License-Identifier|@license\b|@preserve\b|Copyright\s*(\(c\)|©|\d{4})/i.test(t) || (kind === 'block' && raw.startsWith('/*!')))
    keys.push(`license ${normSpace(raw)}`)

  // Hash-comment tools.
  if (kind === 'hash') {
    if (/^shellcheck\s/.test(t)) keys.push(normSpace(t))
    if (/^(yamllint|yaml-language-server)\b/.test(t)) keys.push(normSpace(t))
    if (/^:schema\b/.test(t)) keys.push(normSpace(t))
    if (/^(syntax|escape|check)\s*=/.test(t)) keys.push(normSpace(t))
    if (/\bnoqa\b|\btype:\s*ignore\b/.test(t)) keys.push(normSpace(t))
  }

  // In plain JavaScript files JSDoc carries the types checkJs reads; keep the
  // type part of the tags (the descriptions may change).
  if (jsFile && kind === 'block' && raw.startsWith('/**')) {
    for (const w of t.matchAll(/@(type|typedef|satisfies|param|arg|argument|returns?|property|prop|this|enum|callback|template|import|overload|extends|augments|implements)\b([^@\n]*)/g)) {
      const tag = w[1]
      let rest = w[2].replace(/^\s*\*?\s*/, '')
      let type = ''
      if (rest.startsWith('{')) {
        let depth = 0
        let i = 0
        for (; i < rest.length; i++) {
          if (rest[i] === '{') depth++
          else if (rest[i] === '}' && --depth === 0) break
        }
        type = rest.slice(0, i + 1)
        rest = rest.slice(i + 1)
      }
      const name = (rest.trim().match(/^\[?[\w$.]+(=[^\]]*)?\]?/) || [''])[0]
      if (['template', 'callback', 'import', 'typedef'].includes(tag) || type) keys.push(`@${tag} ${normSpace(type)} ${name}`.trimEnd())
    }
  }
  return keys
}

// ---------------------------------------------------------------------------
// TS / JS

const TS_EXT = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'])
const JS_EXT = new Set(['.js', '.jsx', '.mjs', '.cjs'])

let TS = null
function ts() {
  if (!TS) TS = loadTypeScript().ts
  return TS
}

function scriptKindOf(ext) {
  const K = ts().ScriptKind
  switch (ext) {
    case '.tsx':
      return K.TSX
    case '.jsx':
      return K.JSX
    case '.js':
    case '.mjs':
    case '.cjs':
      return K.JS
    default:
      return K.TS
  }
}

function analyzeTs(text, file) {
  const T = ts()
  const ext = path.extname(file).toLowerCase()
  const sf = T.createSourceFile(file, text, T.ScriptTarget.Latest, true, scriptKindOf(ext))
  const printed = T.createPrinter({ removeComments: true }).printFile(sf)

  // Leaf tokens (with their text) and spans where "//" or "/*" are not comments.
  const tokens = []
  const opaque = []
  const commentStarts = new Set()
  const comments = []
  const addComments = (ranges) => {
    for (const r of ranges || []) {
      if (commentStarts.has(r.pos)) continue
      commentStarts.add(r.pos)
      comments.push(r)
    }
  }
  const isJsDoc = (n) => n.kind >= T.SyntaxKind.FirstJSDocNode && n.kind <= T.SyntaxKind.LastJSDocNode
  const opaqueKinds = new Set([
    T.SyntaxKind.JsxText,
    T.SyntaxKind.StringLiteral,
    T.SyntaxKind.NoSubstitutionTemplateLiteral,
    T.SyntaxKind.TemplateHead,
    T.SyntaxKind.TemplateMiddle,
    T.SyntaxKind.TemplateTail,
    T.SyntaxKind.RegularExpressionLiteral,
  ])
  const visit = (node) => {
    if (isJsDoc(node)) return
    if (node.kind !== T.SyntaxKind.JsxText) addComments(T.getLeadingCommentRanges(text, node.pos))
    addComments(T.getTrailingCommentRanges(text, node.end))
    const children = node.getChildren(sf)
    if (children.length === 0 || opaqueKinds.has(node.kind)) {
      if (node.kind !== T.SyntaxKind.SyntaxList) {
        const start = node.getStart(sf)
        tokens.push({ kind: node.kind, text: text.slice(start, node.end), start, end: node.end })
        // JsxText: getStart() may skip text that only looks like a comment, so use pos.
        if (opaqueKinds.has(node.kind)) opaque.push([node.kind === T.SyntaxKind.JsxText ? node.pos : start, node.end])
      }
      if (opaqueKinds.has(node.kind)) return
    }
    for (const c of children) visit(c)
  }
  visit(sf)
  tokens.sort((a, b) => a.start - b.start)
  opaque.sort((a, b) => a[0] - b[0])
  const inOpaque = (pos) => opaque.some(([s, e]) => pos >= s && pos < e)

  const lineStarts = sf.getLineStarts()
  const lineOf = (pos) => sf.getLineAndCharacterOfPosition(pos).line
  const lineText = (line) => text.slice(lineStarts[line], line + 1 < lineStarts.length ? lineStarts[line + 1] : text.length)

  // First token starting at or after pos (index), last token ending at or before pos.
  const nextTokenIndex = (pos) => {
    let lo = 0
    let hi = tokens.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (tokens[mid].start < pos) lo = mid + 1
      else hi = mid
    }
    return lo
  }

  const directives = []
  const shebang = T.getShebang(text)
  if (shebang) directives.push({ key: `shebang ${shebang.trimEnd()}`, at: 'file start' })

  for (const c of comments.filter((r) => !inOpaque(r.pos)).sort((a, b) => a.pos - b.pos)) {
    const raw = text.slice(c.pos, c.end)
    const isLine = c.kind === T.SyntaxKind.SingleLineCommentTrivia
    const body = isLine ? raw.slice(2) : raw.slice(2, -2).replace(/^\s*\*+/gm, '')
    const keys = directiveKeysOf(isLine ? body : raw.startsWith('/**') ? raw.slice(3, -2).replace(/^\s*\*+ ?/gm, '') : body, isLine ? 'line' : 'block', {
      jsFile: JS_EXT.has(ext),
      raw,
    })
    if (keys.length === 0) continue
    const ni = nextTokenIndex(c.end)
    const next = tokens[ni]
    const prevIdx = ni - 1
    const prev = prevIdx >= 0 ? tokens[prevIdx] : null
    const endLine = lineOf(c.end)
    const startLine = lineOf(c.pos)
    const nextLine = next ? lineOf(next.start) : -1
    // What the directive is attached to: the token after it, whether the code
    // before it is on the same line, and the line distance where it matters.
    let attach = `before token #${ni} ${next ? JSON.stringify(next.text.slice(0, 40)) : '<eof>'}`
    attach += prev && lineOf(prev.end - 1) === startLine ? ` / same line as token #${prevIdx} ${JSON.stringify(prev.text.slice(0, 40))}` : ''
    for (const key of keys) {
      let extra = ''
      if (/^eslint-disable-next-line/.test(key)) extra = ` / next line +${nextLine - endLine}`
      if (/^ts-(expect-error|ignore)/.test(key)) {
        // TypeScript skips blank lines and "//" lines between the directive and the code.
        let ok = true
        for (let l = endLine + 1; l < nextLine; l++) {
          const lt = lineText(l).trim()
          if (lt !== '' && !/^\/\//.test(lt)) ok = false
        }
        extra = ok ? ' / reaches next code line' : ' / separated from code'
      }
      directives.push({ key, at: attach + extra, line: startLine + 1 })
    }
  }

  return {
    printed,
    tokens: tokens.map((t) => `${T.SyntaxKind[t.kind]} ${JSON.stringify(t.text)}`),
    tokenLines: tokens.map((t) => lineOf(t.start) + 1),
    directives,
    parseErrors: (sf.parseDiagnostics || []).length,
  }
}

function firstDiff(a, b) {
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return i
  return a.length === b.length ? -1 : n
}

function compareTs(baseText, newText, file) {
  const a = analyzeTs(baseText, file)
  const b = analyzeTs(newText, file)
  const problems = []
  if (b.parseErrors > a.parseErrors) problems.push(`syntax errors: ${a.parseErrors} in base, ${b.parseErrors} now`)
  // The printer keeps the source's single-line/multi-line layout of blocks and
  // literals, which a longer comment can change; compare with whitespace
  // collapsed. Exact text, including inside template literals, is covered by
  // the token comparison below.
  const flat = (s) => s.replace(/\s+/g, ' ')
  if (a.printed !== b.printed && flat(a.printed) !== flat(b.printed)) {
    const la = a.printed.split('\n')
    const lb = b.printed.split('\n')
    const i = firstDiff(la, lb)
    problems.push(`code differs (printer output line ${i + 1}):\n    base: ${la[i] ?? '<end>'}\n    now : ${lb[i] ?? '<end>'}`)
  } else {
    const i = firstDiff(a.tokens, b.tokens)
    if (i !== -1)
      problems.push(
        `tokens differ (formatting such as ";" or ","; base line ${a.tokenLines[i] ?? '-'}, now line ${b.tokenLines[i] ?? '-'}):\n    base: ${a.tokens[i] ?? '<end>'}\n    now : ${b.tokens[i] ?? '<end>'}`,
      )
  }
  problems.push(...compareDirectives(a.directives, b.directives))
  return problems
}

function compareDirectives(a, b) {
  const fa = a.map((d) => `${d.key} @ ${d.at}`)
  const fb = b.map((d) => `${d.key} @ ${d.at}`)
  const i = firstDiff(fa, fb)
  if (i === -1) return []
  const show = (list, d) => (d ? `${list[i]} (line ${d.line ?? '-'})` : '<none>')
  return [`directive comments differ (#${i + 1} of ${a.length} in base / ${b.length} now):\n    base: ${show(fa, a[i])}\n    now : ${show(fb, b[i])}`]
}

// ---------------------------------------------------------------------------
// Other languages: a small lexer removes comments and keeps strings intact.
// The result is compared line by line, ignoring blank lines and trailing
// spaces outside strings.

const LANGS = {
  rust: { line: ['//'], block: true, nestBlock: true, strings: ['"'], rust: true },
  sql: { line: ['--'], block: true, nestBlock: true, strings: ["'", '"'], dollar: true },
  c: { line: ['//'], block: true, strings: ['"', "'", '`'] }, // json(c), json5
  css: { block: true, strings: ['"', "'"] },
  scss: { line: ['//'], block: true, strings: ['"', "'"] },
  hash: { hash: true, strings: ["'", '"'] }, // shell, yaml, toml, Dockerfile, ignore files
  html: { html: true },
}

function langOf(file) {
  const base = path.basename(file)
  const ext = path.extname(file).toLowerCase()
  if (ext === '.rs') return 'rust'
  if (ext === '.sql') return 'sql'
  if (['.json', '.jsonc', '.json5'].includes(ext)) return 'c'
  if (ext === '.css') return 'css'
  if (['.scss', '.less'].includes(ext)) return 'scss'
  if (['.html', '.htm', '.svg', '.xml'].includes(ext)) return 'html'
  if (['.sh', '.bash', '.zsh', '.yml', '.yaml', '.toml', '.conf', '.env', '.properties', '.ini', '.cfg'].includes(ext)) return 'hash'
  if (/^(Dockerfile|Containerfile)(\..+)?$/.test(base) || /\.dockerfile$/i.test(base)) return 'hash'
  if (/^\.(gitignore|dockerignore|gitattributes|npmignore|prettierignore|eslintignore|editorconfig)$/.test(base)) return 'hash'
  if (/^(CODEOWNERS|Makefile)$/.test(base)) return 'hash'
  if (/\.(example|sample|template)$/.test(base)) {
    const inner = base.replace(/\.(example|sample|template)$/, '')
    return inner === base ? null : langOf(path.join(path.dirname(file), inner)) ?? (/^\.env/.test(inner) ? 'hash' : null)
  }
  return null
}

// Returns { code: [{ line, text }], comments: [{ line, body, kind, raw }] }.
function stripComments(text, langName) {
  const L = LANGS[langName]
  const out = [] // code lines
  const comments = []
  let cur = ''
  let line = 1
  let lineStartsInString = false
  let inString = null // quote char, or { dollar: tag } / { raw: hashes }
  const pushLine = () => {
    out.push({ line, text: cur, startsInString: lineStartsInString, endsInString: inString !== null })
    cur = ''
    line++
    lineStartsInString = inString !== null
  }
  let i = 0
  const n = text.length
  const atLineStart = () => cur.trim() === ''
  while (i < n) {
    const ch = text[i]
    if (ch === '\n') {
      if (L.hash && inString) inString = null // hash languages: quotes do not span lines here
      pushLine()
      i++
      continue
    }
    if (inString !== null) {
      if (typeof inString === 'object' && inString.dollar !== undefined) {
        if (text.startsWith(inString.dollar, i)) {
          cur += inString.dollar
          i += inString.dollar.length
          inString = null
        } else cur += text[i++]
        continue
      }
      if (typeof inString === 'object' && inString.raw !== undefined) {
        const close = '"' + '#'.repeat(inString.raw)
        if (text.startsWith(close, i)) {
          cur += close
          i += close.length
          inString = null
        } else cur += text[i++]
        continue
      }
      if (ch === '\\' && (langName !== 'sql' || inString.escapes) && i + 1 < n && text[i + 1] !== '\n') {
        cur += ch + text[i + 1]
        i += 2
        continue
      }
      const q = typeof inString === 'object' ? inString.q : inString
      if (ch === q) {
        if (langName === 'sql' && text[i + 1] === q) {
          cur += q + q
          i += 2
          continue
        }
        inString = null
      }
      cur += ch
      i++
      continue
    }

    // Comments
    if (L.html && text.startsWith('<!--', i)) {
      const end = text.indexOf('-->', i + 4)
      const stop = end === -1 ? n : end + 3
      const raw = text.slice(i, stop)
      comments.push({ line, body: raw.slice(4, -3), kind: 'block', raw, wholeLine: atLineStart() })
      for (const c of raw) if (c === '\n') pushLine()
      i = stop
      continue
    }
    if (L.hash && ch === '#' && (i === 0 || /\s/.test(text[i - 1]))) {
      let end = text.indexOf('\n', i)
      if (end === -1) end = n
      const raw = text.slice(i, end)
      const kind = line === 1 && i === 0 && raw.startsWith('#!') ? 'shebang' : 'hash'
      comments.push({ line, body: raw.slice(1), kind, raw, wholeLine: atLineStart() })
      i = end
      continue
    }
    if (L.line && L.line.some((m) => text.startsWith(m, i))) {
      let end = text.indexOf('\n', i)
      if (end === -1) end = n
      const raw = text.slice(i, end)
      comments.push({ line, body: raw.replace(/^(\/\/[/!]?|--)/, ''), kind: 'line', raw, wholeLine: atLineStart() })
      i = end
      continue
    }
    if (L.block && text.startsWith('/*', i)) {
      let depth = 0
      let j = i
      while (j < n) {
        if (text.startsWith('/*', j)) {
          depth++
          j += 2
          if (!L.nestBlock && depth > 1) depth = 1
        } else if (text.startsWith('*/', j)) {
          depth--
          j += 2
          if (depth === 0) break
        } else j++
      }
      const raw = text.slice(i, j)
      comments.push({ line, body: raw.slice(2, -2).replace(/^\s*\*+/gm, ''), kind: 'block', raw, wholeLine: atLineStart() })
      for (const c of raw) if (c === '\n') pushLine()
      i = j
      continue
    }

    // Strings
    if (L.rust) {
      const rm = text.slice(i, i + 260).match(/^b?r(#*)"/)
      if (rm && !/[\w]/.test(text[i - 1] || '')) {
        cur += rm[0]
        i += rm[0].length
        inString = { raw: rm[1].length }
        continue
      }
      if (ch === "'") {
        // char literal vs lifetime
        const cm = text.slice(i, i + 12).match(/^'(\\(u\{[0-9a-fA-F]+\}|x[0-9a-fA-F]{2}|.)|[^\\'\n])'/u)
        if (cm) {
          cur += cm[0]
          i += cm[0].length
        } else {
          cur += ch
          i++
        }
        continue
      }
    }
    if (L.dollar && ch === '$') {
      const dm = text.slice(i, i + 64).match(/^\$([A-Za-z_][A-Za-z0-9_]*)?\$/)
      if (dm && !/[\w]/.test(text[i - 1] || '')) {
        cur += dm[0]
        i += dm[0].length
        inString = { dollar: dm[0] }
        continue
      }
    }
    if (L.strings && L.strings.includes(ch)) {
      if (langName === 'sql' && ch === "'" && /[eE]/.test(text[i - 1] || '') && !/\w/.test(text[i - 2] || '')) inString = { q: "'", escapes: true }
      else if (langName === 'sql') inString = { q: ch, escapes: false }
      else inString = ch
      cur += ch
      i++
      continue
    }
    cur += ch
    i++
  }
  out.push({ line, text: cur, startsInString: lineStartsInString, endsInString: inString !== null })

  const code = []
  for (const l of out) {
    const t = l.endsInString ? l.text : l.text.trimEnd()
    if (!l.startsInString && t.trim() === '') continue
    code.push({ line: l.line, text: t })
  }
  return { code, comments }
}

function analyzeOther(text, file, langName) {
  const { code, comments } = stripComments(text, langName)
  const directives = []
  // Code line index each comment is attached to (the next code line).
  let ci = 0
  for (const c of comments) {
    while (ci < code.length && code[ci].line < c.line) ci++
    // Same-line trailing comment: attached to the code on that line.
    const sameLine = !c.wholeLine && ci > 0 && code[ci - 1]?.line === c.line
    const keys = directiveKeysOf(c.body, c.kind, { raw: c.raw })
    for (const key of keys) {
      const target = sameLine ? `same line as code line #${ci}` : `before code line #${ci + 1}`
      directives.push({ key, at: target, line: c.line })
    }
  }
  return { code, directives }
}

function compareOther(baseText, newText, file, langName) {
  const a = analyzeOther(baseText, file, langName)
  const b = analyzeOther(newText, file, langName)
  const problems = []
  const ta = a.code.map((l) => l.text)
  const tb = b.code.map((l) => l.text)
  const i = firstDiff(ta, tb)
  if (i !== -1)
    problems.push(
      `non-comment line differs (base line ${a.code[i]?.line ?? '-'}, now line ${b.code[i]?.line ?? '-'}):\n    base: ${ta[i] ?? '<end>'}\n    now : ${tb[i] ?? '<end>'}`,
    )
  problems.push(...compareDirectives(a.directives, b.directives))
  return problems
}

// ---------------------------------------------------------------------------

function checkFile(baseText, newText, file) {
  const ext = path.extname(file).toLowerCase()
  if (baseText === newText) return { status: 'same' }
  if (TS_EXT.has(ext) && !file.endsWith('.d.ts.map')) return { status: 'checked', problems: compareTs(baseText, newText, file) }
  const lang = langOf(file)
  if (lang) return { status: 'checked', problems: compareOther(baseText, newText, file, lang) }
  return { status: 'unsupported' }
}

function isExcluded(abs, excludes) {
  return excludes.some((e) => abs === e || abs.startsWith(e + path.sep))
}

function main() {
  const opts = parseArgs(process.argv.slice(2))

  // Group the requested paths by repository; directories also pull in nested repos.
  const work = new Map() // repo -> Set(relative pathspec)
  const add = (repo, spec) => {
    if (!work.has(repo)) work.set(repo, new Set())
    work.get(repo).add(spec)
  }
  for (const p of opts.paths) {
    if (!fs.existsSync(p) && !opts.target) {
      // A deleted file: resolve its repository from the parent directory.
      const repo = repoRootOf(path.dirname(p))
      if (!repo) {
        console.error(`comment-check: not in a git repository: ${p}`)
        process.exit(2)
      }
      add(repo, path.relative(repo, path.join(fs.realpathSync(path.dirname(p)), path.basename(p))) || '.')
      continue
    }
    const real = fs.existsSync(p) ? fs.realpathSync(p) : p
    const repo = repoRootOf(real)
    if (!repo) {
      console.error(`comment-check: not in a git repository: ${p}`)
      process.exit(2)
    }
    add(repo, path.relative(repo, real) || '.')
    if (fs.existsSync(real) && fs.statSync(real).isDirectory()) {
      for (const nested of findNestedRepos(real)) add(nested, '.')
    }
  }

  const failures = []
  const notChecked = []
  const passed = []
  let compared = 0

  for (const [repo, specs] of work) {
    let base = opts.base ?? DEFAULT_BASE
    if (!refExists(repo, base)) {
      if (opts.base) {
        console.error(`comment-check: ref "${base}" not found in ${repo}`)
        process.exit(2)
      }
      console.error(`comment-check: warning: "${DEFAULT_BASE}" not found in ${path.relative(process.cwd(), repo) || '.'}; comparing with HEAD`)
      base = 'HEAD'
    }
    if (opts.target && !refExists(repo, opts.target)) {
      console.error(`comment-check: ref "${opts.target}" not found in ${repo}`)
      process.exit(2)
    }
    const pathspecs = [...specs]
    const diffArgs = ['diff', '--name-status', '-z', '--no-renames', '--ignore-submodules=all', base]
    if (opts.target) diffArgs.push(opts.target)
    const entries = splitZ(git(repo, [...diffArgs, '--', ...pathspecs]))
    const changed = []
    for (let k = 0; k < entries.length; k += 2) changed.push({ status: entries[k], file: entries[k + 1] })
    if (!opts.target) {
      for (const f of splitZ(git(repo, ['ls-files', '-z', '-o', '--exclude-standard', '--', ...pathspecs]))) changed.push({ status: 'A', file: f, untracked: true })
    }

    for (const { status, file } of changed) {
      const abs = path.join(repo, file)
      const shown = path.relative(process.cwd(), abs)
      if (isExcluded(abs, opts.excludes)) continue
      if (!opts.target && fs.existsSync(abs) && fs.statSync(abs).isDirectory()) continue // submodule or nested repo
      if (status === 'A') {
        // A new code file is a code change; a new document is only listed.
        if (TS_EXT.has(path.extname(file).toLowerCase()) || langOf(file)) failures.push({ file: shown, problems: ['added (not in base)'] })
        else notChecked.push(shown)
        continue
      }
      if (status === 'D') {
        failures.push({ file: shown, problems: ['deleted'] })
        continue
      }
      if (status === 'T') {
        failures.push({ file: shown, problems: ['file type changed'] })
        continue
      }
      const baseBuf = gitBuffer(repo, ['show', `${base}:${file}`])
      const newBuf = opts.target ? gitBuffer(repo, ['show', `${opts.target}:${file}`]) : fs.readFileSync(abs)
      if (baseBuf === null || newBuf === null) {
        failures.push({ file: shown, problems: ['cannot read one side'] })
        continue
      }
      if (baseBuf.includes(0) || newBuf.includes(0)) {
        failures.push({ file: shown, problems: ['binary file changed'] })
        continue
      }
      compared++
      let res
      try {
        res = checkFile(baseBuf.toString('utf8'), newBuf.toString('utf8'), file)
      } catch (e) {
        res = { status: 'checked', problems: [`checker error: ${e.message}`] }
      }
      if (res.status === 'unsupported') notChecked.push(shown)
      else if (res.status === 'same' || res.problems.length === 0) passed.push(shown)
      else failures.push({ file: shown, problems: res.problems })
    }
  }

  if (opts.verbose) {
    for (const f of passed) console.log(`ok          ${f}`)
    for (const f of notChecked) console.log(`not checked ${f}`)
  }
  for (const f of failures) {
    console.log(`FAIL        ${f.file}`)
    for (const p of f.problems) console.log(`  - ${p}`)
  }
  const summary = `comment-check: ${compared} changed file(s) compared, ${passed.length} comment-only, ${failures.length} failed, ${notChecked.length} not checked (unsupported type)`
  console.log(summary)
  if (notChecked.length && !opts.verbose) console.log('  (use --verbose to list the files that were not checked)')
  process.exit(failures.length ? 1 : 0)
}

export { checkFile, analyzeTs, stripComments, directiveKeysOf }

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main()
  } catch (e) {
    console.error(`comment-check: ${e.message}`)
    process.exit(2)
  }
}
