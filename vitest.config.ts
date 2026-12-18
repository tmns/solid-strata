import { defineConfig } from 'vitest/config'
import solid from '@solidjs/vite-plugin'

// no explicit environment: vitest defaults to node, but the tests exercise the
// browser-oriented client build of solid-js. leaving environment implicit keeps
// node as the execution environment while preserving client module resolution.
export default defineConfig({
  plugins: [solid()],
  test: {
    include: ['src/**/*.test.ts', 'example/**/*.test.ts'],
  },
})
