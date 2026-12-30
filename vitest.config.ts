import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@renderer': resolve('src/renderer/src')
    }
  },
  test: {
    globals: true,
    setupFiles: ['./vitest.setup.ts'],
    projects: [
      {
        extends: true,
        test: {
          name: 'node',
          environment: 'node',
          // These tests start git and Node processes, which can take many seconds on a busy computer.
          testTimeout: 20_000,
          include: [
            'src/main/**/*.test.ts',
            'src/preload/**/*.test.ts',
            'src/host/**/*.test.ts',
            'src/shared/**/*.test.ts',
            'scripts/**/*.test.mjs'
          ]
        }
      },
      {
        extends: true,
        test: {
          name: 'renderer',
          environment: 'jsdom',
          // Rendering a whole view can take many seconds on a busy computer.
          testTimeout: 20_000,
          setupFiles: ['./vitest.setup.ts', './vitest.dom-setup.ts'],
          include: ['src/renderer/**/*.test.{ts,tsx}']
        }
      }
    ]
  }
})
