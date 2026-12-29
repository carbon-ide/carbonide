import { act } from '@testing-library/react'
import { vi, type Mocked } from 'vitest'
import type { TestReport, TestRun, TestsApi } from '../../../shared/tests'

export function testRun(fields: Partial<TestRun> = {}): TestRun {
  return {
    status: 'running',
    runner: null,
    output: '',
    outputCut: false,
    report: null,
    note: null,
    changed: [],
    ...fields
  }
}

/** Two files with 12 tests, of which one failed and one was skipped. */
export const REPORT: TestReport = {
  passed: 10,
  failed: 1,
  skipped: 1,
  brokenFiles: 0,
  unlisted: 0,
  files: [
    {
      path: 'lib/greet.test.ts',
      inProject: true,
      passed: 0,
      failed: 1,
      skipped: 1,
      problem: null,
      tests: [
        { name: 'greet › says hello', status: 'failed', message: "expected 'Hi' to be 'Hello'", line: 14 },
        { name: 'greet › waits', status: 'skipped', message: null, line: null }
      ]
    },
    {
      path: 'app/page.test.tsx',
      inProject: true,
      passed: 10,
      failed: 0,
      skipped: 0,
      problem: null,
      tests: Array.from({ length: 10 }, (_, index) => ({
        name: `page › part ${index + 1}`,
        status: 'passed' as const,
        message: null,
        line: null
      }))
    }
  ]
}

/** A project with a test script, without a program behind it. */
export function stubTestsApi(unavailable: string | null = null): {
  api: Mocked<TestsApi>
  emit: (root: string, run: TestRun) => void
} {
  const listeners = new Set<(update: { root: string; run: TestRun }) => void>()
  return {
    api: {
      get: vi.fn(async (root) => ({ root, unavailable, run: null })),
      run: vi.fn(async () => ({ ok: true as const })),
      stop: vi.fn(async () => undefined),
      onUpdated: vi.fn((listener) => {
        listeners.add(listener)
        return () => void listeners.delete(listener)
      })
    },
    emit: (root, run) => act(() => listeners.forEach((listener) => listener({ root, run })))
  }
}
