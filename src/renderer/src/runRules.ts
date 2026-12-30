import type { AgentRunSnapshot } from '../../shared/ipc'

export type RunAction = 'stop' | 'accept' | 'discard'

export type RunChoices = {
  stop: boolean
  accept: boolean
  /** What the button says that ends the run. */
  end: 'Discard' | 'Remove copy' | 'Dismiss'
}

/** An accepted run stays listed only to show its backups. */
export function keptForBackups(run: AgentRunSnapshot): boolean {
  return run.settled === 'accepted' && run.backups.length > 0 && !run.copyKept
}

/** Only the message about the refs is left of the run. */
export function keptForRefs(run: AgentRunSnapshot): boolean {
  return run.settled !== null && run.refsKept === true && !run.copyLeft && !keptForBackups(run)
}

/**
 * What the user can do with a run now. The review in chat and the card on the map both ask this, so they always agree.
 * `canAccept` is false while no project is open, because the host accepts a run only into its open project.
 */
export function runChoices(run: AgentRunSnapshot, canAccept: boolean): RunChoices {
  const isRunning = run.settled === null && run.status === 'running'
  return {
    stop: isRunning,
    accept: run.settled === null && !isRunning && !run.acceptUnreadable && canAccept,
    end: keptForBackups(run) || keptForRefs(run) ? 'Dismiss' : run.settled ? 'Remove copy' : 'Discard'
  }
}

/** The changed files of a run that have a card on the map of the open project. */
export function filesOnMap(
  { settled, projectRoot, canonicalRoot, changes }: AgentRunSnapshot,
  root: string | null,
  mapFiles: ReadonlySet<string> | undefined
): string[] {
  return !settled && root !== null && (projectRoot === root || canonicalRoot === root)
    ? changes.map(({ path }) => path).filter((path) => mapFiles?.has(path))
    : []
}

/** The runs with the state of their actions, for every place where the user can accept or discard them. */
export type RunControls = {
  runs: AgentRunSnapshot[]
  busyRunIds: string[]
  /** Why the last action on a run failed, by run. */
  errors: Readonly<Record<string, { text: string }>>
  canAccept: boolean
  onAction: (run: AgentRunSnapshot, action: RunAction) => void
  onHideError: (runId: string) => void
}
