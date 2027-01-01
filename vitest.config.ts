import { resolve } from 'node:path'
import { configDefaults, defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

const SHUTDOWN_TESTS = 'src/host/shutdown.test.ts'

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@renderer': resolve('src/renderer/src')
    }
  },
  test: {
    globals: true,
    globalSetup: ['./vitest.global-setup.ts'],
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
          ],
          exclude: [...configDefaults.exclude, SHUTDOWN_TESTS]
        }
      },
      {
        extends: true,
        test: {
          name: 'shutdown',
          environment: 'node',
          testTimeout: 20_000,
          include: [SHUTDOWN_TESTS],
          // Runs once all other tests are done. These compare real time with the limit for closing the app, and the
          // other workers can keep this process waiting for longer than that.
          sequence: { groupOrder: 1 }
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
