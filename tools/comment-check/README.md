# comment-check

Checks that files differ from a base git ref **only in comments**. It is meant
for comment-only rewrites (for example translating comments) where the code
must not change by a single token.

```bash
node tools/comment-check/check.mjs [options] [path ...]
```

Paths may be files or directories. With no path, the current directory is
checked. Only files that differ from the base are compared, so checking a large
directory is fast.

## Options

| Option | Meaning |
|---|---|
| `--base <ref>` | Base ref. Default `pre-54-comments`. A repository without that tag falls back to `HEAD` (with a warning); a ref given explicitly must exist in every repository checked. |
| `--target <ref>` | Compare the base with a committed ref instead of the working tree (e.g. `--target HEAD` ignores uncommitted edits). |
| `--changed` | Same as giving no path: every changed file under the current directory, in all repositories. |
| `--exclude <path>` | Skip files under this path (repeatable). `tools/comment-check/` itself is always skipped. |
| `--verbose`, `-v` | Also list files that passed and files that were not checked. |

Exit code: `0` only comments changed, `1` some file changed otherwise (listed
as `FAIL`), `2` usage or git error.

## Examples

```bash
# Everything changed since the tag, including the packs
node tools/comment-check/check.mjs

# One directory or one file
node tools/comment-check/check.mjs shared
node tools/comment-check/check.mjs webui/src/views/main/map/switcher.tsx

# A pack (a separate git repository) against its own tag or its HEAD
node tools/comment-check/check.mjs plugins/all_jp/jp
node tools/comment-check/check.mjs --base HEAD plugins/us_all

# What is committed, ignoring uncommitted edits in the working tree
node tools/comment-check/check.mjs --target HEAD api/src
```

## What is compared

**TS / JS** (`.ts .tsx .mts .cts .js .jsx .mjs .cjs`; `.tsx`/`.jsx` are parsed
as TSX/JSX):

1. The output of `ts.createPrinter({ removeComments: true })` must match. The
   printer keeps the source's single-line / multi-line layout of blocks, so the
   output is compared with whitespace collapsed. A comment that changes ASI
   (e.g. a multi-line comment after `return`) still fails.
2. The token sequence (kind and text of every token) must match. This catches
   formatting changes the printer hides, such as a removed `;` or `,`, and any
   change inside string or template literals.
3. Directive comments must be the same, in the same order, attached to the
   same code (see below).
4. The file must not gain syntax errors.

**Other languages**: a small lexer removes comments and keeps string literals
intact; the remaining code lines must match (blank lines and trailing spaces
outside strings are ignored). Trailing comments on code lines may change.

| Language | Files | Comments | Strings kept |
|---|---|---|---|
| Rust | `.rs` | `//`, `///`, `//!`, nested `/* */` | `"…"`, raw `r#"…"#`, char literals |
| SQL | `.sql` | `--`, nested `/* */` | `'…'`, `E'…'`, `"…"`, `$tag$…$tag$` |
| Hash | `.sh .yml .yaml .toml .env`, `Dockerfile`, `.gitignore`, `.dockerignore`, `CODEOWNERS`, … | `#` at line start or after whitespace | `'…'`, `"…"` (within one line) |
| JSON(C) | `.json .jsonc .json5` | `//`, `/* */` | `"…"`, `'…'` |
| CSS | `.css` (`.scss .less` also `//`) | `/* */` | `"…"`, `'…'` |
| HTML / SVG / XML | `.html .svg .xml` | `<!-- -->` | — |

`*.example`, `*.sample` and `*.template` files are checked as the file they
are an example of.

Any other file type (Markdown, images, …) is listed as "not checked" and does
not fail the run. A file that is added or deleted fails if it is a code file.

### Directive comments

These comments change behaviour, so they are extracted per file and compared as
an ordered list. Free text that is only a description may change: the reason
after `@ts-expect-error`, the text after ` -- ` in an eslint comment, and the
descriptions in JSDoc.

- `@ts-expect-error`, `@ts-ignore` (must still reach the next code line; only
  blank and `//` lines may be in between), `@ts-nocheck`, `@ts-check`
- `eslint-disable`, `eslint-disable-line`, `eslint-disable-next-line` (the line
  distance to the code must stay the same), `eslint-enable`, and block comments
  `/* eslint … */`, `/* global … */`, `/* exported … */`, `/* eslint-env … */`
- `prettier-ignore`, `biome-ignore`, `deno-lint-ignore`, `tslint:`
- `@vite-ignore`, `webpack…:` magic comments, `#__PURE__` / `@__PURE__` and
  other `__…__` annotations, `//# sourceMappingURL=`
- `/// <reference … />`, `#!` shebang, `@jsx`, `@jsxImportSource`,
  `@jsxRuntime`, `@jsxFrag`, `@refresh reset`, `@vitest-environment`
- `istanbul ignore`, `c8 ignore`, `v8 ignore`, `cspell:` / `spell-checker:`
- License headers: comments with `SPDX-License-Identifier`, `@license`,
  `@preserve`, `Copyright …`, or starting with `/*!` (compared whole)
- In `.js .jsx .mjs .cjs` files only: the type part of JSDoc tags read by
  `checkJs` (`@type {…}`, `@param {…} name`, `@returns {…}`, `@typedef`,
  `@template`, `@import`, …)
- Hash languages: `shellcheck`, `yamllint`, `yaml-language-server`,
  `#:schema`, Dockerfile parser directives (`# syntax=`, `# escape=`)

## Limits

- In hash languages a `#` line inside a heredoc or a YAML block scalar (`|`)
  is treated as a comment, so a change there passes. Look at those by hand.
- Comments inside SQL dollar-quoted bodies (`$$ … $$`) and SQL inside JS/TS
  template literals are part of a string: changing them fails, as intended.
- Indentation and other whitespace inside code lines (outside strings) is not
  compared for TS/JS.

## TypeScript

The repository root has no `node_modules` with TypeScript. The script loads
`typescript` the way `api/package.json` resolves it (`api/node_modules`),
falling back to `webui/package.json`. To use another copy, set
`COMMENT_CHECK_TS` to a directory containing a `package.json` that can resolve
`typescript`. Nothing needs to be installed for this tool.

## Comments outside ESLint

`other_comments.mjs` finds Japanese / CJK characters in the comments of files
ESLint does not read: shell scripts, Dockerfiles, YAML, nginx and other `#`
configs, Rust, and SQL outside `migrate/`. It is a line-based grep over the
files git tracks (this repository and the packs under `plugins/`).

```bash
node tools/comment-check/other_comments.mjs           # every hit with its line
node tools/comment-check/other_comments.mjs --count   # count per file
```

TypeScript and JavaScript comments are checked by ESLint
(`npm run lint:comments`, rule `kazamap/no-cjk-comments` in
`tools/eslint-plugin-kazamap`).
