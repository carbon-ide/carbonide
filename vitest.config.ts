import { resolve } from 'node:path'
import { configDefaults, defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

const SHUTDOWN_TESTS = 'src/host/shutdown.test.ts'
/**
 * These do seconds of work within a limit in real time. On a computer with few CPUs, such as the ones of GitHub, the other
 * workers can make them many times slower. So they run once all other tests are done, one file at a time. Each file has a
 * project with its own `groupOrder` for that, because `--maxWorkers`, which CI can set, wins over a `maxWorkers` here.
 */
const LARGE_PROJECT_TESTS = 'src/host/compilers/next/large.test.ts'
const MAP_TESTS = 'src/renderer/src/GraphCanvas.test.tsx'
const WINDOW_TESTS = 'src/renderer/src/ProductWindow.test.tsx'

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
          exclude: [...configDefaults.exclude, SHUTDOWN_TESTS, LARGE_PROJECT_TESTS]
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
          include: ['src/renderer/**/*.test.{ts,tsx}'],
          exclude: [...configDefaults.exclude, MAP_TESTS, WINDOW_TESTS]
        }
      },
      {
        extends: true,
        test: {
          name: 'large-project',
          environment: 'node',
          testTimeout: 20_000,
          include: [LARGE_PROJECT_TESTS],
          sequence: { groupOrder: 2 }
        }
      },
      {
        extends: true,
        test: {
          name: 'map',
          environment: 'jsdom',
          testTimeout: 20_000,
          setupFiles: ['./vitest.setup.ts', './vitest.dom-setup.ts'],
          include: [MAP_TESTS],
          sequence: { groupOrder: 3 }
        }
      },
      {
        extends: true,
        test: {
          name: 'window',
          environment: 'jsdom',
          testTimeout: 20_000,
          setupFiles: ['./vitest.setup.ts', './vitest.dom-setup.ts'],
          include: [WINDOW_TESTS],
          sequence: { groupOrder: 4 }
        }
      }
    ]
  }
})
