import { useEffect, useRef, useState } from 'react'
import type { AgentState, AgentsApi } from '../../shared/agents'

const signInListeners = new Set<() => void>()

/** Tells every view that lists the agents that one may have another login now. The main process does not keep the logins. */
export function signInEnded(): void {
  signInListeners.forEach((listener) => listener())
}

/**
 * Which agents are on this computer. Null until that is known. `onChanged` runs when one was added, changed or removed,
 * and after a sign-in in any view.
 */
export function useAgentStates(api: AgentsApi | undefined, onChanged: () => void): AgentState[] | null {
  const [states, setStates] = useState<AgentState[] | null>(null)
  const changed = useRef(onChanged)
  changed.current = onChanged
  useEffect(() => {
    if (!api) {
      return
    }
    let current = true
    let known: string | null = null
    const take = (next: AgentState[], updated: boolean): void => {
      if (!current) {
        return
      }
      setStates(next)
      const files = JSON.stringify(next.map(({ provider, state, source, version, work }) => [provider, state, source, version, work !== null]))
      // An update that comes before the list is a change too. The view may have asked for the agents before it.
      if (known === null ? updated : known !== files) {
        changed.current()
      }
      known = files
    }
    const stop = api.onUpdated((next) => take(next, true))
    const onSignIn = (): void => changed.current()
    signInListeners.add(onSignIn)
    api.list().then(
      // An update that came first is newer.
      (listed) => (known === null ? take(listed, false) : undefined),
      () => undefined
    )
    return () => {
      current = false
      signInListeners.delete(onSignIn)
      stop()
    }
  }, [api])
  return states
}
