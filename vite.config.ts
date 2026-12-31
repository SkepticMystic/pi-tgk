import { defineConfig } from 'vite-plus'

export default defineConfig({
  fmt: {
    semi: false,
    singleQuote: true,
    arrowParens: 'avoid',
    printWidth: 130,
    sortPackageJson: false,
  },
  lint: {
    categories: { correctness: 'error' },
    jsPlugins: [{ name: 'vite-plus', specifier: 'vite-plus/oxlint-plugin' }],
    rules: {
      'vite-plus/prefer-vite-plus-imports': 'error',
      // Escape sequences are what this package reads and writes.
      'no-control-regex': 'off',
      // Text is split by code point on purpose.
      'typescript/no-misused-spread': 'off',
    },
    overrides: [{ files: ['test/**'], rules: { 'typescript/unbound-method': 'off' } }],
    options: { typeAware: true, typeCheck: true },
  },
  staged: { '*': 'vp check --fix' },
})
