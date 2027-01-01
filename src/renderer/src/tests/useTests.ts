import { useCallback, useEffect, useState } from 'react'
import type { CarbonideApi } from '../../../shared/ipc'
import { isTestRunning, type TestRun, type TestStart } from '../../../shared/tests'

export type ProjectTests = {
  root: string | null
  /** Why the tests cannot run, in one line. */
  unavailable: string | null
  run: TestRun | null
  /** The person asked for a run that has not started yet. It can wait for a full read of the project. */
  starting: boolean
  /** Why the last run did not start. */
  problem: string | null
  start: () => void
  stop: () => void
}

type Known = Pick<ProjectTests, 'root' | 'unavailable' | 'run' | 'starting' | 'problem'>

const nothing = (root: string | null): Known => ({ root, unavailable: null, run: null, starting: false, problem: null })

/** The tests of the open project. They only start through `start`. */
export function useTests(api: Pick<CarbonideApi, 'tests' | 'project'> | undefined, root: string | null): ProjectTests {
  const [known, setKnown] = useState<Known>(nothing(root))
  if (known.root !== root) {
    setKnown(nothing(root))
  }

  useEffect(() => {
    if (!api || root === null) {
      return
    }
    let isGone = false
    const change = (fields: Partial<Known>): void =>
      setKnown((current) => (isGone || current.root !== root ? current : { ...current, ...fields }))
    /** An update that arrives before the first answer is newer than it. */
    let hasRun = false
    const look = (): void =>
      void api.tests
        .get(root)
        .then((state) => {
          if (state) {
            change({ unavailable: state.unavailable, ...(hasRun ? {} : { run: state.run }) })
          }
        })
        .catch(() => undefined)
    const stopRuns = api.tests.onUpdated((update) => {
      if (update.root === root) {
        hasRun = true
        change({ run: update.run })
      }
    })
    const stopChanges = api.project.onChanged(({ paths }) => {
      if (paths.some((path) => /(?:^|[\\/])package\.json$/.test(path))) {
        look()
      }
    })
    look()
    // The watcher can miss a change.
    window.addEventListener('focus', look)
    return () => {
      isGone = true
      stopRuns()
      stopChanges()
      window.removeEventListener('focus', look)
    }
  }, [api, root])

  const start = useCallback((): void => {
    if (!api || root === null || known.starting) {
      return
    }
    const show = (fields: Partial<Known>): void =>
      setKnown((current) => (current.root === root ? { ...current, ...fields } : current))
    show({ starting: true, problem: null })
    void api.tests
      .run(root)
      .catch((): TestStart => ({ ok: false, error: 'The tests could not be started.' }))
      .then((started) => show({ starting: false, problem: started.ok ? null : started.error }))
  }, [api, known.starting, root])

  const stop = useCallback((): void => void api?.tests.stop().catch(() => undefined), [api])

  return { ...known, start, stop }
}

/** What the tab says next to its name: how many tests there are, and what failed. */
export function testsMark(run: TestRun | null): { count: number | null; alert: string | null } {
  if (!run || isTestRunning(run)) {
    return { count: null, alert: null }
  }
  const { report } = run
  const failed = report ? report.failed + report.brokenFiles : 0
  return {
    count: report ? report.passed + report.failed + report.skipped : null,
    alert: failed > 0 ? `${failed} failed` : run.status === 'failed' ? 'failed' : null
  }
}
