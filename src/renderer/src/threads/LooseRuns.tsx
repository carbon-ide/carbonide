import type { ReactElement } from 'react'
import type { AgentRunSnapshot } from '../../../shared/ipc'
import { RunReview, type RunMessage } from '../RunReview'
import { filesOnMap, type RunAction } from '../runRules'
import type { OpenThreads } from './useThreads'

/** The runs that no thread shows, for example because their thread was deleted. */
export function runsWithoutThread(runs: AgentRunSnapshot[], { threads }: OpenThreads['state']): AgentRunSnapshot[] {
  const owned = new Set(threads.map(({ runId }) => runId))
  return runs.filter(({ id }) => !owned.has(id))
}

/** The one place for the runs without a thread, under the list of threads. A run with a thread is reviewed in it. */
export function LooseRuns({
  open,
  runs,
  root,
  busyRunIds,
  runErrors,
  copyQuestions,
  onHideRunError,
  onRunAction,
  onReview,
  mapFiles,
  onShowOnMap
}: {
  open: OpenThreads | null
  runs: AgentRunSnapshot[]
  /** The open project. */
  root: string | null
  busyRunIds: string[]
  runErrors: Record<string, RunMessage>
  copyQuestions: Record<string, RunMessage>
  onHideRunError: (runId: string) => void
  onRunAction: (run: AgentRunSnapshot, action: RunAction, copyQuestionShown?: boolean) => void
  /** Opens the changes of a run. */
  onReview: (runId: string) => void
  /** The paths of the files that have a card on the map. */
  mapFiles?: ReadonlySet<string>
  onShowOnMap?: (files: string[]) => void
}): ReactElement | null {
  const loose = open?.manager ? runsWithoutThread(runs, open.state) : []
  if (loose.length === 0) {
    return null
  }
  return (
    <section className="loose-runs" aria-label="Runs without a thread">
      <h2 className="loose-runs__title">Runs without a thread</h2>
      {loose.map((run) => {
        const files = filesOnMap(run, root, mapFiles)
        return (
          <RunReview
            key={run.id}
            run={run}
            busy={busyRunIds.includes(run.id)}
            error={runErrors[run.id]?.text}
            question={copyQuestions[run.id]?.text}
            canAccept={root !== null}
            onHideError={() => onHideRunError(run.id)}
            onAction={(action, copyQuestionShown) => onRunAction(run, action, copyQuestionShown)}
            onReview={() => onReview(run.id)}
            onShowOnMap={onShowOnMap && files.length > 0 ? () => onShowOnMap(files) : undefined}
          />
        )
      })}
    </section>
  )
}
