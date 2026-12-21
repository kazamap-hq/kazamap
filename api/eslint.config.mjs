// ESLint here checks only that comments are in English (rule
// kazamap/no-cjk-comments from tools/eslint-plugin-kazamap in the kazamap
// repository). Locales, migrate/, dist/ and *.gen.ts are skipped by default.
import { comments } from 'eslint-plugin-kazamap'

export default comments()
