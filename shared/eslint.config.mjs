// ESLint here checks only that comments are in English (rule
// kazamap/no-cjk-comments from tools/eslint-plugin-kazamap in the kazamap
// repository). Locales, migrate/, dist/ and *.gen.ts are skipped by default.
import { comments } from 'eslint-plugin-kazamap'

export default comments({
  // Copies of the packs (gitignored); each pack is checked in its own repository.
  ignores: ['plugins.guarded/**'],
})
