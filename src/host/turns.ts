/** Work that can pause after each of its steps. */
export type Steps<T> = Generator<void, T, void>

/** How long work runs before the heartbeat, a click or an agent gets a turn. */
const TURN_MS = 20

export class StoppedError extends Error {}

/** Lets the heartbeat, a click or an agent go first. */
export const nextTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

/** Does all of the work at once. */
export function atOnce<T>(steps: Steps<T>): T {
  for (;;) {
    const step = steps.next()
    if (step.done) {
      return step.value
    }
  }
}

/** Does the work in short turns. Throws a `StoppedError` once the signal stops it. */
export async function inTurns<T>(steps: Steps<T>, signal?: AbortSignal): Promise<T> {
  for (;;) {
    if (signal?.aborted) {
      // This runs each `finally` of the work.
      steps.return(undefined as never)
      throw new StoppedError('The work was stopped.')
    }
    const turnEnd = performance.now() + TURN_MS
    do {
      const step = steps.next()
      if (step.done) {
        return step.value
      }
    } while (performance.now() < turnEnd)
    await nextTurn()
  }
}
