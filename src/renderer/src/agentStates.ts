import { useEffect, useRef, useState } from 'react'
import type { AgentState, AgentsApi } from '../../shared/agents'

/** Which agents are on this computer. Null until that is known. `onChanged` runs when one was added, changed or removed. */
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
    const take = (next: AgentState[]): void => {
      if (!current) {
        return
      }
      setStates(next)
      const files = JSON.stringify(next.map(({ provider, state, source, version, work }) => [provider, state, source, version, work !== null]))
      if (known !== null && known !== files) {
        changed.current()
      }
      known = files
    }
    const stop = api.onUpdated(take)
    api.list().then(
      // An update that came first is newer.
      (listed) => (known === null ? take(listed) : undefined),
      () => undefined
    )
    return () => {
      current = false
      stop()
    }
  }, [api])
  return states
}
