// Local ESLint plugin for kazamap.
//
// Rule `kazamap/no-cjk-comments`: comments (line, block and JSX comments,
// including the reason part of `eslint-disable ... -- reason` and
// `@ts-expect-error reason`) must not contain Japanese / CJK characters.
// Only CJK scripts, kana, CJK punctuation and full-width forms are flagged,
// so symbols such as `→`, `…`, `×` and `°` stay allowed in English comments.
//
// `comments()` builds a flat-config array that turns on only this rule, for
// packages that have no other ESLint setup. It parses TypeScript and JSX with
// `@typescript-eslint/parser` (no type information is needed).

import tsParser from '@typescript-eslint/parser'

// Han (incl. extensions and compatibility ideographs), hiragana, katakana,
// CJK symbols and punctuation (、。「」〜), full-width and half-width forms,
// enclosed CJK (①, ㈱), CJK compatibility (㎡) and Hangul.
const CJK = /[\u2460-\u24FF\u2E80-\u2FDF\u3000-\u303F\u3040-\u30FF\u3100-\u31FF\u3200-\u33FF\u3400-\u4DBF\u4E00-\u9FFF\uA960-\uA97F\uAC00-\uD7FF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF\u{1F200}-\u{1F2FF}\u{20000}-\u{3FFFF}]/u

const noCjkComments = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Disallow Japanese / CJK characters in comments (comments are written in English).',
    },
    schema: [],
    messages: {
      cjk: 'Comments must be in English: found "{{char}}". Translate the comment (strings and locale files are not checked).',
    },
  },
  create(context) {
    const sourceCode = context.sourceCode
    return {
      Program() {
        for (const comment of sourceCode.getAllComments()) {
          const m = CJK.exec(comment.value)
          if (!m) continue
          // The comment value starts after `//` or `/*` (2 characters); a
          // shebang has no CJK in practice but is handled the same way.
          const start = comment.range[0] + 2 + m.index
          const loc = sourceCode.getLocFromIndex(start)
          context.report({
            loc: { start: loc, end: sourceCode.getLocFromIndex(start + m[0].length) },
            messageId: 'cjk',
            data: { char: m[0] },
          })
        }
      },
    }
  },
}

const plugin = {
  meta: { name: 'eslint-plugin-kazamap', version: '0.0.1' },
  rules: { 'no-cjk-comments': noCjkComments },
}

export const SOURCE_FILES = ['**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}']

// Paths that are never checked in any package.
export const BASE_IGNORES = [
  '**/node_modules/**',
  '**/dist/**',
  '**/*.gen.ts',
  '**/*.gen.mts',
  // UI texts are translations, not comments to translate.
  '**/locales/**',
  // Migration SQL is rewritten in English when it is squashed (v0.0.0).
  '**/migrate/**',
]

/**
 * Flat config that enables only `kazamap/no-cjk-comments`.
 * @param {{ ignores?: string[] }} [options] extra glob patterns to skip (relative to the config file)
 */
export function comments(options = {}) {
  return [
    { ignores: [...BASE_IGNORES, ...(options.ignores ?? [])] },
    {
      files: SOURCE_FILES,
      languageOptions: {
        parser: tsParser,
        parserOptions: { ecmaFeatures: { jsx: true } },
      },
      // Other rules are off, so disable directives for them always look unused.
      linterOptions: { reportUnusedDisableDirectives: 'off', reportUnusedInlineConfigs: 'off' },
      plugins: { kazamap: plugin },
      rules: { 'kazamap/no-cjk-comments': 'error' },
    },
  ]
}

plugin.configs = { comments }

export default plugin
