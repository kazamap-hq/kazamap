import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import tseslint from 'typescript-eslint'
import { defineConfig, globalIgnores } from 'eslint/config'
import kazamap, { BASE_IGNORES, SOURCE_FILES } from 'eslint-plugin-kazamap'

export default defineConfig([
  globalIgnores(['dist']),
  // Comments must be in English (also run alone by `npm run lint:comments`).
  {
    files: SOURCE_FILES,
    ignores: [...BASE_IGNORES, 'public/**', 'vendor/**', 'fonts/**'],
    plugins: { kazamap },
    rules: { 'kazamap/no-cjk-comments': 'error' },
  },
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      js.configs.recommended,
      tseslint.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      globals: globals.browser,
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'warn',
      // Rest destructuring that drops keys (const { label: _label, ...rest } = x) is not an unused variable
      '@typescript-eslint/no-unused-vars': ['error', { ignoreRestSiblings: true }],
      'indent': 'off',
      '@typescript-eslint/indent': 'off',
      // Icons are used by their meaning names (import * as Icon from "@_resources/icons")
      'no-restricted-imports': ['error', {
        paths: [{ name: '@mui/icons-material', message: 'Use icons by their meaning names from @_resources/icons' }],
        patterns: [{ group: ['@mui/icons-material/*'], message: 'Use icons by their meaning names from @_resources/icons' }],
      }],
    },
  },
])
