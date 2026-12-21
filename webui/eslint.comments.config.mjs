// Comment-only ESLint run for webui (`npm run lint:comments`): only
// kazamap/no-cjk-comments, so it passes or fails on comments alone.
// The same rule is also on in eslint.config.js for `npm run lint`.
import { comments } from 'eslint-plugin-kazamap'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import tseslint from 'typescript-eslint'

export default [
  ...comments({
    ignores: ['public/**', 'vendor/**', 'fonts/**'],
  }),
  // Registered (with no rules on) so that disable directives naming their
  // rules resolve.
  {
    plugins: {
      '@typescript-eslint': tseslint.plugin,
      'react-hooks': reactHooks,
      'react-refresh': reactRefresh,
    },
  },
]
