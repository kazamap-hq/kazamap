# eslint-plugin-kazamap

Local ESLint rules for kazamap. There is one rule:

- `kazamap/no-cjk-comments`: comments must be in English. Line, block and JSX
  comments are checked, including the reason after `eslint-disable ... --` and
  after `@ts-expect-error`. Only Japanese / CJK characters (Han, kana, CJK
  punctuation, full-width forms, enclosed CJK such as `①`, Hangul) are
  flagged, so symbols such as `→`, `…`, `×` and `°` are fine. Strings are not
  checked.

The root `package.json` installs ESLint, `@typescript-eslint/parser` and this
plugin (`file:tools/eslint-plugin-kazamap`, linked into the root
`node_modules`), so every package and every region pack under `plugins/`
loads it by name:

```js
// eslint.config.mjs
import { comments } from 'eslint-plugin-kazamap'

export default comments({ ignores: ['some/dir/**'] })
```

`comments()` turns on only this rule. It always skips `node_modules/`,
`dist/`, `*.gen.ts`, `locales/` and `migrate/`. webui adds the rule to its
own `eslint.config.js` and has `eslint.comments.config.mjs` for the
comment-only run.

## Running

```bash
npm install                 # once, at the repository root
npm run lint:comments       # every package and every pack checked out under plugins/
(cd api && npm run lint:comments)   # one package
```

Files ESLint does not read (shell, Dockerfile, YAML, nginx, Rust, SQL outside
`migrate/`) are checked by `node tools/comment-check/other_comments.mjs`.
